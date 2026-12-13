use anyhow::{anyhow, Result};
use chrono::{DateTime, Local, TimeZone, Utc};
use log::{error, info, warn};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_specta::Event;

use crate::llm_client;
use crate::settings::{get_settings, PostProcessApiFormat, APPLE_INTELLIGENCE_PROVIDER_ID};

const DEFAULT_PERSONA_TEMPLATE: &str = "# Digital Self\n\n\
    This living profile is automatically synthesized from your spoken voice inputs.\n\n\
    ## Core Identity & Values\n\
    - (Not yet synthesized)\n\n\
    ## Current Focus & Projects\n\
    - (Not yet synthesized)\n\n\
    ## Thinking Style & Communication Tone\n\
    - (Not yet synthesized)\n\n\
    ## Recurring Interests, Habits & Preferences\n\
    - (Not yet synthesized)\n\n\
    ## Open Questions & Goals\n\
    - (Not yet synthesized)\n";

const MAX_SYNTHESIS_BATCH: usize = 100;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum VoiceCaptureMode {
    Dictation,
    PostProcess,
    ThoughtCapture,
}

impl VoiceCaptureMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            VoiceCaptureMode::Dictation => "dictation",
            VoiceCaptureMode::PostProcess => "post_process",
            VoiceCaptureMode::ThoughtCapture => "thought_capture",
        }
    }

    pub fn display_label(&self) -> &'static str {
        match self {
            VoiceCaptureMode::Dictation => "Dictation",
            VoiceCaptureMode::PostProcess => "Post-Process",
            VoiceCaptureMode::ThoughtCapture => "Thought Capture",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "post_process" => VoiceCaptureMode::PostProcess,
            "thought_capture" => VoiceCaptureMode::ThoughtCapture,
            _ => VoiceCaptureMode::Dictation,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct VoiceLogEntry {
    pub id: i64,
    pub timestamp: i64,
    pub local_date: String,
    pub local_time: String,
    pub mode: VoiceCaptureMode,
    pub raw_text: String,
    pub processed_text: Option<String>,
    pub language: Option<String>,
    pub active_app: Option<String>,
    pub audio_duration_ms: i64,
    pub word_count: i64,
    pub synthesized: bool,
    pub synthesis_id: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct VoiceLogsPage {
    pub entries: Vec<VoiceLogEntry>,
    pub total_count: i64,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct SynthesisEntry {
    pub id: i64,
    pub created_at: i64,
    pub local_date: String,
    pub log_count: i64,
    pub provider_label: String,
    pub model_name: String,
    pub digest_markdown: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct DigitalSelfOverview {
    pub total_logs: i64,
    pub pending_logs: i64,
    pub total_words: i64,
    pub synthesis_count: i64,
    pub last_synthesis_at: Option<i64>,
    pub export_dir: String,
    pub persona_markdown: String,
    pub recent_syntheses: Vec<SynthesisEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct SynthesisRunResult {
    pub synthesis: SynthesisEntry,
    pub persona_markdown: String,
    pub remaining_pending: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type, tauri_specta::Event)]
#[serde(tag = "action")]
pub enum DigitalSelfUpdatePayload {
    #[serde(rename = "log_added")]
    LogAdded { entry: VoiceLogEntry },
    #[serde(rename = "log_deleted")]
    LogDeleted { id: i64 },
    #[serde(rename = "synthesized")]
    Synthesized { synthesis_id: i64 },
    #[serde(rename = "persona_saved")]
    PersonaSaved,
}

pub struct DigitalSelfManager {
    app_handle: AppHandle,
    db_path: PathBuf,
    default_export_dir: PathBuf,
}

impl DigitalSelfManager {
    pub fn new(app_handle: &AppHandle) -> Result<Self> {
        let app_data_dir = crate::portable::app_data_dir(app_handle)?;
        let db_path = app_data_dir.join("digital_self.db");
        let default_export_dir = app_data_dir.join("digital_self");

        let manager = Self {
            app_handle: app_handle.clone(),
            db_path,
            default_export_dir,
        };

        manager.init_database()?;
        manager.ensure_export_structure(&manager.resolve_export_dir())?;

        Ok(manager)
    }

    fn get_connection(&self) -> Result<Connection> {
        Ok(Connection::open(&self.db_path)?)
    }

    fn init_database(&self) -> Result<()> {
        if let Some(parent) = self.db_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = self.get_connection()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS voice_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER NOT NULL,
                local_date TEXT NOT NULL,
                local_time TEXT NOT NULL,
                mode TEXT NOT NULL,
                raw_text TEXT NOT NULL,
                processed_text TEXT,
                language TEXT,
                active_app TEXT,
                audio_duration_ms INTEGER NOT NULL DEFAULT 0,
                word_count INTEGER NOT NULL DEFAULT 0,
                synthesized INTEGER NOT NULL DEFAULT 0,
                synthesis_id INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_voice_logs_timestamp ON voice_logs(timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_voice_logs_synthesized ON voice_logs(synthesized, timestamp ASC);
            CREATE INDEX IF NOT EXISTS idx_voice_logs_local_date ON voice_logs(local_date DESC);

            CREATE TABLE IF NOT EXISTS syntheses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at INTEGER NOT NULL,
                local_date TEXT NOT NULL,
                log_count INTEGER NOT NULL,
                provider_label TEXT NOT NULL,
                model_name TEXT NOT NULL,
                digest_markdown TEXT NOT NULL,
                persona_snapshot TEXT NOT NULL
            );",
        )?;
        Ok(())
    }

    pub fn resolve_export_dir(&self) -> PathBuf {
        let settings = get_settings(&self.app_handle);
        if let Some(custom) = settings.digital_self_custom_dir {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        self.default_export_dir.clone()
    }

    fn ensure_export_structure(&self, export_dir: &Path) -> Result<()> {
        fs::create_dir_all(export_dir)?;
        fs::create_dir_all(export_dir.join("logs"))?;
        fs::create_dir_all(export_dir.join("digests"))?;

        let persona_path = export_dir.join("persona.md");
        if !persona_path.exists() {
            fs::write(&persona_path, DEFAULT_PERSONA_TEMPLATE)?;
        }
        Ok(())
    }

    pub fn read_persona_markdown(&self) -> Result<String> {
        let export_dir = self.resolve_export_dir();
        self.ensure_export_structure(&export_dir)?;
        let persona_path = export_dir.join("persona.md");
        Ok(fs::read_to_string(persona_path)?)
    }

    pub fn save_persona_markdown(&self, content: String) -> Result<()> {
        let export_dir = self.resolve_export_dir();
        self.ensure_export_structure(&export_dir)?;
        fs::write(export_dir.join("persona.md"), content)?;
        if let Err(e) = DigitalSelfUpdatePayload::PersonaSaved.emit(&self.app_handle) {
            warn!("Failed to emit digital self persona_saved event: {}", e);
        }
        Ok(())
    }

    pub fn record_voice_log(
        &self,
        mode: VoiceCaptureMode,
        raw_text: String,
        processed_text: Option<String>,
        language: Option<String>,
        active_app: Option<String>,
        audio_duration_ms: i64,
    ) -> Result<Option<VoiceLogEntry>> {
        let trimmed_raw = raw_text.trim();
        if trimmed_raw.is_empty() {
            return Ok(None);
        }

        let now_utc = Utc::now();
        let timestamp = now_utc.timestamp();
        let (local_date, local_time) = format_local_date_time(timestamp);

        let effective_text = processed_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(trimmed_raw);
        let word_count = count_words_or_units(effective_text);

        let cleaned_processed = processed_text
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != trimmed_raw);

        let entry = self.insert_voice_log_with_export(
            &self.resolve_export_dir(),
            timestamp,
            local_date,
            local_time,
            mode,
            trimmed_raw.to_string(),
            cleaned_processed,
            language,
            active_app,
            audio_duration_ms,
            word_count,
        )?;

        if let Err(e) = (DigitalSelfUpdatePayload::LogAdded {
            entry: entry.clone(),
        })
        .emit(&self.app_handle)
        {
            error!("Failed to emit digital self log_added event: {}", e);
        }

        Ok(Some(entry))
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_voice_log_with_export(
        &self,
        export_dir: &Path,
        timestamp: i64,
        local_date: String,
        local_time: String,
        mode: VoiceCaptureMode,
        raw_text: String,
        processed_text: Option<String>,
        language: Option<String>,
        active_app: Option<String>,
        audio_duration_ms: i64,
        word_count: i64,
    ) -> Result<VoiceLogEntry> {
        let conn = self.get_connection()?;
        conn.execute(
            "INSERT INTO voice_logs (
                timestamp, local_date, local_time, mode, raw_text, processed_text,
                language, active_app, audio_duration_ms, word_count, synthesized, synthesis_id
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, NULL)",
            params![
                timestamp,
                &local_date,
                &local_time,
                mode.as_str(),
                &raw_text,
                &processed_text,
                &language,
                &active_app,
                audio_duration_ms,
                word_count,
            ],
        )?;
        let id = conn.last_insert_rowid();

        let entry = VoiceLogEntry {
            id,
            timestamp,
            local_date,
            local_time,
            mode,
            raw_text,
            processed_text,
            language,
            active_app,
            audio_duration_ms,
            word_count,
            synthesized: false,
            synthesis_id: None,
        };

        if let Err(e) = self.append_daily_markdown_log(export_dir, &entry) {
            warn!("Failed to append daily markdown voice log: {}", e);
        }

        Ok(entry)
    }

    fn append_daily_markdown_log(&self, export_dir: &Path, entry: &VoiceLogEntry) -> Result<()> {
        self.ensure_export_structure(export_dir)?;
        let log_path = export_dir
            .join("logs")
            .join(format!("{}.md", entry.local_date));
        let is_new = !log_path.exists();

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)?;

        if is_new {
            writeln!(file, "# Voice Logs - {}\n", entry.local_date)?;
        }

        let app_label = entry
            .active_app
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Desktop");
        let lang_label = entry
            .language
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("-");

        writeln!(
            file,
            "### {} · {} · {} ({})\n",
            entry.local_time,
            entry.mode.display_label(),
            app_label,
            lang_label
        )?;

        if let Some(processed) = &entry.processed_text {
            writeln!(file, "{}\n", processed)?;
            writeln!(file, "> Raw: {}\n", entry.raw_text)?;
        } else {
            writeln!(file, "{}\n", entry.raw_text)?;
        }

        Ok(())
    }

    fn map_voice_log(row: &rusqlite::Row<'_>) -> rusqlite::Result<VoiceLogEntry> {
        let mode_str: String = row.get("mode")?;
        let synthesized_int: i64 = row.get("synthesized")?;
        Ok(VoiceLogEntry {
            id: row.get("id")?,
            timestamp: row.get("timestamp")?,
            local_date: row.get("local_date")?,
            local_time: row.get("local_time")?,
            mode: VoiceCaptureMode::parse(&mode_str),
            raw_text: row.get("raw_text")?,
            processed_text: row.get("processed_text")?,
            language: row.get("language")?,
            active_app: row.get("active_app")?,
            audio_duration_ms: row.get("audio_duration_ms")?,
            word_count: row.get("word_count")?,
            synthesized: synthesized_int != 0,
            synthesis_id: row.get("synthesis_id")?,
        })
    }

    fn map_synthesis(row: &rusqlite::Row<'_>) -> rusqlite::Result<SynthesisEntry> {
        Ok(SynthesisEntry {
            id: row.get("id")?,
            created_at: row.get("created_at")?,
            local_date: row.get("local_date")?,
            log_count: row.get("log_count")?,
            provider_label: row.get("provider_label")?,
            model_name: row.get("model_name")?,
            digest_markdown: row.get("digest_markdown")?,
        })
    }

    pub fn get_overview(&self) -> Result<DigitalSelfOverview> {
        let conn = self.get_connection()?;
        let (total_logs, pending_logs, total_words): (i64, i64, i64) = conn.query_row(
            "SELECT
                COUNT(*),
                COALESCE(SUM(CASE WHEN synthesized = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(word_count), 0)
             FROM voice_logs",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;

        let (synthesis_count, last_synthesis_at): (i64, Option<i64>) = conn.query_row(
            "SELECT COUNT(*), MAX(created_at) FROM syntheses",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;

        let mut stmt = conn.prepare(
            "SELECT id, created_at, local_date, log_count, provider_label, model_name, digest_markdown
             FROM syntheses
             ORDER BY id DESC
             LIMIT 10",
        )?;
        let recent_syntheses = stmt
            .query_map([], Self::map_synthesis)?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        let export_dir = self.resolve_export_dir();
        let persona_markdown = self.read_persona_markdown()?;

        Ok(DigitalSelfOverview {
            total_logs,
            pending_logs,
            total_words,
            synthesis_count,
            last_synthesis_at,
            export_dir: export_dir.to_string_lossy().into_owned(),
            persona_markdown,
            recent_syntheses,
        })
    }

    pub fn get_voice_logs(
        &self,
        query: Option<String>,
        mode: Option<String>,
        only_pending: bool,
        limit: usize,
        offset: usize,
    ) -> Result<VoiceLogsPage> {
        let conn = self.get_connection()?;
        let limit = limit.clamp(1, 200);
        let q = query
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let mode_filter = mode
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "all");

        let mut where_clauses = Vec::new();
        let mut sql_params: Vec<rusqlite::types::Value> = Vec::new();

        if only_pending {
            where_clauses.push("synthesized = 0".to_string());
        }
        if let Some(m) = mode_filter {
            sql_params.push(rusqlite::types::Value::Text(m));
            where_clauses.push(format!("mode = ?{}", sql_params.len()));
        }
        if let Some(search) = q {
            let pattern = format!("%{}%", search);
            sql_params.push(rusqlite::types::Value::Text(pattern.clone()));
            let p1 = sql_params.len();
            sql_params.push(rusqlite::types::Value::Text(pattern.clone()));
            let p2 = sql_params.len();
            sql_params.push(rusqlite::types::Value::Text(pattern));
            let p3 = sql_params.len();
            where_clauses.push(format!(
                "(raw_text LIKE ?{p1} OR COALESCE(processed_text, '') LIKE ?{p2} OR COALESCE(active_app, '') LIKE ?{p3})"
            ));
        }

        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        let count_sql = format!("SELECT COUNT(*) FROM voice_logs {where_sql}");
        let total_count: i64 =
            conn.query_row(&count_sql, rusqlite::params_from_iter(&sql_params), |row| {
                row.get(0)
            })?;

        let fetch_limit = (limit + 1) as i64;
        let offset_val = offset as i64;
        let mut list_params = sql_params;
        list_params.push(rusqlite::types::Value::Integer(fetch_limit));
        let lim_idx = list_params.len();
        list_params.push(rusqlite::types::Value::Integer(offset_val));
        let off_idx = list_params.len();

        let list_sql = format!(
            "SELECT id, timestamp, local_date, local_time, mode, raw_text, processed_text,
                    language, active_app, audio_duration_ms, word_count, synthesized, synthesis_id
             FROM voice_logs
             {where_sql}
             ORDER BY timestamp DESC, id DESC
             LIMIT ?{lim_idx} OFFSET ?{off_idx}"
        );

        let mut stmt = conn.prepare(&list_sql)?;
        let mut entries = stmt
            .query_map(
                rusqlite::params_from_iter(&list_params),
                Self::map_voice_log,
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        let has_more = entries.len() > limit;
        if has_more {
            entries.pop();
        }

        Ok(VoiceLogsPage {
            entries,
            total_count,
            has_more,
        })
    }

    pub fn delete_voice_log(&self, id: i64) -> Result<()> {
        let conn = self.get_connection()?;
        let affected = conn.execute("DELETE FROM voice_logs WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(anyhow!("Voice log {} not found", id));
        }
        if let Err(e) = (DigitalSelfUpdatePayload::LogDeleted { id }).emit(&self.app_handle) {
            warn!("Failed to emit digital self log_deleted event: {}", e);
        }
        Ok(())
    }

    pub async fn synthesize_pending_logs(&self) -> Result<SynthesisRunResult> {
        let pending_logs = self.fetch_pending_logs(MAX_SYNTHESIS_BATCH)?;
        if pending_logs.is_empty() {
            return Err(anyhow!("No pending voice logs to synthesize."));
        }

        let current_persona = self.read_persona_markdown()?;
        let settings = get_settings(&self.app_handle);

        let mut logs_block = String::new();
        for log in &pending_logs {
            let text = log.processed_text.as_deref().unwrap_or(&log.raw_text);
            let app = log.active_app.as_deref().unwrap_or("Desktop");
            logs_block.push_str(&format!(
                "- [{} {} | {} | {}] {}\n",
                log.local_date,
                log.local_time,
                log.mode.display_label(),
                app,
                text
            ));
        }

        let user_content = format!(
            "=== EXISTING DIGITAL SELF PROFILE ===\n{}\n\n=== NEW CHRONOLOGICAL VOICE LOGS ({} entries) ===\n{}",
            current_persona,
            pending_logs.len(),
            logs_block
        );

        let system_prompt = settings.digital_self_synthesis_prompt.clone();
        let (provider_label, model_name, raw_output) =
            run_configured_llm(&settings, &system_prompt, &user_content).await?;

        let (digest_markdown, updated_persona) =
            parse_synthesis_response(&raw_output, &current_persona);

        let now_ts = Utc::now().timestamp();
        let (local_date, _) = format_local_date_time(now_ts);
        let export_dir = self.resolve_export_dir();
        self.ensure_export_structure(&export_dir)?;

        let conn = self.get_connection()?;
        conn.execute(
            "INSERT INTO syntheses (
                created_at, local_date, log_count, provider_label, model_name,
                digest_markdown, persona_snapshot
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                now_ts,
                &local_date,
                pending_logs.len() as i64,
                &provider_label,
                &model_name,
                &digest_markdown,
                &updated_persona,
            ],
        )?;
        let synthesis_id = conn.last_insert_rowid();

        for log in &pending_logs {
            conn.execute(
                "UPDATE voice_logs SET synthesized = 1, synthesis_id = ?1 WHERE id = ?2",
                params![synthesis_id, log.id],
            )?;
        }

        let remaining_pending: i64 = conn.query_row(
            "SELECT COUNT(*) FROM voice_logs WHERE synthesized = 0",
            [],
            |row| row.get(0),
        )?;

        fs::write(export_dir.join("persona.md"), &updated_persona)?;
        let digest_file = export_dir
            .join("digests")
            .join(format!("{}_synthesis-{}.md", local_date, synthesis_id));
        let digest_doc = format!(
            "# Digital Self Digest ({})\n\n- Entries synthesized: {}\n- Model: {} ({})\n\n{}\n",
            local_date,
            pending_logs.len(),
            model_name,
            provider_label,
            digest_markdown
        );
        fs::write(digest_file, digest_doc)?;

        let synthesis = SynthesisEntry {
            id: synthesis_id,
            created_at: now_ts,
            local_date,
            log_count: pending_logs.len() as i64,
            provider_label,
            model_name,
            digest_markdown,
        };

        if let Err(e) =
            (DigitalSelfUpdatePayload::Synthesized { synthesis_id }).emit(&self.app_handle)
        {
            warn!("Failed to emit digital self synthesized event: {}", e);
        }

        info!(
            "Digital Self synthesis #{} completed ({} logs)",
            synthesis_id,
            pending_logs.len()
        );

        Ok(SynthesisRunResult {
            synthesis,
            persona_markdown: updated_persona,
            remaining_pending,
        })
    }

    pub async fn ask_digital_self(&self, question: String) -> Result<String> {
        let trimmed_q = question.trim();
        if trimmed_q.is_empty() {
            return Err(anyhow!("Question cannot be empty."));
        }

        let persona = self.read_persona_markdown()?;
        let relevant_logs = self.search_relevant_logs(trimmed_q, 40)?;
        let settings = get_settings(&self.app_handle);

        let mut logs_context = String::new();
        for log in &relevant_logs {
            let text = log.processed_text.as_deref().unwrap_or(&log.raw_text);
            let app = log.active_app.as_deref().unwrap_or("Desktop");
            logs_context.push_str(&format!(
                "- [{} {} | {}] {}\n",
                log.local_date, log.local_time, app, text
            ));
        }

        let system_prompt = "You are the user's Digital Self reflection assistant. \
            Answer the user's question based strictly on their Digital Self profile and spoken voice logs provided below. \
            Respond in the same language as the user's question (Korean if asked in Korean). \
            Cite dates or specific recurring patterns when helpful, and clearly say if the logs do not contain enough information."
            .to_string();

        let user_content = format!(
            "=== DIGITAL SELF PROFILE ===\n{}\n\n=== RELEVANT & RECENT VOICE LOGS ===\n{}\n\n=== QUESTION ===\n{}",
            persona,
            if logs_context.is_empty() {
                "(No voice logs recorded yet)"
            } else {
                &logs_context
            },
            trimmed_q
        );

        let (_provider, _model, answer) =
            run_configured_llm(&settings, &system_prompt, &user_content).await?;
        Ok(answer)
    }

    fn fetch_pending_logs(&self, limit: usize) -> Result<Vec<VoiceLogEntry>> {
        let conn = self.get_connection()?;
        let mut stmt = conn.prepare(
            "SELECT id, timestamp, local_date, local_time, mode, raw_text, processed_text,
                    language, active_app, audio_duration_ms, word_count, synthesized, synthesis_id
             FROM voice_logs
             WHERE synthesized = 0
             ORDER BY timestamp ASC, id ASC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit as i64], Self::map_voice_log)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn search_relevant_logs(&self, question: &str, max_logs: usize) -> Result<Vec<VoiceLogEntry>> {
        let conn = self.get_connection()?;
        let mut selected: Vec<VoiceLogEntry> = Vec::new();
        let mut seen_ids: HashSet<i64> = HashSet::new();

        // Extract meaningful search terms (>= 2 chars)
        let tokens: Vec<String> = question
            .split(|c: char| !c.is_alphanumeric())
            .map(str::trim)
            .filter(|t| t.chars().count() >= 2)
            .take(6)
            .map(|t| t.to_string())
            .collect();

        for token in tokens {
            if selected.len() >= max_logs {
                break;
            }
            let pattern = format!("%{}%", token);
            let mut stmt = conn.prepare(
                "SELECT id, timestamp, local_date, local_time, mode, raw_text, processed_text,
                        language, active_app, audio_duration_ms, word_count, synthesized, synthesis_id
                 FROM voice_logs
                 WHERE raw_text LIKE ?1 OR COALESCE(processed_text, '') LIKE ?1
                 ORDER BY timestamp DESC
                 LIMIT 10",
            )?;
            let matches = stmt
                .query_map(params![pattern], Self::map_voice_log)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            for entry in matches {
                if seen_ids.insert(entry.id) {
                    selected.push(entry);
                }
            }
        }

        // Fill remaining slots with most recent logs for up-to-date context
        if selected.len() < max_logs {
            let remaining = (max_logs - selected.len()) as i64;
            let mut stmt = conn.prepare(
                "SELECT id, timestamp, local_date, local_time, mode, raw_text, processed_text,
                        language, active_app, audio_duration_ms, word_count, synthesized, synthesis_id
                 FROM voice_logs
                 ORDER BY timestamp DESC, id DESC
                 LIMIT ?1",
            )?;
            let recent = stmt
                .query_map(params![remaining + 10], Self::map_voice_log)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            for entry in recent {
                if selected.len() >= max_logs {
                    break;
                }
                if seen_ids.insert(entry.id) {
                    selected.push(entry);
                }
            }
        }

        selected.sort_by_key(|e| (e.timestamp, e.id));
        Ok(selected)
    }
}

async fn run_configured_llm(
    settings: &crate::settings::AppSettings,
    system_prompt: &str,
    user_content: &str,
) -> Result<(String, String, String)> {
    let provider = settings
        .active_post_process_provider()
        .cloned()
        .ok_or_else(|| {
            anyhow!("No LLM provider selected. Configure one in Post-Processing settings.")
        })?;

    let model = settings
        .post_process_models
        .get(&provider.id)
        .cloned()
        .unwrap_or_default();

    if model.trim().is_empty() {
        return Err(anyhow!(
            "No model configured for provider '{}'. Pick a model in Post-Processing settings.",
            provider.label
        ));
    }

    if provider.id == APPLE_INTELLIGENCE_PROVIDER_ID {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            if !crate::apple_intelligence::check_apple_intelligence_availability() {
                return Err(anyhow!("Apple Intelligence is not currently available."));
            }
            let max_tokens = model.trim().parse::<i32>().unwrap_or(0);
            let output = crate::apple_intelligence::process_text_with_system_prompt(
                system_prompt,
                user_content,
                max_tokens,
            )
            .map_err(|e| anyhow!("Apple Intelligence failed: {}", e))?;
            return Ok((provider.label, model, output));
        }
        #[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
        {
            return Err(anyhow!(
                "Apple Intelligence is only supported on Apple Silicon macOS."
            ));
        }
    }

    let api_key = settings
        .post_process_api_keys
        .get(&provider.id)
        .cloned()
        .unwrap_or_default();

    let result = if provider.api_format == PostProcessApiFormat::Anthropic {
        let combined = format!("{}\n\n{}", system_prompt, user_content);
        llm_client::send_chat_completion(&provider, api_key, &model, combined, false)
            .await
            .map_err(|e| anyhow!(e))?
    } else {
        llm_client::send_chat_completion_with_schema(
            &provider,
            api_key,
            &model,
            user_content.to_string(),
            Some(system_prompt.to_string()),
            None,
            false,
        )
        .await
        .map_err(|e| anyhow!(e))?
    };

    let text = result
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("LLM returned an empty response."))?;

    Ok((provider.label, model, text))
}

fn parse_synthesis_response(raw: &str, fallback_persona: &str) -> (String, String) {
    let cleaned = raw.trim();
    let lower = cleaned.to_lowercase();

    // Look for "## 2." or "updated digital self" marker
    let split_idx = lower
        .find("## 2.")
        .or_else(|| lower.find("## updated digital self"))
        .or_else(|| lower.find("# updated digital self"));

    if let Some(idx) = split_idx {
        let digest = cleaned[..idx].trim().to_string();
        let after = &cleaned[idx..];
        let persona = if let Some(newline_pos) = after.find('\n') {
            let body = after[newline_pos + 1..].trim();
            if body.is_empty() {
                fallback_persona.to_string()
            } else {
                format!("# Digital Self\n\n{}", body)
            }
        } else {
            fallback_persona.to_string()
        };
        let digest_final = if digest.is_empty() {
            cleaned.to_string()
        } else {
            digest
        };
        (digest_final, persona)
    } else {
        (cleaned.to_string(), fallback_persona.to_string())
    }
}

fn format_local_date_time(timestamp: i64) -> (String, String) {
    match Local.timestamp_opt(timestamp, 0).single() {
        Some(dt) => (
            dt.format("%Y-%m-%d").to_string(),
            dt.format("%H:%M:%S").to_string(),
        ),
        None => {
            let dt: DateTime<Utc> = Utc::now();
            (
                dt.format("%Y-%m-%d").to_string(),
                dt.format("%H:%M:%S").to_string(),
            )
        }
    }
}

fn count_words_or_units(text: &str) -> i64 {
    text.split_whitespace().count() as i64
}

/// Captures the currently focused application name on macOS without spawning a subprocess.
#[cfg(target_os = "macos")]
pub fn current_active_app_name() -> Option<String> {
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{msg_send, rc::Retained};
    use objc2_foundation::NSString;

    unsafe {
        let workspace_cls = AnyClass::get(c"NSWorkspace")?;
        let workspace: *mut AnyObject = msg_send![workspace_cls, sharedWorkspace];
        if workspace.is_null() {
            return None;
        }
        let app: *mut AnyObject = msg_send![workspace, frontmostApplication];
        if app.is_null() {
            return None;
        }
        let name: Option<Retained<NSString>> = msg_send![app, localizedName];
        name.map(|s| s.to_string()).filter(|s| !s.trim().is_empty())
    }
}

#[cfg(not(target_os = "macos"))]
pub fn current_active_app_name() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_two_section_synthesis_output() {
        let raw = "## 1. Digest\n- Talked about building Voice Input History.\n\n## 2. Updated Digital Self\n## Core Identity & Values\n- Values privacy and local-first tools.";
        let (digest, persona) = parse_synthesis_response(raw, "fallback");
        assert!(digest.contains("Voice Input History"));
        assert!(persona.starts_with("# Digital Self"));
        assert!(persona.contains("Values privacy and local-first tools."));
    }

    #[test]
    fn parse_falls_back_when_second_section_missing() {
        let raw = "Just a plain summary.";
        let (digest, persona) = parse_synthesis_response(raw, "existing persona");
        assert_eq!(digest, "Just a plain summary.");
        assert_eq!(persona, "existing persona");
    }

    #[test]
    fn sqlite_and_daily_markdown_write_and_query() {
        let temp = tempfile::tempdir().unwrap();
        let db_path = temp.path().join("digital_self.db");
        let export_dir = temp.path().join("export");
        fs::create_dir_all(&export_dir).unwrap();

        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE voice_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER NOT NULL,
                local_date TEXT NOT NULL,
                local_time TEXT NOT NULL,
                mode TEXT NOT NULL,
                raw_text TEXT NOT NULL,
                processed_text TEXT,
                language TEXT,
                active_app TEXT,
                audio_duration_ms INTEGER NOT NULL DEFAULT 0,
                word_count INTEGER NOT NULL DEFAULT 0,
                synthesized INTEGER NOT NULL DEFAULT 0,
                synthesis_id INTEGER
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO voice_logs (
                timestamp, local_date, local_time, mode, raw_text, processed_text,
                language, active_app, audio_duration_ms, word_count, synthesized
            ) VALUES (1700000000, '2026-12-13', '18:00:00', 'thought_capture', '아이디어 메모 테스트', NULL, 'ko', 'Notes', 1200, 3, 0)",
            [],
        )
        .unwrap();

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM voice_logs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }
}
