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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_specta::Event;

use crate::llm_client;
use crate::managers::digital_self_server::{self, RemoteVoiceLogItem, ServerSyncResult};
use crate::managers::history::HistoryManager;
use crate::settings::{get_settings, PostProcessApiFormat, APPLE_INTELLIGENCE_PROVIDER_ID};

static EVENT_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_event_uuid(timestamp: i64) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let seq = EVENT_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("handy2-{}-{:08x}-{}", timestamp, nanos, seq)
}

fn current_platform_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

const DEFAULT_PERSONA_TEMPLATE: &str = "---\n\
schema: digital-self/v1\n\
---\n\n\
# Digital Self\n\n\
This living standard profile is automatically synthesized from your spoken voice inputs.\n\n\
## Identity & Core Context\n\
- (Not yet synthesized)\n\n\
## Core Values & Decision Principles\n\
- (Not yet synthesized)\n\n\
## Interests, Tastes & Curiosities\n\
- (Not yet synthesized)\n\n\
## Active Projects & Work Context\n\
- (Not yet synthesized)\n\n\
## Communication Style & Preferences\n\
- (Not yet synthesized)\n\n\
## Goals & Open Questions\n\
- (Not yet synthesized)\n\n\
## AI Collaboration Guidelines\n\
- (Not yet synthesized)\n";

const MAX_SYNTHESIS_BATCH: usize = 40;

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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum MemoryTier {
    Core,
    Standard,
    Volatile,
}

impl MemoryTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            MemoryTier::Core => "core",
            MemoryTier::Standard => "standard",
            MemoryTier::Volatile => "volatile",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "core" => MemoryTier::Core,
            "volatile" => MemoryTier::Volatile,
            _ => MemoryTier::Standard,
        }
    }

    pub fn default_decay_rate(&self) -> f64 {
        match self {
            MemoryTier::Core => 0.05,
            MemoryTier::Standard => 1.0,
            MemoryTier::Volatile => 2.5,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct MemoryFragmentInfo {
    pub id: i64,
    pub voice_log_id: Option<i64>,
    pub created_at: i64,
    pub last_accessed: i64,
    pub importance: i64,
    pub category: String,
    pub memory_tier: MemoryTier,
    pub decay_rate: f64,
    pub summary: String,
    pub facts: Vec<String>,
    pub emotion: Option<String>,
    pub preferences: Vec<String>,
    pub keywords: Vec<String>,
    pub embedding_model: Option<String>,
    pub has_embedding: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct ScoredMemory {
    pub fragment: MemoryFragmentInfo,
    pub final_score: f64,
    pub vector_score: f64,
    pub recency_score: f64,
    pub importance_score: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
pub struct MemoryStatsSnapshot {
    pub total_fragments: i64,
    pub embedded_fragments: i64,
    pub core_count: i64,
    pub standard_count: i64,
    pub volatile_count: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct BackfillResult {
    pub processed_count: i64,
    pub embedded_count: i64,
    pub failed_count: i64,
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
    pub memory: Option<MemoryFragmentInfo>,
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

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
pub struct StandardDigitalSelfProfile {
    #[serde(default)]
    pub identity_summary: String,
    #[serde(default)]
    pub values: Vec<String>,
    #[serde(default)]
    pub interests: Vec<String>,
    #[serde(default)]
    pub tastes_and_preferences: Vec<String>,
    #[serde(default)]
    pub active_projects: Vec<String>,
    #[serde(default)]
    pub communication_style: Vec<String>,
    #[serde(default)]
    pub goals_and_questions: Vec<String>,
    #[serde(default)]
    pub ai_collaboration_guidelines: Vec<String>,
    #[serde(default)]
    pub core_memories: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct DigitalSelfStatsSnapshot {
    pub total_logs: i64,
    pub synthesized_logs: i64,
    pub total_words: i64,
    pub last_synthesis_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct StandardDigitalSelfDocument {
    pub schema_version: String,
    pub generated_at: String,
    pub source_app: String,
    pub stats: DigitalSelfStatsSnapshot,
    #[serde(default)]
    pub memory_stats: MemoryStatsSnapshot,
    pub profile: StandardDigitalSelfProfile,
    pub recent_digests: Vec<String>,
    pub portable_system_prompt: String,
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
    pub standard_profile: StandardDigitalSelfProfile,
    pub universal_ai_context: String,
    pub recent_syntheses: Vec<SynthesisEntry>,
    pub memory_stats: MemoryStatsSnapshot,
    pub core_memories: Vec<MemoryFragmentInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct SynthesisRunResult {
    pub synthesis: SynthesisEntry,
    pub persona_markdown: String,
    pub standard_profile: StandardDigitalSelfProfile,
    pub universal_ai_context: String,
    pub remaining_pending: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type, tauri_specta::Event)]
#[serde(tag = "action")]
pub enum DigitalSelfUpdatePayload {
    #[serde(rename = "log_added")]
    LogAdded { entry: VoiceLogEntry },
    #[serde(rename = "log_deleted")]
    LogDeleted { id: i64 },
    #[serde(rename = "memory_enriched")]
    MemoryEnriched { voice_log_id: i64 },
    #[serde(rename = "synthesized")]
    Synthesized { synthesis_id: i64 },
    #[serde(rename = "persona_saved")]
    PersonaSaved,
    #[serde(rename = "directory_changed")]
    DirectoryChanged { export_dir: String },
}

pub struct DigitalSelfManager {
    app_handle: AppHandle,
    legacy_db_path: PathBuf,
    default_export_dir: PathBuf,
    synthesis_in_progress: AtomicBool,
}

impl DigitalSelfManager {
    pub fn new(app_handle: &AppHandle) -> Result<Self> {
        let app_data_dir = crate::portable::app_data_dir(app_handle)?;
        let legacy_db_path = app_data_dir.join("digital_self.db");
        let default_export_dir = app_data_dir.join("digital_self");

        let manager = Self {
            app_handle: app_handle.clone(),
            legacy_db_path,
            default_export_dir,
            synthesis_in_progress: AtomicBool::new(false),
        };

        let export_dir = manager.resolve_export_dir();
        manager.ensure_export_structure(&export_dir)?;
        manager.init_database_at(&export_dir)?;

        Ok(manager)
    }

    pub fn default_export_dir(&self) -> &Path {
        &self.default_export_dir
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

    fn db_path_for_export_dir(export_dir: &Path) -> PathBuf {
        export_dir.join(".digital_self").join("digital_self.db")
    }

    fn get_connection(&self) -> Result<Connection> {
        let export_dir = self.resolve_export_dir();
        self.init_database_at(&export_dir)
    }

    fn init_database_at(&self, export_dir: &Path) -> Result<Connection> {
        let db_path = Self::db_path_for_export_dir(export_dir);
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)?;
        }

        // One-time migration from legacy app-data-only DB into portable folder DB
        if !db_path.exists() && self.legacy_db_path.exists() {
            if let Err(e) = fs::copy(&self.legacy_db_path, &db_path) {
                warn!(
                    "Failed to migrate legacy digital_self.db to {}: {}",
                    db_path.display(),
                    e
                );
            } else {
                info!(
                    "Migrated legacy digital_self.db into portable folder: {}",
                    db_path.display()
                );
            }
        }

        let conn = Connection::open(&db_path)?;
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
                synthesis_id INTEGER,
                history_entry_id INTEGER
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
            );

            CREATE TABLE IF NOT EXISTS memory_fragments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                voice_log_id INTEGER UNIQUE,
                created_at INTEGER NOT NULL,
                last_accessed INTEGER NOT NULL,
                importance INTEGER NOT NULL DEFAULT 5,
                category TEXT NOT NULL DEFAULT 'general',
                memory_tier TEXT NOT NULL DEFAULT 'standard',
                decay_rate REAL NOT NULL DEFAULT 1.0,
                summary TEXT NOT NULL,
                facts_json TEXT NOT NULL DEFAULT '[]',
                emotion TEXT,
                preferences_json TEXT NOT NULL DEFAULT '[]',
                keywords_json TEXT NOT NULL DEFAULT '[]',
                embedding_model TEXT,
                embedding_dim INTEGER NOT NULL DEFAULT 0,
                embedding_blob BLOB
            );
            CREATE INDEX IF NOT EXISTS idx_memory_fragments_tier ON memory_fragments(memory_tier, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_memory_fragments_importance ON memory_fragments(importance DESC, last_accessed DESC);",
        )?;

        let has_history_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('voice_logs') WHERE name = 'history_entry_id'",
            [],
            |row| row.get(0),
        )?;
        if !has_history_col {
            conn.execute(
                "ALTER TABLE voice_logs ADD COLUMN history_entry_id INTEGER",
                [],
            )?;
        }

        let has_uuid_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('voice_logs') WHERE name = 'event_uuid'",
            [],
            |row| row.get(0),
        )?;
        if !has_uuid_col {
            conn.execute("ALTER TABLE voice_logs ADD COLUMN event_uuid TEXT", [])?;
        }
        conn.execute(
            "UPDATE voice_logs SET event_uuid = 'handy2-local-' || id WHERE event_uuid IS NULL OR event_uuid = ''",
            [],
        )?;

        let has_synced_col: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('voice_logs') WHERE name = 'server_synced'",
            [],
            |row| row.get(0),
        )?;
        if !has_synced_col {
            conn.execute(
                "ALTER TABLE voice_logs ADD COLUMN server_synced INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }

        Ok(conn)
    }

    fn ensure_export_structure(&self, export_dir: &Path) -> Result<()> {
        fs::create_dir_all(export_dir)?;
        fs::create_dir_all(export_dir.join(".digital_self"))?;
        fs::create_dir_all(export_dir.join("logs"))?;
        fs::create_dir_all(export_dir.join("digests"))?;
        fs::create_dir_all(export_dir.join("topics"))?;

        let persona_path = export_dir.join("persona.md");
        if !persona_path.exists() {
            fs::write(&persona_path, DEFAULT_PERSONA_TEMPLATE)?;
        }

        let json_path = export_dir.join("digital-self.json");
        if !json_path.exists() {
            let empty_doc = StandardDigitalSelfDocument {
                schema_version: "digital-self/v1".to_string(),
                generated_at: Utc::now().to_rfc3339(),
                source_app: "Voice Input History".to_string(),
                stats: DigitalSelfStatsSnapshot {
                    total_logs: 0,
                    synthesized_logs: 0,
                    total_words: 0,
                    last_synthesis_at: None,
                },
                memory_stats: MemoryStatsSnapshot::default(),
                profile: StandardDigitalSelfProfile::default(),
                recent_digests: Vec::new(),
                portable_system_prompt: build_portable_system_prompt(
                    &StandardDigitalSelfProfile::default(),
                    &fs::read_to_string(&persona_path).unwrap_or_default(),
                    &[],
                ),
            };
            fs::write(json_path, serde_json::to_string_pretty(&empty_doc)?)?;
        }
        Ok(())
    }

    /// Switch the storage directory cleanly.
    /// - If the target directory already contains a portable `.digital_self/digital_self.db`,
    ///   it reattaches immediately so existing data is preserved and reused after reinstalls.
    /// - If the target directory is fresh and `from_dir` has an existing DB/files, copies them over.
    pub fn switch_export_directory(&self, from_dir: &Path, to_dir: &Path) -> Result<()> {
        if from_dir == to_dir {
            self.ensure_export_structure(to_dir)?;
            let _ = self.init_database_at(to_dir)?;
            return Ok(());
        }

        fs::create_dir_all(to_dir)?;
        let target_db = Self::db_path_for_export_dir(to_dir);
        let source_db = Self::db_path_for_export_dir(from_dir);

        if target_db.exists() {
            info!(
                "Reattaching existing Digital Self archive at {}",
                to_dir.display()
            );
            self.ensure_export_structure(to_dir)?;
            let _ = self.init_database_at(to_dir)?;
        } else {
            if source_db.exists() {
                if let Some(parent) = target_db.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(&source_db, &target_db)?;
            }
            for sub in ["logs", "digests", "topics"] {
                let src_sub = from_dir.join(sub);
                if src_sub.exists() {
                    copy_dir_missing(&src_sub, &to_dir.join(sub))?;
                }
            }
            for file in ["persona.md", "digital-self.json"] {
                let src_file = from_dir.join(file);
                let dst_file = to_dir.join(file);
                if src_file.exists() && !dst_file.exists() {
                    fs::copy(&src_file, &dst_file)?;
                }
            }
            self.ensure_export_structure(to_dir)?;
            let _ = self.init_database_at(to_dir)?;
        }

        if let Err(e) = (DigitalSelfUpdatePayload::DirectoryChanged {
            export_dir: to_dir.to_string_lossy().into_owned(),
        })
        .emit(&self.app_handle)
        {
            warn!("Failed to emit directory_changed event: {}", e);
        }

        Ok(())
    }

    pub fn read_persona_markdown(&self) -> Result<String> {
        let export_dir = self.resolve_export_dir();
        self.ensure_export_structure(&export_dir)?;
        Ok(fs::read_to_string(export_dir.join("persona.md"))?)
    }

    pub fn read_standard_document(&self) -> Result<StandardDigitalSelfDocument> {
        let export_dir = self.resolve_export_dir();
        self.ensure_export_structure(&export_dir)?;
        let raw = fs::read_to_string(export_dir.join("digital-self.json"))?;
        match serde_json::from_str::<StandardDigitalSelfDocument>(&raw) {
            Ok(doc) => Ok(doc),
            Err(_) => {
                let persona = self.read_persona_markdown().unwrap_or_default();
                Ok(StandardDigitalSelfDocument {
                    schema_version: "digital-self/v1".to_string(),
                    generated_at: Utc::now().to_rfc3339(),
                    source_app: "Voice Input History".to_string(),
                    stats: DigitalSelfStatsSnapshot {
                        total_logs: 0,
                        synthesized_logs: 0,
                        total_words: 0,
                        last_synthesis_at: None,
                    },
                    memory_stats: MemoryStatsSnapshot::default(),
                    profile: StandardDigitalSelfProfile::default(),
                    recent_digests: Vec::new(),
                    portable_system_prompt: build_portable_system_prompt(
                        &StandardDigitalSelfProfile::default(),
                        &persona,
                        &[],
                    ),
                })
            }
        }
    }

    pub fn save_persona_markdown(&self, content: String) -> Result<()> {
        let export_dir = self.resolve_export_dir();
        self.ensure_export_structure(&export_dir)?;
        fs::write(export_dir.join("persona.md"), &content)?;

        if let Ok(mut doc) = self.read_standard_document() {
            let core_memories = self
                .get_connection()
                .and_then(|c| Self::fetch_core_memories_from_conn(&c, 12))
                .unwrap_or_default();
            doc.generated_at = Utc::now().to_rfc3339();
            doc.portable_system_prompt =
                build_portable_system_prompt(&doc.profile, &content, &core_memories);
            if let Ok(json_str) = serde_json::to_string_pretty(&doc) {
                let _ = fs::write(export_dir.join("digital-self.json"), json_str);
            }
        }

        if let Err(e) = DigitalSelfUpdatePayload::PersonaSaved.emit(&self.app_handle) {
            warn!("Failed to emit digital self persona_saved event: {}", e);
        }
        Ok(())
    }

    pub fn pending_count(&self) -> Result<i64> {
        let conn = self.get_connection()?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM voice_logs WHERE synthesized = 0",
            [],
            |row| row.get(0),
        )?;
        Ok(count)
    }

    /// Returns `(base_url, api_token, device_id)` when optional Home Server mode is enabled.
    pub fn server_config(&self) -> Option<(String, String, String)> {
        let settings = get_settings(&self.app_handle);
        if !settings.digital_self_server_enabled {
            return None;
        }
        let url = settings
            .digital_self_server_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        if url.is_empty() {
            return None;
        }
        let token = settings.digital_self_server_token.trim().to_string();
        let device_id = {
            let custom = settings.digital_self_device_id.trim();
            if custom.is_empty() {
                format!("handy2-{}", current_platform_label())
            } else {
                custom.to_string()
            }
        };
        Some((url, token, device_id))
    }

    pub fn local_unsynced_count(&self) -> Result<i64> {
        let conn = self.get_connection()?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM voice_logs WHERE COALESCE(server_synced, 0) = 0",
            [],
            |row| row.get(0),
        )?;
        Ok(count)
    }

    pub fn cache_persona_locally(&self, persona_markdown: &str) {
        let trimmed = persona_markdown.trim();
        if trimmed.is_empty() {
            return;
        }
        let export_dir = self.resolve_export_dir();
        if self.ensure_export_structure(&export_dir).is_ok() {
            if let Err(err) = fs::write(export_dir.join("persona.md"), format!("{trimmed}\n")) {
                warn!("Failed to cache server persona.md locally: {}", err);
            }
        }
    }

    /// Uploads any local voice logs not yet synced to the configured Home Server.
    /// Uses `event_uuid` deduplication on the server so retries are idempotent.
    pub async fn sync_pending_logs_to_server(&self) -> Result<ServerSyncResult> {
        let (url, token, device_id) = self
            .server_config()
            .ok_or_else(|| anyhow!("Digital Self Home Server sync is not enabled."))?;

        let mut total_uploaded: i64 = 0;
        let mut total_duplicates: i64 = 0;

        loop {
            let batch: Vec<(i64, RemoteVoiceLogItem)> = {
                let conn = self.get_connection()?;
                let mut stmt = conn.prepare(
                    "SELECT id, COALESCE(event_uuid, 'handy2-local-' || id) AS event_uuid,
                            timestamp, mode, raw_text, processed_text, language, active_app,
                            audio_duration_ms
                     FROM voice_logs
                     WHERE COALESCE(server_synced, 0) = 0
                     ORDER BY id ASC
                     LIMIT 50",
                )?;
                let rows = stmt
                    .query_map([], |row| {
                        let id: i64 = row.get("id")?;
                        let event_uuid: String = row.get("event_uuid")?;
                        let timestamp: i64 = row.get("timestamp")?;
                        let mode: String = row.get("mode")?;
                        let raw_text: String = row.get("raw_text")?;
                        let processed_text: Option<String> = row.get("processed_text")?;
                        let language: Option<String> = row.get("language")?;
                        let active_app: Option<String> = row.get("active_app")?;
                        let audio_duration_ms: i64 = row.get("audio_duration_ms")?;
                        Ok((
                            id,
                            RemoteVoiceLogItem {
                                event_uuid,
                                device_id: device_id.clone(),
                                device_name: Some("Handy2 Desktop".to_string()),
                                platform: current_platform_label().to_string(),
                                timestamp,
                                mode,
                                raw_text,
                                processed_text,
                                language,
                                active_app,
                                audio_duration_ms,
                            },
                        ))
                    })?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                rows
            };

            if batch.is_empty() {
                break;
            }

            let ids: Vec<i64> = batch.iter().map(|(id, _)| *id).collect();
            let items: Vec<RemoteVoiceLogItem> = batch.into_iter().map(|(_, item)| item).collect();
            let resp = digital_self_server::upload_logs_batch(&url, &token, items).await?;

            total_uploaded += resp.inserted;
            total_duplicates += resp.duplicates;

            let conn = self.get_connection()?;
            let mut mark_stmt =
                conn.prepare("UPDATE voice_logs SET server_synced = 1 WHERE id = ?1")?;
            for id in ids {
                mark_stmt.execute(params![id])?;
            }
        }

        let remaining_unsynced = self.local_unsynced_count().unwrap_or(0);
        Ok(ServerSyncResult {
            uploaded: total_uploaded,
            duplicates: total_duplicates,
            remaining_unsynced,
        })
    }

    pub fn record_voice_log(
        &self,
        mode: VoiceCaptureMode,
        raw_text: String,
        processed_text: Option<String>,
        language: Option<String>,
        active_app: Option<String>,
        audio_duration_ms: i64,
        history_entry_id: Option<i64>,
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

        let export_dir = self.resolve_export_dir();
        let entry = self.insert_voice_log_with_export(
            &export_dir,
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
            history_entry_id,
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
        history_entry_id: Option<i64>,
    ) -> Result<VoiceLogEntry> {
        let conn = self.init_database_at(export_dir)?;
        let event_uuid = next_event_uuid(timestamp);
        conn.execute(
            "INSERT INTO voice_logs (
                timestamp, local_date, local_time, mode, raw_text, processed_text,
                language, active_app, audio_duration_ms, word_count, synthesized, synthesis_id,
                history_entry_id, event_uuid, server_synced
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, NULL, ?11, ?12, 0)",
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
                history_entry_id,
                &event_uuid,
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
            memory: None,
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

    fn map_memory_fragment_fields(
        row: &rusqlite::Row<'_>,
        prefix: &str,
    ) -> rusqlite::Result<Option<MemoryFragmentInfo>> {
        let id_col = format!("{prefix}id");
        let Some(mf_id) = row.get::<_, Option<i64>>(id_col.as_str())? else {
            return Ok(None);
        };
        let tier_str: String = row
            .get::<_, Option<String>>(format!("{prefix}memory_tier").as_str())?
            .unwrap_or_else(|| "standard".to_string());
        let facts_raw: String = row
            .get::<_, Option<String>>(format!("{prefix}facts_json").as_str())?
            .unwrap_or_else(|| "[]".to_string());
        let prefs_raw: String = row
            .get::<_, Option<String>>(format!("{prefix}preferences_json").as_str())?
            .unwrap_or_else(|| "[]".to_string());
        let kw_raw: String = row
            .get::<_, Option<String>>(format!("{prefix}keywords_json").as_str())?
            .unwrap_or_else(|| "[]".to_string());
        let emb_dim: i64 = row
            .get::<_, Option<i64>>(format!("{prefix}embedding_dim").as_str())?
            .unwrap_or(0);

        Ok(Some(MemoryFragmentInfo {
            id: mf_id,
            voice_log_id: row.get(format!("{prefix}voice_log_id").as_str())?,
            created_at: row
                .get::<_, Option<i64>>(format!("{prefix}created_at").as_str())?
                .unwrap_or(0),
            last_accessed: row
                .get::<_, Option<i64>>(format!("{prefix}last_accessed").as_str())?
                .unwrap_or(0),
            importance: row
                .get::<_, Option<i64>>(format!("{prefix}importance").as_str())?
                .unwrap_or(5),
            category: row
                .get::<_, Option<String>>(format!("{prefix}category").as_str())?
                .unwrap_or_else(|| "general".to_string()),
            memory_tier: MemoryTier::parse(&tier_str),
            decay_rate: row
                .get::<_, Option<f64>>(format!("{prefix}decay_rate").as_str())?
                .unwrap_or(1.0),
            summary: row
                .get::<_, Option<String>>(format!("{prefix}summary").as_str())?
                .unwrap_or_default(),
            facts: serde_json::from_str(&facts_raw).unwrap_or_default(),
            emotion: row.get(format!("{prefix}emotion").as_str())?,
            preferences: serde_json::from_str(&prefs_raw).unwrap_or_default(),
            keywords: serde_json::from_str(&kw_raw).unwrap_or_default(),
            embedding_model: row.get(format!("{prefix}embedding_model").as_str())?,
            has_embedding: emb_dim > 0,
        }))
    }

    fn map_voice_log(row: &rusqlite::Row<'_>) -> rusqlite::Result<VoiceLogEntry> {
        let mode_str: String = row.get("mode")?;
        let synthesized_int: i64 = row.get("synthesized")?;
        let memory = Self::map_memory_fragment_fields(row, "mf_").unwrap_or(None);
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
            memory,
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

        let memory_stats = Self::query_memory_stats(&conn)?;
        let core_memories = Self::fetch_core_memories_from_conn(&conn, 12)?;

        let export_dir = self.resolve_export_dir();
        let persona_markdown = self.read_persona_markdown()?;
        let standard_doc = self.read_standard_document()?;
        let universal_ai_context =
            build_portable_system_prompt(&standard_doc.profile, &persona_markdown, &core_memories);

        Ok(DigitalSelfOverview {
            total_logs,
            pending_logs,
            total_words,
            synthesis_count,
            last_synthesis_at,
            export_dir: export_dir.to_string_lossy().into_owned(),
            persona_markdown,
            standard_profile: standard_doc.profile,
            universal_ai_context,
            recent_syntheses,
            memory_stats,
            core_memories,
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
            where_clauses.push("v.synthesized = 0".to_string());
        }
        if let Some(m) = mode_filter {
            sql_params.push(rusqlite::types::Value::Text(m));
            where_clauses.push(format!("v.mode = ?{}", sql_params.len()));
        }
        if let Some(search) = q {
            let pattern = format!("%{}%", search);
            sql_params.push(rusqlite::types::Value::Text(pattern.clone()));
            let p1 = sql_params.len();
            sql_params.push(rusqlite::types::Value::Text(pattern.clone()));
            let p2 = sql_params.len();
            sql_params.push(rusqlite::types::Value::Text(pattern.clone()));
            let p3 = sql_params.len();
            sql_params.push(rusqlite::types::Value::Text(pattern));
            let p4 = sql_params.len();
            where_clauses.push(format!(
                "(v.raw_text LIKE ?{p1} OR COALESCE(v.processed_text, '') LIKE ?{p2} OR COALESCE(v.active_app, '') LIKE ?{p3} OR COALESCE(m.summary, '') LIKE ?{p4})"
            ));
        }

        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        let count_sql = format!(
            "SELECT COUNT(*) FROM voice_logs v LEFT JOIN memory_fragments m ON m.voice_log_id = v.id {where_sql}"
        );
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
            "SELECT v.id, v.timestamp, v.local_date, v.local_time, v.mode, v.raw_text, v.processed_text,
                    v.language, v.active_app, v.audio_duration_ms, v.word_count, v.synthesized, v.synthesis_id,
                    m.id AS mf_id, m.voice_log_id AS mf_voice_log_id, m.created_at AS mf_created_at,
                    m.last_accessed AS mf_last_accessed, m.importance AS mf_importance,
                    m.category AS mf_category, m.memory_tier AS mf_memory_tier, m.decay_rate AS mf_decay_rate,
                    m.summary AS mf_summary, m.facts_json AS mf_facts_json, m.emotion AS mf_emotion,
                    m.preferences_json AS mf_preferences_json, m.keywords_json AS mf_keywords_json,
                    m.embedding_model AS mf_embedding_model, m.embedding_dim AS mf_embedding_dim
             FROM voice_logs v
             LEFT JOIN memory_fragments m ON m.voice_log_id = v.id
             {where_sql}
             ORDER BY v.timestamp DESC, v.id DESC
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
        let _ = conn.execute(
            "DELETE FROM memory_fragments WHERE voice_log_id = ?1",
            params![id],
        );
        if let Err(e) = (DigitalSelfUpdatePayload::LogDeleted { id }).emit(&self.app_handle) {
            warn!("Failed to emit digital self log_deleted event: {}", e);
        }
        Ok(())
    }

    pub async fn synthesize_pending_logs(&self) -> Result<SynthesisRunResult> {
        if self
            .synthesis_in_progress
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(anyhow!("A Digital Self synthesis is already in progress."));
        }
        let _guard = SynthesisGuard(&self.synthesis_in_progress);

        if let Some((url, token, _)) = self.server_config() {
            if let Err(err) = self.sync_pending_logs_to_server().await {
                warn!(
                    "Pre-synthesis sync of local logs to Home Server failed: {}",
                    err
                );
            }
            let result = digital_self_server::synthesize(&url, &token).await?;
            self.cache_persona_locally(&result.persona_markdown);
            if let Err(e) = (DigitalSelfUpdatePayload::Synthesized {
                synthesis_id: result.synthesis.id,
            })
            .emit(&self.app_handle)
            {
                warn!("Failed to emit digital self synthesized event: {}", e);
            }
            return Ok(result);
        }

        let mut total_synthesized_in_run: i64 = 0;
        let mut last_result: Option<SynthesisRunResult> = None;

        loop {
            let pending_batch = self.fetch_pending_logs_with_history_ids(MAX_SYNTHESIS_BATCH)?;
            if pending_batch.is_empty() {
                break;
            }

            let settings = get_settings(&self.app_handle);

            // Backfill short-term extraction + embedding for any pending logs in this batch
            for (log, _) in &pending_batch {
                if log.memory.is_none() || !log.memory.as_ref().is_some_and(|m| m.has_embedding) {
                    if let Err(err) = self.enrich_voice_log(log).await {
                        warn!(
                            "Short-term extraction/embedding skipped for log {}: {}",
                            log.id, err
                        );
                    }
                }
            }

            // Re-fetch batch with newly enriched memory metadata attached
            let enriched_batch = self.fetch_pending_logs_with_history_ids(MAX_SYNTHESIS_BATCH)?;
            let pending_batch = if enriched_batch.is_empty() {
                pending_batch
            } else {
                enriched_batch
            };

            let current_persona = self.read_persona_markdown()?;
            let existing_doc = self.read_standard_document()?;
            let core_memories = {
                let conn = self.get_connection()?;
                Self::fetch_core_memories_from_conn(&conn, 25)?
            };

            let mut core_block = String::new();
            for mem in &core_memories {
                core_block.push_str(&format!(
                    "- [{} | importance {}/10] {}\n",
                    mem.category, mem.importance, mem.summary
                ));
            }

            let mut logs_block = String::new();
            for (log, _) in &pending_batch {
                let text = log.processed_text.as_deref().unwrap_or(&log.raw_text);
                let app = log.active_app.as_deref().unwrap_or("Desktop");
                if let Some(mem) = &log.memory {
                    let emo = mem.emotion.as_deref().unwrap_or("-");
                    let facts = if mem.facts.is_empty() {
                        String::new()
                    } else {
                        format!(" | facts: {}", mem.facts.join("; "))
                    };
                    logs_block.push_str(&format!(
                        "- [{} {} | {} | {} | tier={} imp={}/10 cat={} mood={}{}] {}\n",
                        log.local_date,
                        log.local_time,
                        log.mode.display_label(),
                        app,
                        mem.memory_tier.as_str(),
                        mem.importance,
                        mem.category,
                        emo,
                        facts,
                        text
                    ));
                } else {
                    logs_block.push_str(&format!(
                        "- [{} {} | {} | {}] {}\n",
                        log.local_date,
                        log.local_time,
                        log.mode.display_label(),
                        app,
                        text
                    ));
                }
            }

            let existing_json_pretty =
                serde_json::to_string_pretty(&existing_doc.profile).unwrap_or_default();

            let user_content = format!(
                "=== CORE MEMORIES (FIXED SYSTEM PROMPT TIER) ===\n{}\n\n=== EXISTING STANDARD PROFILE (JSON) ===\n{}\n\n=== EXISTING DIGITAL SELF PROFILE (MARKDOWN) ===\n{}\n\n=== NEW CHRONOLOGICAL VOICE LOGS ({} entries) ===\n{}",
                if core_block.is_empty() {
                    "(None promoted yet)"
                } else {
                    &core_block
                },
                existing_json_pretty,
                current_persona,
                pending_batch.len(),
                logs_block
            );

            let system_prompt = format!(
                "{}\n\nAdditional Consolidation Rule: Include a \"core_memories\" array inside the Standard Digital Self JSON with enduring core truths (values, identity, family, career mission) promoted to permanent memory, reconciling any contradictions against older logs.",
                settings.digital_self_synthesis_prompt
            );
            let consolidation_model = effective_consolidation_model(&settings);
            let (provider_label, model_name, raw_output) = run_digital_self_llm(
                &settings,
                Some(&consolidation_model),
                &system_prompt,
                &user_content,
            )
            .await?;

            let parsed =
                parse_synthesis_response(&raw_output, &current_persona, &existing_doc.profile);

            let now_ts = Utc::now().timestamp();
            let (local_date, _) = format_local_date_time(now_ts);
            let export_dir = self.resolve_export_dir();
            self.ensure_export_structure(&export_dir)?;

            let conn = self.init_database_at(&export_dir)?;
            conn.execute(
                "INSERT INTO syntheses (
                    created_at, local_date, log_count, provider_label, model_name,
                    digest_markdown, persona_snapshot
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    now_ts,
                    &local_date,
                    pending_batch.len() as i64,
                    &provider_label,
                    &model_name,
                    &parsed.digest_markdown,
                    &parsed.updated_persona,
                ],
            )?;
            let synthesis_id = conn.last_insert_rowid();

            let mut history_ids: Vec<i64> = Vec::new();
            let mut legacy_max_ts: Option<i64> = None;
            for (log, hist_id) in &pending_batch {
                conn.execute(
                    "UPDATE voice_logs SET synthesized = 1, synthesis_id = ?1 WHERE id = ?2",
                    params![synthesis_id, log.id],
                )?;
                if let Some(hid) = hist_id {
                    history_ids.push(*hid);
                } else {
                    legacy_max_ts =
                        Some(legacy_max_ts.map_or(log.timestamp, |prev| prev.max(log.timestamp)));
                }
            }

            let (total_logs, synthesized_logs, total_words, remaining_pending): (
                i64,
                i64,
                i64,
                i64,
            ) = conn.query_row(
                "SELECT
                    COUNT(*),
                    COALESCE(SUM(CASE WHEN synthesized = 1 THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(word_count), 0),
                    COALESCE(SUM(CASE WHEN synthesized = 0 THEN 1 ELSE 0 END), 0)
                 FROM voice_logs",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;

            let memory_stats = Self::query_memory_stats(&conn)?;
            let updated_core_memories = Self::fetch_core_memories_from_conn(&conn, 20)?;

            let mut recent_digests = Vec::new();
            let mut digest_stmt =
                conn.prepare("SELECT digest_markdown FROM syntheses ORDER BY id DESC LIMIT 5")?;
            let digest_rows = digest_stmt.query_map([], |row| row.get::<_, String>(0))?;
            for item in digest_rows.flatten() {
                recent_digests.push(item);
            }

            let persona_with_frontmatter = ensure_persona_frontmatter(
                &parsed.updated_persona,
                &local_date,
                total_logs,
                synthesized_logs,
            );
            fs::write(export_dir.join("persona.md"), &persona_with_frontmatter)?;

            let portable_system_prompt = build_portable_system_prompt(
                &parsed.profile,
                &persona_with_frontmatter,
                &updated_core_memories,
            );

            let standard_doc = StandardDigitalSelfDocument {
                schema_version: "digital-self/v1".to_string(),
                generated_at: Utc::now().to_rfc3339(),
                source_app: "Voice Input History".to_string(),
                stats: DigitalSelfStatsSnapshot {
                    total_logs,
                    synthesized_logs,
                    total_words,
                    last_synthesis_at: Some(now_ts),
                },
                memory_stats,
                profile: parsed.profile.clone(),
                recent_digests,
                portable_system_prompt: portable_system_prompt.clone(),
            };
            fs::write(
                export_dir.join("digital-self.json"),
                serde_json::to_string_pretty(&standard_doc)?,
            )?;

            write_topic_markdown_files(&export_dir, &parsed.profile, &local_date)?;

            let digest_file = export_dir
                .join("digests")
                .join(format!("{}_synthesis-{}.md", local_date, synthesis_id));
            let digest_doc = format!(
                "# Digital Self Digest ({})\n\n- Entries synthesized: {}\n- Model: {} ({})\n\n{}\n",
                local_date,
                pending_batch.len(),
                model_name,
                provider_label,
                parsed.digest_markdown
            );
            fs::write(digest_file, digest_doc)?;

            // Remove the integrated entries (and their WAVs) from the active History inbox
            if let Some(hm) = self.app_handle.try_state::<Arc<HistoryManager>>() {
                if let Err(err) = hm.delete_synthesized_entries(&history_ids, legacy_max_ts) {
                    warn!("Failed to clear synthesized entries from history: {}", err);
                }
            }

            total_synthesized_in_run += pending_batch.len() as i64;

            let synthesis = SynthesisEntry {
                id: synthesis_id,
                created_at: now_ts,
                local_date,
                log_count: total_synthesized_in_run,
                provider_label,
                model_name,
                digest_markdown: parsed.digest_markdown,
            };

            if let Err(e) =
                (DigitalSelfUpdatePayload::Synthesized { synthesis_id }).emit(&self.app_handle)
            {
                warn!("Failed to emit digital self synthesized event: {}", e);
            }

            info!(
                "Digital Self synthesis #{} completed ({} logs in batch, {} total in run)",
                synthesis_id,
                pending_batch.len(),
                total_synthesized_in_run
            );

            last_result = Some(SynthesisRunResult {
                synthesis,
                persona_markdown: persona_with_frontmatter,
                standard_profile: parsed.profile,
                universal_ai_context: portable_system_prompt,
                remaining_pending,
            });
        }

        last_result.ok_or_else(|| anyhow!("No pending voice logs to synthesize."))
    }

    pub async fn ask_digital_self(&self, question: String) -> Result<String> {
        let trimmed_q = question.trim();
        if trimmed_q.is_empty() {
            return Err(anyhow!("Question cannot be empty."));
        }

        if let Some((url, token, _)) = self.server_config() {
            return digital_self_server::ask(&url, &token, trimmed_q).await;
        }

        let persona = self.read_persona_markdown()?;
        let core_memories = {
            let conn = self.get_connection()?;
            Self::fetch_core_memories_from_conn(&conn, 20)?
        };
        let scored_memories = self
            .search_memories(trimmed_q, 24)
            .await
            .unwrap_or_default();
        let relevant_logs = self.search_relevant_logs(trimmed_q, 20)?;
        let settings = get_settings(&self.app_handle);

        let mut core_context = String::new();
        for mem in &core_memories {
            core_context.push_str(&format!(
                "- [{} | importance {}/10] {}\n",
                mem.category, mem.importance, mem.summary
            ));
        }

        let mut hybrid_context = String::new();
        for item in &scored_memories {
            let frag = &item.fragment;
            let (date, _) = format_local_date_time(frag.created_at);
            hybrid_context.push_str(&format!(
                "- [{} | {} | tier={} imp={}/10 | score={:.3} (vec={:.2} decay={:.2})] {}\n",
                date,
                frag.category,
                frag.memory_tier.as_str(),
                frag.importance,
                item.final_score,
                item.vector_score,
                item.recency_score,
                frag.summary
            ));
            if !frag.facts.is_empty() {
                hybrid_context.push_str(&format!("  facts: {}\n", frag.facts.join("; ")));
            }
        }

        let mut logs_context = String::new();
        for log in &relevant_logs {
            let text = log.processed_text.as_deref().unwrap_or(&log.raw_text);
            let app = log.active_app.as_deref().unwrap_or("Desktop");
            logs_context.push_str(&format!(
                "- [{} {} | {}] {}\n",
                log.local_date, log.local_time, app, text
            ));
        }

        let system_prompt = format!(
            "You are the user's Digital Self reflection assistant.\n\
             Answer the user's question based strictly on their fixed Core Self System Profile, hybrid time-decay retrieved memories, and raw voice logs below.\n\
             Respond in the same language as the user's question (Korean if asked in Korean).\n\
             Cite dates or recurring patterns when helpful, and clearly state if the recorded memories do not contain enough evidence.\n\n\
             === CORE DIGITAL SELF (FIXED SYSTEM PROMPT TIER) ===\n{}\n\n\
             === DIGITAL SELF PERSONA ===\n{}",
            if core_context.is_empty() {
                "(No core memories promoted yet)"
            } else {
                &core_context
            },
            persona
        );

        let user_content = format!(
            "=== HYBRID RANKED MEMORIES (Vector + Time-Decay + Importance) ===\n{}\n\n\
             === RELEVANT RAW VOICE LOGS ===\n{}\n\n\
             === QUESTION ===\n{}",
            if hybrid_context.is_empty() {
                "(No structured memory fragments indexed yet)"
            } else {
                &hybrid_context
            },
            if logs_context.is_empty() {
                "(No voice logs recorded yet)"
            } else {
                &logs_context
            },
            trimmed_q
        );

        let model = effective_consolidation_model(&settings);
        let (_provider, _model, answer) =
            run_digital_self_llm(&settings, Some(&model), &system_prompt, &user_content).await?;
        Ok(answer)
    }

    /// Run short-term structured extraction and embedding vectorization for a single voice log.
    /// Returns `Ok(true)` when a vector embedding was stored alongside the fragment.
    pub async fn enrich_voice_log(&self, entry: &VoiceLogEntry) -> Result<bool> {
        let text = entry
            .processed_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(entry.raw_text.trim());
        if text.is_empty() {
            return Ok(false);
        }

        let settings = get_settings(&self.app_handle);
        let short_term_model = effective_short_term_model(&settings);
        let extract_prompt = "Extract a concise JSON memory fragment from this single spoken voice log.\n\
            Return ONLY valid JSON with these keys:\n\
            {\n\
              \"summary\": \"1-sentence factual summary in the speaker's language\",\n\
              \"facts\": [\"atomic fact\"],\n\
              \"emotion\": \"short mood label\",\n\
              \"preferences\": [\"like or dislike mentioned\"],\n\
              \"keywords\": [\"keyword1\", \"keyword2\"],\n\
              \"category\": \"values|identity|work_project|interest|preference|emotion|schedule|daily_life|relationship|goal\",\n\
              \"importance\": 1..10,\n\
              \"memory_tier\": \"core|standard|volatile\"\n\
            }\n\
            Tier rules:\n\
            - \"volatile\" (importance 1-4): transient errands, today's meal, weather, temporary remarks.\n\
            - \"standard\" (importance 5-7): ongoing work tasks, ideas, general interests or habits.\n\
            - \"core\" (importance 8-10): core identity, family, career mission, enduring values or major life decisions.";

        let user_msg = format!(
            "[{} {} | {} | app={}]\n{}",
            entry.local_date,
            entry.local_time,
            entry.mode.display_label(),
            entry.active_app.as_deref().unwrap_or("Desktop"),
            text
        );

        let extracted = match run_digital_self_llm(
            &settings,
            Some(&short_term_model),
            extract_prompt,
            &user_msg,
        )
        .await
        {
            Ok((_, _, raw)) => parse_short_term_extraction(&raw, text),
            Err(err) => {
                warn!(
                    "Short-term LLM extraction failed for log {}: {}",
                    entry.id, err
                );
                None
            }
        };

        let meta = extracted.clone().unwrap_or_else(|| ShortTermExtraction {
            summary: text.to_string(),
            facts: Vec::new(),
            emotion: None,
            preferences: Vec::new(),
            keywords: Vec::new(),
            category: "general".to_string(),
            importance: 5,
            memory_tier: MemoryTier::Standard,
        });

        let embed_input = format!(
            "{}\nCategory: {}\nFacts: {}\nKeywords: {}\nText: {}",
            meta.summary,
            meta.category,
            meta.facts.join("; "),
            meta.keywords.join(", "),
            text
        );

        let (embedding_vec, embedding_model_used) =
            match run_digital_self_embedding(&settings, &embed_input).await {
                Ok((model_used, vec)) => (Some(vec), Some(model_used)),
                Err(err) => {
                    warn!("Embedding generation failed for log {}: {}", entry.id, err);
                    (None, None)
                }
            };

        if extracted.is_none() && embedding_vec.is_none() {
            return Err(anyhow!(
                "Both short-term extraction and embedding failed (check API key and model configuration)."
            ));
        }

        let now_ts = Utc::now().timestamp();
        let decay_rate = meta.memory_tier.default_decay_rate();
        let facts_json = serde_json::to_string(&meta.facts).unwrap_or_else(|_| "[]".to_string());
        let prefs_json =
            serde_json::to_string(&meta.preferences).unwrap_or_else(|_| "[]".to_string());
        let kw_json = serde_json::to_string(&meta.keywords).unwrap_or_else(|_| "[]".to_string());
        let (emb_dim, emb_blob): (i64, Option<Vec<u8>>) = match &embedding_vec {
            Some(v) => (v.len() as i64, Some(encode_embedding(v))),
            None => (0, None),
        };

        let conn = self.get_connection()?;
        conn.execute(
            "INSERT INTO memory_fragments (
                voice_log_id, created_at, last_accessed, importance, category, memory_tier,
                decay_rate, summary, facts_json, emotion, preferences_json, keywords_json,
                embedding_model, embedding_dim, embedding_blob
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            ON CONFLICT(voice_log_id) DO UPDATE SET
                importance = excluded.importance,
                category = excluded.category,
                memory_tier = excluded.memory_tier,
                decay_rate = excluded.decay_rate,
                summary = excluded.summary,
                facts_json = excluded.facts_json,
                emotion = excluded.emotion,
                preferences_json = excluded.preferences_json,
                keywords_json = excluded.keywords_json,
                embedding_model = COALESCE(excluded.embedding_model, memory_fragments.embedding_model),
                embedding_dim = CASE WHEN excluded.embedding_dim > 0 THEN excluded.embedding_dim ELSE memory_fragments.embedding_dim END,
                embedding_blob = COALESCE(excluded.embedding_blob, memory_fragments.embedding_blob)",
            params![
                entry.id,
                entry.timestamp,
                now_ts,
                meta.importance.clamp(1, 10),
                meta.category,
                meta.memory_tier.as_str(),
                decay_rate,
                meta.summary,
                facts_json,
                meta.emotion,
                prefs_json,
                kw_json,
                embedding_model_used,
                emb_dim,
                emb_blob,
            ],
        )?;

        if let Err(e) = (DigitalSelfUpdatePayload::MemoryEnriched {
            voice_log_id: entry.id,
        })
        .emit(&self.app_handle)
        {
            warn!("Failed to emit digital self memory_enriched event: {}", e);
        }

        Ok(embedding_vec.is_some())
    }

    /// Backfill short-term extraction and vector embeddings for existing voice logs
    /// that do not yet have a complete `memory_fragments` entry.
    pub async fn backfill_missing_memories(&self, limit: usize) -> Result<BackfillResult> {
        let missing = {
            let conn = self.get_connection()?;
            let mut stmt = conn.prepare(
                "SELECT v.id, v.timestamp, v.local_date, v.local_time, v.mode, v.raw_text, v.processed_text,
                        v.language, v.active_app, v.audio_duration_ms, v.word_count, v.synthesized, v.synthesis_id
                 FROM voice_logs v
                 LEFT JOIN memory_fragments m ON m.voice_log_id = v.id
                 WHERE m.id IS NULL OR m.embedding_dim = 0
                 ORDER BY v.timestamp DESC, v.id DESC
                 LIMIT ?1",
            )?;
            let rows = stmt
                .query_map(params![limit.clamp(1, 200) as i64], Self::map_voice_log)?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            rows
        };

        let mut processed_count: i64 = 0;
        let mut embedded_count: i64 = 0;
        let mut failed_count: i64 = 0;

        for entry in &missing {
            match self.enrich_voice_log(entry).await {
                Ok(embedded) => {
                    processed_count += 1;
                    if embedded {
                        embedded_count += 1;
                    }
                }
                Err(err) => {
                    warn!("Backfill failed for voice log {}: {}", entry.id, err);
                    failed_count += 1;
                }
            }
        }

        Ok(BackfillResult {
            processed_count,
            embedded_count,
            failed_count,
        })
    }

    /// Search stored memory fragments using the hybrid ranking formula:
    /// Final Score = (VectorSimilarity * w1) + (TimeDecayScore * w2) + (NormalizedImportance * w3)
    pub async fn search_memories(&self, query: &str, limit: usize) -> Result<Vec<ScoredMemory>> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        if let Some((url, token, _)) = self.server_config() {
            match digital_self_server::search_memories(&url, &token, trimmed, limit).await {
                Ok(results) => return Ok(results),
                Err(err) => {
                    warn!(
                        "Home Server memory search failed, falling back to local DB: {}",
                        err
                    );
                }
            }
        }

        let settings = get_settings(&self.app_handle);
        let query_vec = run_digital_self_embedding(&settings, trimmed)
            .await
            .ok()
            .map(|(_, v)| v);

        let now_ts = Utc::now().timestamp();
        let rows = {
            let conn = self.get_connection()?;
            let mut stmt = conn.prepare(
                "SELECT id, voice_log_id, created_at, last_accessed, importance, category,
                        memory_tier, decay_rate, summary, facts_json, emotion, preferences_json,
                        keywords_json, embedding_model, embedding_dim, embedding_blob
                 FROM memory_fragments",
            )?;
            let collected = stmt
                .query_map([], |row| {
                    let frag = MemoryFragmentInfo {
                        id: row.get("id")?,
                        voice_log_id: row.get("voice_log_id")?,
                        created_at: row.get("created_at")?,
                        last_accessed: row.get("last_accessed")?,
                        importance: row.get("importance")?,
                        category: row.get("category")?,
                        memory_tier: MemoryTier::parse(&row.get::<_, String>("memory_tier")?),
                        decay_rate: row.get("decay_rate")?,
                        summary: row.get("summary")?,
                        facts: serde_json::from_str(&row.get::<_, String>("facts_json")?)
                            .unwrap_or_default(),
                        emotion: row.get("emotion")?,
                        preferences: serde_json::from_str(
                            &row.get::<_, String>("preferences_json")?,
                        )
                        .unwrap_or_default(),
                        keywords: serde_json::from_str(&row.get::<_, String>("keywords_json")?)
                            .unwrap_or_default(),
                        embedding_model: row.get("embedding_model")?,
                        has_embedding: row.get::<_, i64>("embedding_dim")? > 0,
                    };
                    let blob: Option<Vec<u8>> = row.get("embedding_blob")?;
                    Ok((frag, blob))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            collected
        };

        let w_vec = settings.digital_self_rank_w_vector;
        let w_rec = settings.digital_self_rank_w_recency;
        let w_imp = settings.digital_self_rank_w_importance;

        let mut scored: Vec<ScoredMemory> = rows
            .into_iter()
            .map(|(frag, blob)| {
                let frag_vec = blob.as_deref().map(decode_embedding);
                let (final_score, vector_score, recency_score, importance_score) =
                    compute_hybrid_score(
                        trimmed,
                        query_vec.as_deref(),
                        frag_vec.as_deref(),
                        &frag,
                        now_ts,
                        w_vec,
                        w_rec,
                        w_imp,
                    );
                ScoredMemory {
                    fragment: frag,
                    final_score,
                    vector_score,
                    recency_score,
                    importance_score,
                }
            })
            .collect();

        scored.sort_by(|a, b| {
            b.final_score
                .partial_cmp(&a.final_score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        scored.truncate(limit.clamp(1, 100));

        if !scored.is_empty() {
            if let Ok(conn) = self.get_connection() {
                for item in &scored {
                    let _ = conn.execute(
                        "UPDATE memory_fragments SET last_accessed = ?1 WHERE id = ?2",
                        params![now_ts, item.fragment.id],
                    );
                }
            }
        }

        Ok(scored)
    }

    fn query_memory_stats(conn: &Connection) -> Result<MemoryStatsSnapshot> {
        let stats = conn.query_row(
            "SELECT
                COUNT(*),
                COALESCE(SUM(CASE WHEN embedding_dim > 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN memory_tier = 'core' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN memory_tier = 'standard' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN memory_tier = 'volatile' THEN 1 ELSE 0 END), 0)
             FROM memory_fragments",
            [],
            |row| {
                Ok(MemoryStatsSnapshot {
                    total_fragments: row.get(0)?,
                    embedded_fragments: row.get(1)?,
                    core_count: row.get(2)?,
                    standard_count: row.get(3)?,
                    volatile_count: row.get(4)?,
                })
            },
        )?;
        Ok(stats)
    }

    fn fetch_core_memories_from_conn(
        conn: &Connection,
        limit: usize,
    ) -> Result<Vec<MemoryFragmentInfo>> {
        let mut stmt = conn.prepare(
            "SELECT id, voice_log_id, created_at, last_accessed, importance, category,
                    memory_tier, decay_rate, summary, facts_json, emotion, preferences_json,
                    keywords_json, embedding_model, embedding_dim
             FROM memory_fragments
             WHERE memory_tier = 'core'
             ORDER BY importance DESC, last_accessed DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit as i64], |row| {
                Ok(MemoryFragmentInfo {
                    id: row.get("id")?,
                    voice_log_id: row.get("voice_log_id")?,
                    created_at: row.get("created_at")?,
                    last_accessed: row.get("last_accessed")?,
                    importance: row.get("importance")?,
                    category: row.get("category")?,
                    memory_tier: MemoryTier::parse(&row.get::<_, String>("memory_tier")?),
                    decay_rate: row.get("decay_rate")?,
                    summary: row.get("summary")?,
                    facts: serde_json::from_str(&row.get::<_, String>("facts_json")?)
                        .unwrap_or_default(),
                    emotion: row.get("emotion")?,
                    preferences: serde_json::from_str(&row.get::<_, String>("preferences_json")?)
                        .unwrap_or_default(),
                    keywords: serde_json::from_str(&row.get::<_, String>("keywords_json")?)
                        .unwrap_or_default(),
                    embedding_model: row.get("embedding_model")?,
                    has_embedding: row.get::<_, i64>("embedding_dim")? > 0,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn fetch_pending_logs_with_history_ids(
        &self,
        limit: usize,
    ) -> Result<Vec<(VoiceLogEntry, Option<i64>)>> {
        let conn = self.get_connection()?;
        let mut stmt = conn.prepare(
            "SELECT v.id, v.timestamp, v.local_date, v.local_time, v.mode, v.raw_text, v.processed_text,
                    v.language, v.active_app, v.audio_duration_ms, v.word_count, v.synthesized, v.synthesis_id,
                    v.history_entry_id,
                    m.id AS mf_id, m.voice_log_id AS mf_voice_log_id, m.created_at AS mf_created_at,
                    m.last_accessed AS mf_last_accessed, m.importance AS mf_importance,
                    m.category AS mf_category, m.memory_tier AS mf_memory_tier, m.decay_rate AS mf_decay_rate,
                    m.summary AS mf_summary, m.facts_json AS mf_facts_json, m.emotion AS mf_emotion,
                    m.preferences_json AS mf_preferences_json, m.keywords_json AS mf_keywords_json,
                    m.embedding_model AS mf_embedding_model, m.embedding_dim AS mf_embedding_dim
             FROM voice_logs v
             LEFT JOIN memory_fragments m ON m.voice_log_id = v.id
             WHERE v.synthesized = 0
             ORDER BY v.timestamp ASC, v.id ASC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit as i64], |row| {
                let entry = Self::map_voice_log(row)?;
                let history_entry_id: Option<i64> = row.get("history_entry_id")?;
                Ok((entry, history_entry_id))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn search_relevant_logs(&self, question: &str, max_logs: usize) -> Result<Vec<VoiceLogEntry>> {
        let conn = self.get_connection()?;
        let mut selected: Vec<VoiceLogEntry> = Vec::new();
        let mut seen_ids: HashSet<i64> = HashSet::new();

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

struct SynthesisGuard<'a>(&'a AtomicBool);
impl Drop for SynthesisGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct ParsedSynthesis {
    digest_markdown: String,
    profile: StandardDigitalSelfProfile,
    updated_persona: String,
}

const DEFAULT_EMBEDDING_OUTPUT_DIM: u32 = 768;

#[derive(Clone, Debug, Deserialize)]
struct ShortTermExtractionRaw {
    summary: Option<String>,
    #[serde(default)]
    facts: Vec<String>,
    emotion: Option<String>,
    #[serde(default)]
    preferences: Vec<String>,
    #[serde(default)]
    keywords: Vec<String>,
    category: Option<String>,
    importance: Option<i64>,
    memory_tier: Option<String>,
}

#[derive(Clone, Debug)]
struct ShortTermExtraction {
    summary: String,
    facts: Vec<String>,
    emotion: Option<String>,
    preferences: Vec<String>,
    keywords: Vec<String>,
    category: String,
    importance: i64,
    memory_tier: MemoryTier,
}

fn effective_short_term_model(settings: &crate::settings::AppSettings) -> String {
    let custom = settings.digital_self_short_term_model.trim();
    if !custom.is_empty() {
        custom.to_string()
    } else {
        "gemini-3.5-flash-lite".to_string()
    }
}

fn effective_embedding_model(settings: &crate::settings::AppSettings) -> String {
    let custom = settings.digital_self_embedding_model.trim();
    if !custom.is_empty() {
        custom.to_string()
    } else {
        "gemini-embedding-2".to_string()
    }
}

fn effective_consolidation_model(settings: &crate::settings::AppSettings) -> String {
    let custom = settings.digital_self_consolidation_model.trim();
    if !custom.is_empty() {
        custom.to_string()
    } else {
        "gemini-4-carbon".to_string()
    }
}

/// Resolve the provider + API key to use for Digital Self calls.
/// Prefers Google Gemini when the target model is a `gemini-*` model and a Gemini API key is configured,
/// otherwise uses the active post-processing provider.
fn resolve_digital_self_provider_and_key(
    settings: &crate::settings::AppSettings,
    target_model: Option<&str>,
) -> Result<(crate::settings::PostProcessProvider, String)> {
    let wants_gemini = target_model
        .map(|m| m.trim().to_ascii_lowercase().contains("gemini"))
        .unwrap_or(false);

    if wants_gemini {
        if let Some(gemini_provider) = settings
            .post_process_providers
            .iter()
            .find(|p| p.id == "gemini")
        {
            let gemini_key = settings
                .post_process_api_keys
                .get("gemini")
                .cloned()
                .unwrap_or_default();
            if !gemini_key.trim().is_empty() {
                return Ok((gemini_provider.clone(), gemini_key));
            }
        }
    }

    let provider = settings
        .active_post_process_provider()
        .cloned()
        .ok_or_else(|| {
            anyhow!("No LLM provider selected. Configure Google Gemini or another provider first.")
        })?;
    let api_key = settings
        .post_process_api_keys
        .get(&provider.id)
        .cloned()
        .unwrap_or_default();

    if api_key.trim().is_empty()
        && provider.id != APPLE_INTELLIGENCE_PROVIDER_ID
        && provider.id != "custom"
    {
        if let Some(gemini_provider) = settings
            .post_process_providers
            .iter()
            .find(|p| p.id == "gemini")
        {
            let gemini_key = settings
                .post_process_api_keys
                .get("gemini")
                .cloned()
                .unwrap_or_default();
            if !gemini_key.trim().is_empty() {
                return Ok((gemini_provider.clone(), gemini_key));
            }
        }
        return Err(anyhow!(
            "API key required for provider '{}'. Configure it in AI Engine settings.",
            provider.label
        ));
    }

    Ok((provider, api_key))
}

async fn run_digital_self_llm(
    settings: &crate::settings::AppSettings,
    model_override: Option<&str>,
    system_prompt: &str,
    user_content: &str,
) -> Result<(String, String, String)> {
    let (provider, api_key) = resolve_digital_self_provider_and_key(settings, model_override)?;

    let fallback_model = settings
        .post_process_models
        .get(&provider.id)
        .cloned()
        .unwrap_or_default();

    let model = if provider.id == "gemini" {
        model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(fallback_model)
    } else if !fallback_model.trim().is_empty() {
        fallback_model
    } else {
        model_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_default()
    };

    if model.trim().is_empty() {
        return Err(anyhow!(
            "No model configured for provider '{}'. Pick a model in settings.",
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

async fn run_digital_self_embedding(
    settings: &crate::settings::AppSettings,
    text: &str,
) -> Result<(String, Vec<f32>)> {
    let model = effective_embedding_model(settings);
    let (provider, api_key) = resolve_digital_self_provider_and_key(settings, Some(&model))?;

    if provider.id == APPLE_INTELLIGENCE_PROVIDER_ID {
        return Err(anyhow!(
            "Local Apple Intelligence does not expose an embeddings endpoint; configure a Gemini API key."
        ));
    }

    let vec = llm_client::create_embedding(
        &provider,
        &api_key,
        &model,
        text,
        Some(DEFAULT_EMBEDDING_OUTPUT_DIM),
    )
    .await
    .map_err(|e| anyhow!(e))?;

    Ok((model, vec))
}

fn parse_short_term_extraction(raw: &str, fallback_text: &str) -> Option<ShortTermExtraction> {
    let json_str = extract_json_block(raw)?;
    let parsed: ShortTermExtractionRaw = serde_json::from_str(json_str).ok()?;
    let summary = parsed
        .summary
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_text.trim().to_string());
    let category = parsed
        .category
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "general".to_string());
    let importance = parsed.importance.unwrap_or(5).clamp(1, 10);
    let memory_tier = parsed
        .memory_tier
        .as_deref()
        .map(MemoryTier::parse)
        .unwrap_or_else(|| {
            if importance >= 8 {
                MemoryTier::Core
            } else if importance <= 3 {
                MemoryTier::Volatile
            } else {
                MemoryTier::Standard
            }
        });
    let emotion = parsed
        .emotion
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Some(ShortTermExtraction {
        summary,
        facts: clean_string_list(parsed.facts),
        emotion,
        preferences: clean_string_list(parsed.preferences),
        keywords: clean_string_list(parsed.keywords),
        category,
        importance,
        memory_tier,
    })
}

fn clean_string_list(items: Vec<String>) -> Vec<String> {
    items
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn encode_embedding(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vec.len() * 4);
    for &val in vec {
        bytes.extend_from_slice(&val.to_le_bytes());
    }
    bytes
}

fn decode_embedding(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

fn cosine_similarity(a: &[f32], b: &[f32]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0_f64;
    let mut norm_a = 0.0_f64;
    let mut norm_b = 0.0_f64;
    for (&x, &y) in a.iter().zip(b.iter()) {
        let xf = x as f64;
        let yf = y as f64;
        dot += xf * yf;
        norm_a += xf * xf;
        norm_b += yf * yf;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom <= f64::EPSILON {
        0.0
    } else {
        (dot / denom).clamp(0.0, 1.0)
    }
}

/// Exponential time-decay score in `(0.0, 1.0]`.
/// `standard` (decay_rate = 1.0) has a 30-day half-life; `volatile` decays ~2.5x faster;
/// `core` (decay_rate = 0.05) stays nearly permanent.
fn time_decay_score(now_ts: i64, last_accessed: i64, decay_rate: f64) -> f64 {
    let days_elapsed = ((now_ts - last_accessed).max(0) as f64) / 86_400.0;
    let lambda_base = std::f64::consts::LN_2 / 30.0;
    (-lambda_base * decay_rate.max(0.01) * days_elapsed)
        .exp()
        .clamp(0.0, 1.0)
}

fn lexical_overlap_score(query: &str, frag: &MemoryFragmentInfo) -> f64 {
    let tokens: Vec<String> = query
        .split(|c: char| !c.is_alphanumeric())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| s.chars().count() >= 2)
        .collect();
    if tokens.is_empty() {
        return 0.0;
    }
    let haystack = format!(
        "{} {} {} {}",
        frag.summary.to_lowercase(),
        frag.facts.join(" ").to_lowercase(),
        frag.keywords.join(" ").to_lowercase(),
        frag.category.to_lowercase()
    );
    let hits = tokens
        .iter()
        .filter(|t| haystack.contains(t.as_str()))
        .count();
    ((hits as f64 / tokens.len() as f64) * 0.5).clamp(0.0, 0.5)
}

#[allow(clippy::too_many_arguments)]
fn compute_hybrid_score(
    query: &str,
    query_vec: Option<&[f32]>,
    frag_vec: Option<&[f32]>,
    frag: &MemoryFragmentInfo,
    now_ts: i64,
    w_vector: f64,
    w_recency: f64,
    w_importance: f64,
) -> (f64, f64, f64, f64) {
    let vector_score = match (query_vec, frag_vec) {
        (Some(qv), Some(fv)) if qv.len() == fv.len() && !qv.is_empty() => cosine_similarity(qv, fv),
        _ => lexical_overlap_score(query, frag),
    };
    let recency_score = time_decay_score(now_ts, frag.last_accessed, frag.decay_rate);
    let importance_score = (frag.importance.clamp(1, 10) as f64) / 10.0;
    let final_score =
        (vector_score * w_vector) + (recency_score * w_recency) + (importance_score * w_importance);
    (final_score, vector_score, recency_score, importance_score)
}

fn parse_synthesis_response(
    raw: &str,
    fallback_persona: &str,
    fallback_profile: &StandardDigitalSelfProfile,
) -> ParsedSynthesis {
    let cleaned = raw.trim();
    let lower = cleaned.to_lowercase();

    let sec2_idx = lower
        .find("## 2.")
        .or_else(|| lower.find("## standard digital self json"));
    let sec3_idx = lower
        .find("## 3.")
        .or_else(|| lower.find("## updated digital self"))
        .or_else(|| lower.find("# updated digital self"));

    let digest_markdown = match sec2_idx.or(sec3_idx) {
        Some(idx) => {
            let slice = cleaned[..idx].trim();
            if slice.is_empty() {
                cleaned.to_string()
            } else {
                slice.to_string()
            }
        }
        None => cleaned.to_string(),
    };

    let json_region = match (sec2_idx, sec3_idx) {
        (Some(s2), Some(s3)) if s3 > s2 => &cleaned[s2..s3],
        (Some(s2), None) => &cleaned[s2..],
        _ => cleaned,
    };

    let profile = extract_json_block(json_region)
        .and_then(|json_str| serde_json::from_str::<StandardDigitalSelfProfile>(json_str).ok())
        .unwrap_or_else(|| fallback_profile.clone());

    let updated_persona = if let Some(s3) = sec3_idx {
        let after = &cleaned[s3..];
        if let Some(newline_pos) = after.find('\n') {
            let body = after[newline_pos + 1..].trim();
            if body.is_empty() {
                fallback_persona.to_string()
            } else {
                format!("# Digital Self\n\n{}", body)
            }
        } else {
            fallback_persona.to_string()
        }
    } else {
        fallback_persona.to_string()
    };

    ParsedSynthesis {
        digest_markdown,
        profile,
        updated_persona,
    }
}

fn extract_json_block(text: &str) -> Option<&str> {
    if let Some(fence_start) = text.find("```json") {
        let after_fence = &text[fence_start + 7..];
        if let Some(fence_end) = after_fence.find("```") {
            return Some(after_fence[..fence_end].trim());
        }
    }
    if let Some(fence_start) = text.find("```") {
        let after_fence = &text[fence_start + 3..];
        if let Some(fence_end) = after_fence.find("```") {
            let candidate = after_fence[..fence_end].trim();
            if candidate.starts_with('{') {
                return Some(candidate);
            }
        }
    }
    let obj_start = text.find('{')?;
    let obj_end = text.rfind('}')?;
    if obj_end > obj_start {
        Some(text[obj_start..=obj_end].trim())
    } else {
        None
    }
}

fn ensure_persona_frontmatter(
    persona_body: &str,
    local_date: &str,
    total_logs: i64,
    synthesized_logs: i64,
) -> String {
    let stripped = strip_existing_frontmatter(persona_body.trim());
    format!(
        "---\nschema: digital-self/v1\nupdated_at: {}\ntotal_logs: {}\nsynthesized_logs: {}\n---\n\n{}\n",
        local_date, total_logs, synthesized_logs, stripped
    )
}

fn strip_existing_frontmatter(content: &str) -> &str {
    if let Some(after_open) = content.strip_prefix("---\n") {
        if let Some(close_idx) = after_open.find("\n---\n") {
            return after_open[close_idx + 5..].trim_start();
        }
    }
    content
}

fn write_topic_markdown_files(
    export_dir: &Path,
    profile: &StandardDigitalSelfProfile,
    local_date: &str,
) -> Result<()> {
    let topics_dir = export_dir.join("topics");
    fs::create_dir_all(&topics_dir)?;

    let interests_md = format!(
        "---\nschema: digital-self/v1\ntopic: interests\nupdated_at: {}\n---\n\n# Interests & Tastes\n\n## Interests & Curiosities\n{}\n\n## Tastes & Preferences\n{}\n",
        local_date,
        format_bullets(&profile.interests),
        format_bullets(&profile.tastes_and_preferences)
    );
    fs::write(topics_dir.join("interests.md"), interests_md)?;

    let projects_md = format!(
        "---\nschema: digital-self/v1\ntopic: projects\nupdated_at: {}\n---\n\n# Active Projects & Goals\n\n## Active Projects\n{}\n\n## Goals & Open Questions\n{}\n",
        local_date,
        format_bullets(&profile.active_projects),
        format_bullets(&profile.goals_and_questions)
    );
    fs::write(topics_dir.join("projects.md"), projects_md)?;

    let values_md = format!(
        "---\nschema: digital-self/v1\ntopic: values-and-style\nupdated_at: {}\n---\n\n# Core Values & AI Collaboration Style\n\n## Core Values & Principles\n{}\n\n## Communication Style\n{}\n\n## AI Collaboration Guidelines\n{}\n\n## Promoted Core Memories\n{}\n",
        local_date,
        format_bullets(&profile.values),
        format_bullets(&profile.communication_style),
        format_bullets(&profile.ai_collaboration_guidelines),
        format_bullets(&profile.core_memories)
    );
    fs::write(topics_dir.join("values-and-style.md"), values_md)?;

    Ok(())
}

fn format_bullets(items: &[String]) -> String {
    if items.is_empty() {
        "- (None captured yet)".to_string()
    } else {
        items
            .iter()
            .map(|item| format!("- {}", item.trim()))
            .collect::<Vec<_>>()
            .join("\n")
    }
}

fn build_portable_system_prompt(
    profile: &StandardDigitalSelfProfile,
    persona_markdown: &str,
    core_fragments: &[MemoryFragmentInfo],
) -> String {
    let has_structured = !profile.identity_summary.trim().is_empty()
        || !profile.interests.is_empty()
        || !profile.values.is_empty()
        || !profile.active_projects.is_empty()
        || !profile.core_memories.is_empty()
        || !core_fragments.is_empty();

    let mut combined_core: Vec<String> = profile.core_memories.clone();
    for frag in core_fragments {
        if !frag.summary.trim().is_empty() && !combined_core.contains(&frag.summary) {
            combined_core.push(frag.summary.clone());
        }
    }

    if has_structured {
        format!(
            "[USER DIGITAL SELF CONTEXT - schema: digital-self/v1]\n\
             Use this personal context to tailor your reasoning, tone, examples, and recommendations to the user.\n\n\
             Identity Summary:\n{}\n\n\
             Fixed Core Memories (System Prompt Tier):\n{}\n\n\
             Core Values & Principles:\n{}\n\n\
             Interests & Curiosities:\n{}\n\n\
             Tastes & Preferences:\n{}\n\n\
             Active Projects:\n{}\n\n\
             Communication Style:\n{}\n\n\
             Goals & Open Questions:\n{}\n\n\
             How to Collaborate With This User:\n{}",
            if profile.identity_summary.trim().is_empty() {
                "(See details below)"
            } else {
                profile.identity_summary.trim()
            },
            format_bullets(&combined_core),
            format_bullets(&profile.values),
            format_bullets(&profile.interests),
            format_bullets(&profile.tastes_and_preferences),
            format_bullets(&profile.active_projects),
            format_bullets(&profile.communication_style),
            format_bullets(&profile.goals_and_questions),
            format_bullets(&profile.ai_collaboration_guidelines),
        )
    } else {
        format!(
            "[USER DIGITAL SELF CONTEXT - schema: digital-self/v1]\n\
             Use this personal profile to tailor your answers to the user.\n\n{}",
            strip_existing_frontmatter(persona_markdown.trim())
        )
    }
}

fn copy_dir_missing(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_missing(&src_path, &dst_path)?;
        } else if !dst_path.exists() {
            fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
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
    fn parses_three_section_standard_synthesis_output() {
        let raw = "## 1. Digest\n- Talked about Gemini API and Obsidian sync.\n\n\
            ## 2. Standard Digital Self JSON\n```json\n{\n\
            \"identity_summary\": \"Builder exploring voice-driven personal AI.\",\n\
            \"values\": [\"Data portability\"],\n\
            \"interests\": [\"Local AI\", \"PKM\"],\n\
            \"tastes_and_preferences\": [\"Markdown files\"],\n\
            \"active_projects\": [\"Voice Input History\"],\n\
            \"communication_style\": [\"Concise Korean\"],\n\
            \"goals_and_questions\": [\"How to share persona across AIs\"],\n\
            \"ai_collaboration_guidelines\": [\"Be direct and practical\"]\n\
            }\n```\n\n\
            ## 3. Updated Digital Self\n## Identity & Core Context\n- Builder focused on portable AI memory.";
        let parsed =
            parse_synthesis_response(raw, "fallback", &StandardDigitalSelfProfile::default());
        assert!(parsed.digest_markdown.contains("Gemini API"));
        assert_eq!(parsed.profile.interests, vec!["Local AI", "PKM"]);
        assert!(parsed.updated_persona.starts_with("# Digital Self"));
        assert!(parsed.updated_persona.contains("portable AI memory"));
    }

    #[test]
    fn parse_falls_back_when_sections_missing() {
        let fallback_profile = StandardDigitalSelfProfile {
            interests: vec!["Rust".to_string()],
            ..Default::default()
        };
        let raw = "Just a plain summary.";
        let parsed = parse_synthesis_response(raw, "existing persona", &fallback_profile);
        assert_eq!(parsed.digest_markdown, "Just a plain summary.");
        assert_eq!(parsed.updated_persona, "existing persona");
        assert_eq!(parsed.profile.interests, vec!["Rust"]);
    }

    #[test]
    fn portable_db_and_topic_markdown_files_roundtrip() {
        let temp = tempfile::tempdir().unwrap();
        let export_dir = temp.path().join("vault");
        let db_path = DigitalSelfManager::db_path_for_export_dir(&export_dir);
        fs::create_dir_all(db_path.parent().unwrap()).unwrap();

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
            ) VALUES (1700000000, '2026-12-13', '18:00:00', 'thought_capture', '제미나이 API 연동 테스트', NULL, 'ko', 'Notes', 1200, 3, 0)",
            [],
        )
        .unwrap();

        let profile = StandardDigitalSelfProfile {
            identity_summary: "AI builder".to_string(),
            interests: vec!["Voice AI".to_string()],
            ..Default::default()
        };
        write_topic_markdown_files(&export_dir, &profile, "2026-12-13").unwrap();
        assert!(export_dir.join("topics/interests.md").exists());
        assert!(export_dir.join("topics/projects.md").exists());
        assert!(export_dir.join("topics/values-and-style.md").exists());

        let prompt = build_portable_system_prompt(&profile, "", &[]);
        assert!(prompt.contains("Voice AI"));
        assert!(prompt.contains("digital-self/v1"));
    }

    #[test]
    fn parses_short_term_extraction_json_and_assigns_tiers() {
        let raw = "```json\n{\n\
            \"summary\": \"User values local-first voice memory portability.\",\n\
            \"facts\": [\"Prefers Gemini API\", \"Builds Digital Self\"],\n\
            \"emotion\": \"focused\",\n\
            \"preferences\": [\"Markdown archives\"],\n\
            \"keywords\": [\"Gemini\", \"Digital Self\"],\n\
            \"category\": \"values\",\n\
            \"importance\": 9,\n\
            \"memory_tier\": \"core\"\n\
        }\n```";
        let extracted = parse_short_term_extraction(raw, "fallback").expect("valid JSON");
        assert_eq!(extracted.memory_tier, MemoryTier::Core);
        assert_eq!(extracted.importance, 9);
        assert_eq!(extracted.category, "values");
        assert_eq!(extracted.facts.len(), 2);
        assert!((extracted.memory_tier.default_decay_rate() - 0.05).abs() < 1e-6);
    }

    #[test]
    fn hybrid_ranking_applies_time_decay_and_weights() {
        let now = 1_800_000_000;
        let query_vec = vec![1.0_f32, 0.0, 0.0];
        let emb_bytes = encode_embedding(&query_vec);
        assert_eq!(decode_embedding(&emb_bytes), query_vec);

        let core_old = MemoryFragmentInfo {
            id: 1,
            voice_log_id: Some(1),
            created_at: now - 60 * 86_400,
            last_accessed: now - 60 * 86_400,
            importance: 9,
            category: "values".to_string(),
            memory_tier: MemoryTier::Core,
            decay_rate: MemoryTier::Core.default_decay_rate(),
            summary: "Core value memory".to_string(),
            facts: vec![],
            emotion: None,
            preferences: vec![],
            keywords: vec![],
            embedding_model: Some("gemini-embedding-2".to_string()),
            has_embedding: true,
        };
        let volatile_old = MemoryFragmentInfo {
            id: 2,
            memory_tier: MemoryTier::Volatile,
            decay_rate: MemoryTier::Volatile.default_decay_rate(),
            importance: 2,
            summary: "Lunch yesterday".to_string(),
            ..core_old.clone()
        };

        let (core_score, core_vec, core_decay, core_imp) = compute_hybrid_score(
            "values",
            Some(&query_vec),
            Some(&query_vec),
            &core_old,
            now,
            0.5,
            0.3,
            0.2,
        );
        let (vol_score, _, vol_decay, vol_imp) = compute_hybrid_score(
            "values",
            Some(&query_vec),
            Some(&query_vec),
            &volatile_old,
            now,
            0.5,
            0.3,
            0.2,
        );
        assert!((core_vec - 1.0).abs() < 1e-6);
        assert!(core_decay > vol_decay * 5.0);
        assert!(core_imp > vol_imp);
        assert!(core_score > vol_score);
    }
}
