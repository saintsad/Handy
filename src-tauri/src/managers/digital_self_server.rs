use anyhow::{anyhow, Result};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use specta::Type;
use std::time::Duration;
use tauri::Emitter;

use crate::managers::dictionary::{
    AnalyzeCorrectionsSummary, CandidateCategory, CandidateConfidence, CandidateStatus,
    CorrectionEntry, DictionaryImportResult, MatchMode, NewCorrectionEntry, NewReviewCandidate,
    ResolveReviewCandidateResult, ReviewCandidate, ReviewCandidateAction, UpdateCorrectionEntry,
};
use crate::managers::digital_self::{
    DigitalSelfOverview, MemoryStatsSnapshot, ScoredMemory, StandardDigitalSelfProfile,
    SynthesisEntry, SynthesisRunResult, VoiceLogsPage,
};

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct ServerHealthStatus {
    pub ok: bool,
    pub service: String,
    pub llm_provider: String,
    pub llm_configured: bool,
    pub total_logs: i64,
    pub pending_logs: i64,
    pub total_memories: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct ServerSyncResult {
    pub uploaded: i64,
    pub duplicates: i64,
    pub remaining_unsynced: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RemoteVoiceLogItem {
    pub event_uuid: String,
    pub device_id: String,
    pub device_name: Option<String>,
    pub platform: String,
    pub timestamp: i64,
    pub mode: String,
    pub raw_text: String,
    pub processed_text: Option<String>,
    pub language: Option<String>,
    pub active_app: Option<String>,
    pub audio_duration_ms: i64,
}

#[derive(Debug, Deserialize)]
pub struct BatchIngestResponse {
    pub inserted: i64,
    pub duplicates: i64,
}

#[derive(Debug, Deserialize)]
struct HealthStatsRaw {
    total_logs: i64,
    pending_logs: i64,
    total_memories: i64,
}

#[derive(Debug, Deserialize)]
struct HealthRaw {
    ok: bool,
    service: String,
    llm_provider: String,
    llm_configured: bool,
    stats: HealthStatsRaw,
}

#[derive(Debug, Deserialize)]
struct RemoteOverviewRaw {
    total_logs: i64,
    pending_logs: i64,
    total_words: i64,
    synthesis_count: i64,
    last_synthesis_at: Option<i64>,
    export_dir: String,
    persona_markdown: String,
    universal_ai_context: String,
    #[serde(default)]
    recent_syntheses: Vec<SynthesisEntry>,
    #[serde(default)]
    memory_stats: MemoryStatsSnapshot,
    #[serde(default)]
    core_memories: Vec<crate::managers::digital_self::MemoryFragmentInfo>,
}

#[derive(Debug, Deserialize)]
struct RemoteSynthesizeRaw {
    synthesized_logs: i64,
    remaining_pending: i64,
    synthesis: Option<SynthesisEntry>,
    persona_markdown: String,
}

#[derive(Debug, Deserialize)]
struct RemoteAskRaw {
    answer: String,
}

fn build_client(timeout_secs: u64) -> Result<Client> {
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| anyhow!("Failed to build HTTP client: {}", e))
}

fn apply_auth(req: RequestBuilder, token: &str) -> RequestBuilder {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        req
    } else {
        req.bearer_auth(trimmed)
    }
}

fn normalize_base_url(url: &str) -> Result<String> {
    let trimmed = url.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Err(anyhow!("Digital Self Home Server URL is empty."));
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(anyhow!(
            "Digital Self Home Server URL must start with http:// or https://"
        ));
    }
    Ok(trimmed)
}

async fn decode_json<T: DeserializeOwned>(res: Response) -> Result<T> {
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        if status == StatusCode::UNAUTHORIZED {
            return Err(anyhow!(
                "Digital Self server rejected authentication (401). Check your API token."
            ));
        }
        return Err(anyhow!(
            "Digital Self server returned {}: {}",
            status.as_u16(),
            body.trim()
        ));
    }
    res.json::<T>()
        .await
        .map_err(|e| anyhow!("Invalid JSON from Digital Self server: {}", e))
}

pub async fn health_check(url: &str, token: &str) -> Result<ServerHealthStatus> {
    let base = normalize_base_url(url)?;
    let client = build_client(8)?;
    let res = apply_auth(client.get(format!("{}/health", base)), token)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to reach Digital Self server ({}): {}", base, e))?;
    let raw: HealthRaw = decode_json(res).await?;

    // Verify /api/v1/snapshot auth as well when a token or protected API is used
    let snap_res = apply_auth(client.get(format!("{}/api/v1/snapshot", base)), token)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to verify Digital Self server API auth: {}", e))?;
    if snap_res.status() == StatusCode::UNAUTHORIZED {
        return Err(anyhow!(
            "Connected to server, but API token is invalid or missing (401)."
        ));
    }

    Ok(ServerHealthStatus {
        ok: raw.ok,
        service: raw.service,
        llm_provider: raw.llm_provider,
        llm_configured: raw.llm_configured,
        total_logs: raw.stats.total_logs,
        pending_logs: raw.stats.pending_logs,
        total_memories: raw.stats.total_memories,
    })
}

pub async fn upload_logs_batch(
    url: &str,
    token: &str,
    logs: Vec<RemoteVoiceLogItem>,
) -> Result<BatchIngestResponse> {
    if logs.is_empty() {
        return Ok(BatchIngestResponse {
            inserted: 0,
            duplicates: 0,
        });
    }
    let base = normalize_base_url(url)?;
    let client = build_client(20)?;
    let res = apply_auth(client.post(format!("{}/api/v1/logs/batch", base)), token)
        .json(&serde_json::json!({ "logs": logs }))
        .send()
        .await
        .map_err(|e| anyhow!("Failed to upload logs to Digital Self server: {}", e))?;
    decode_json(res).await
}

pub async fn fetch_overview(url: &str, token: &str) -> Result<DigitalSelfOverview> {
    let base = normalize_base_url(url)?;
    let client = build_client(12)?;
    let res = apply_auth(client.get(format!("{}/api/v1/overview", base)), token)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to fetch Digital Self overview from server: {}", e))?;
    let raw: RemoteOverviewRaw = decode_json(res).await?;
    Ok(DigitalSelfOverview {
        total_logs: raw.total_logs,
        pending_logs: raw.pending_logs,
        total_words: raw.total_words,
        synthesis_count: raw.synthesis_count,
        last_synthesis_at: raw.last_synthesis_at,
        export_dir: format!("Server: {} ({})", base, raw.export_dir),
        persona_markdown: raw.persona_markdown,
        standard_profile: StandardDigitalSelfProfile::default(),
        universal_ai_context: raw.universal_ai_context,
        recent_syntheses: raw.recent_syntheses,
        memory_stats: raw.memory_stats,
        core_memories: raw.core_memories,
    })
}

pub async fn fetch_voice_logs(
    url: &str,
    token: &str,
    query: Option<String>,
    mode: Option<String>,
    only_pending: bool,
    limit: usize,
    offset: usize,
) -> Result<VoiceLogsPage> {
    let base = normalize_base_url(url)?;
    let client = build_client(12)?;
    let mut req = apply_auth(client.get(format!("{}/api/v1/logs", base)), token).query(&[
        ("limit", limit.to_string()),
        ("offset", offset.to_string()),
        ("only_pending", only_pending.to_string()),
    ]);
    if let Some(q) = query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        req = req.query(&[("q", q)]);
    }
    if let Some(m) = mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
    {
        req = req.query(&[("mode", m)]);
    }
    let res = req
        .send()
        .await
        .map_err(|e| anyhow!("Failed to fetch voice logs from server: {}", e))?;
    decode_json(res).await
}

pub async fn delete_voice_log(url: &str, token: &str, id: i64) -> Result<()> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(client.delete(format!("{}/api/v1/logs/{}", base, id)), token)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to delete voice log on server: {}", e))?;
    let _: serde_json::Value = decode_json(res).await?;
    Ok(())
}

pub async fn save_persona(url: &str, token: &str, persona_markdown: &str) -> Result<()> {
    let base = normalize_base_url(url)?;
    let client = build_client(12)?;
    let res = apply_auth(client.put(format!("{}/api/v1/profile", base)), token)
        .json(&serde_json::json!({ "persona_markdown": persona_markdown }))
        .send()
        .await
        .map_err(|e| anyhow!("Failed to save persona to server: {}", e))?;
    let _: serde_json::Value = decode_json(res).await?;
    Ok(())
}

pub async fn synthesize(url: &str, token: &str) -> Result<SynthesisRunResult> {
    let base = normalize_base_url(url)?;
    let client = build_client(90)?;
    let res = apply_auth(client.post(format!("{}/api/v1/synthesize", base)), token)
        .json(&serde_json::json!({}))
        .send()
        .await
        .map_err(|e| anyhow!("Failed to synthesize on Digital Self server: {}", e))?;
    let raw: RemoteSynthesizeRaw = decode_json(res).await?;
    let synthesis = raw.synthesis.ok_or_else(|| {
        if raw.synthesized_logs == 0 {
            anyhow!("No pending voice logs to synthesize on server.")
        } else {
            anyhow!("Server did not return a synthesis summary.")
        }
    })?;
    Ok(SynthesisRunResult {
        synthesis,
        persona_markdown: raw.persona_markdown.clone(),
        standard_profile: StandardDigitalSelfProfile::default(),
        universal_ai_context: raw.persona_markdown,
        remaining_pending: raw.remaining_pending,
    })
}

pub async fn ask(url: &str, token: &str, question: &str) -> Result<String> {
    let base = normalize_base_url(url)?;
    let client = build_client(45)?;
    let res = apply_auth(client.post(format!("{}/api/v1/ask", base)), token)
        .json(&serde_json::json!({ "question": question, "mode": "care" }))
        .send()
        .await
        .map_err(|e| anyhow!("Failed to query Digital Self server: {}", e))?;
    let raw: RemoteAskRaw = decode_json(res).await?;
    Ok(raw.answer)
}

pub async fn search_memories(
    url: &str,
    token: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<ScoredMemory>> {
    let base = normalize_base_url(url)?;
    let client = build_client(5)?;
    let res = apply_auth(
        client.get(format!("{}/api/v1/memories/search", base)),
        token,
    )
    .query(&[("q", query), ("limit", &limit.to_string())])
    .send()
    .await
    .map_err(|e| anyhow!("Failed to search memories on server: {}", e))?;
    decode_json(res).await
}

#[derive(Debug, Deserialize)]
struct ServerDictionaryListRaw {
    entries: Vec<CorrectionEntry>,
}

#[derive(Debug, Deserialize)]
struct ServerDictionaryEntryRaw {
    entry: CorrectionEntry,
}

#[derive(Debug, Deserialize)]
struct ServerReviewCandidateRaw {
    id: i64,
    wrong: String,
    correct: String,
    suggested_mode: MatchMode,
    confidence: CandidateConfidence,
    category: CandidateCategory,
    reason: Option<String>,
    sample_before: Option<String>,
    sample_after: Option<String>,
    occurrence_count: u64,
    status: CandidateStatus,
    created_at: i64,
    updated_at: i64,
}

impl From<ServerReviewCandidateRaw> for ReviewCandidate {
    fn from(raw: ServerReviewCandidateRaw) -> Self {
        Self {
            id: raw.id.to_string(),
            wrong: raw.wrong,
            correct: raw.correct,
            suggested_mode: raw.suggested_mode,
            confidence: raw.confidence,
            category: raw.category,
            reason: raw.reason,
            sample_before: raw.sample_before,
            sample_after: raw.sample_after,
            occurrence_count: raw.occurrence_count,
            status: raw.status,
            created_at: raw.created_at,
            updated_at: raw.updated_at,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ServerReviewCandidatesListRaw {
    candidates: Vec<ServerReviewCandidateRaw>,
}

#[derive(Debug, Deserialize)]
struct ServerEnqueueCandidatesRaw {
    queued: usize,
    skipped: usize,
}

#[derive(Debug, Deserialize)]
struct ServerResolveCandidateRaw {
    candidate: ServerReviewCandidateRaw,
    entry: Option<CorrectionEntry>,
}

#[derive(Debug, Deserialize)]
struct ServerAnalyzeRaw {
    analyzed_logs: usize,
    queued_candidates: usize,
    skipped_existing: usize,
    provider: String,
    model: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct ServerAnalyzeTextItem {
    pub id: i64,
    pub raw_text: String,
    pub processed_text: Option<String>,
    pub edited_text: Option<String>,
}

pub async fn fetch_dictionary(url: &str, token: &str) -> Result<Vec<CorrectionEntry>> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(client.get(format!("{}/api/v1/dictionary", base)), token)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to fetch dictionary from server: {}", e))?;
    let raw: ServerDictionaryListRaw = decode_json(res).await?;
    Ok(raw.entries)
}

pub async fn upsert_dictionary_entry(
    url: &str,
    token: &str,
    entry: &NewCorrectionEntry,
) -> Result<CorrectionEntry> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(client.post(format!("{}/api/v1/dictionary", base)), token)
        .json(entry)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to save dictionary entry to server: {}", e))?;
    let raw: ServerDictionaryEntryRaw = decode_json(res).await?;
    Ok(raw.entry)
}

fn encode_path_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub async fn update_dictionary_entry(
    url: &str,
    token: &str,
    entry: &UpdateCorrectionEntry,
) -> Result<CorrectionEntry> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let encoded_id = encode_path_segment(&entry.id);
    let res = apply_auth(
        client.put(format!("{}/api/v1/dictionary/{}", base, encoded_id)),
        token,
    )
    .json(entry)
    .send()
    .await
    .map_err(|e| anyhow!("Failed to update dictionary entry on server: {}", e))?;
    let raw: ServerDictionaryEntryRaw = decode_json(res).await?;
    Ok(raw.entry)
}

pub async fn delete_dictionary_entry(url: &str, token: &str, id: &str) -> Result<()> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let encoded_id = encode_path_segment(id);
    let res = apply_auth(
        client.delete(format!("{}/api/v1/dictionary/{}", base, encoded_id)),
        token,
    )
    .send()
    .await
    .map_err(|e| anyhow!("Failed to delete dictionary entry on server: {}", e))?;
    let _: serde_json::Value = decode_json(res).await?;
    Ok(())
}

pub async fn import_dictionary_entries(
    url: &str,
    token: &str,
    entries: &[CorrectionEntry],
) -> Result<DictionaryImportResult> {
    let base = normalize_base_url(url)?;
    let client = build_client(20)?;
    let res = apply_auth(
        client.post(format!("{}/api/v1/dictionary/import", base)),
        token,
    )
    .json(&serde_json::json!({ "entries": entries }))
    .send()
    .await
    .map_err(|e| anyhow!("Failed to import dictionary entries to server: {}", e))?;
    decode_json(res).await
}

pub async fn fetch_review_candidates(
    url: &str,
    token: &str,
    status: Option<&str>,
) -> Result<Vec<ReviewCandidate>> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(
        client.get(format!("{}/api/v1/correction-candidates", base)),
        token,
    )
    .query(&[("status", status.unwrap_or("pending")), ("limit", "100")])
    .send()
    .await
    .map_err(|e| anyhow!("Failed to fetch review candidates from server: {}", e))?;
    let raw: ServerReviewCandidatesListRaw = decode_json(res).await?;
    Ok(raw.candidates.into_iter().map(Into::into).collect())
}

pub async fn enqueue_review_candidates(
    url: &str,
    token: &str,
    candidates: &[NewReviewCandidate],
) -> Result<(usize, usize)> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(
        client.post(format!("{}/api/v1/correction-candidates", base)),
        token,
    )
    .json(&serde_json::json!({ "candidates": candidates }))
    .send()
    .await
    .map_err(|e| anyhow!("Failed to enqueue review candidates on server: {}", e))?;
    let raw: ServerEnqueueCandidatesRaw = decode_json(res).await?;
    Ok((raw.queued, raw.skipped))
}

pub async fn analyze_corrections(
    url: &str,
    token: &str,
    texts: Vec<ServerAnalyzeTextItem>,
    log_ids: Option<Vec<i64>>,
    limit: Option<usize>,
) -> Result<AnalyzeCorrectionsSummary> {
    let base = normalize_base_url(url)?;
    let client = build_client(60)?;
    let mut body = serde_json::Map::new();
    if !texts.is_empty() {
        body.insert("texts".to_string(), serde_json::to_value(texts)?);
    }
    if let Some(ids) = log_ids {
        body.insert("log_ids".to_string(), serde_json::to_value(ids)?);
    }
    if let Some(lim) = limit {
        body.insert("limit".to_string(), serde_json::to_value(lim)?);
    }
    let res = apply_auth(
        client.post(format!("{}/api/v1/correction-candidates/analyze", base)),
        token,
    )
    .json(&serde_json::Value::Object(body))
    .send()
    .await
    .map_err(|e| anyhow!("Failed to run spellcheck analysis on server: {}", e))?;
    let raw: ServerAnalyzeRaw = decode_json(res).await?;
    Ok(AnalyzeCorrectionsSummary {
        analyzed_logs: raw.analyzed_logs,
        queued_candidates: raw.queued_candidates,
        skipped_existing: raw.skipped_existing,
        provider: raw.provider,
        model: raw.model,
        via_server: true,
    })
}

pub async fn resolve_review_candidate(
    url: &str,
    token: &str,
    id: &str,
    action: ReviewCandidateAction,
    wrong: Option<String>,
    correct: Option<String>,
    match_mode: Option<MatchMode>,
    notes: Option<String>,
) -> Result<ResolveReviewCandidateResult> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let encoded_id = encode_path_segment(id);
    let res = apply_auth(
        client.post(format!(
            "{}/api/v1/correction-candidates/{}/resolve",
            base, encoded_id
        )),
        token,
    )
    .json(&serde_json::json!({
        "action": action,
        "wrong": wrong,
        "correct": correct,
        "match_mode": match_mode,
        "notes": notes,
    }))
    .send()
    .await
    .map_err(|e| anyhow!("Failed to resolve review candidate on server: {}", e))?;
    let raw: ServerResolveCandidateRaw = decode_json(res).await?;
    Ok(ResolveReviewCandidateResult {
        candidate: raw.candidate.into(),
        entry: raw.entry,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerVoiceTriggerRule {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub voice_triggers: Vec<String>,
    #[serde(default = "default_server_use_llm")]
    pub use_llm: bool,
    #[serde(default)]
    pub output_target: crate::settings::PostProcessOutputTarget,
    #[serde(default)]
    pub output_file_path: String,
    #[serde(default = "crate::settings::default_append_line_template")]
    pub append_line_template: String,
    #[serde(default)]
    pub app_url_template: String,
}

fn default_server_use_llm() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerVoiceTriggerConfig {
    #[serde(default = "default_vt_version")]
    pub version: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub configured: bool,
    #[serde(default = "default_server_use_llm")]
    pub enabled: bool,
    #[serde(default)]
    pub wake_words: Vec<String>,
    #[serde(default)]
    pub rules: Vec<ServerVoiceTriggerRule>,
}

fn default_vt_version() -> i64 {
    1
}

#[derive(Clone, Debug, Serialize)]
pub struct RemoteInboxCapture {
    pub event_uuid: String,
    pub device_id: String,
    pub device_name: Option<String>,
    pub platform: String,
    pub timestamp: i64,
    pub text: String,
    pub raw_text: Option<String>,
    pub language: Option<String>,
    pub active_app: Option<String>,
    pub audio_duration_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    pub line_template: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ServerInboxCaptureResult {
    pub ok: bool,
    pub duplicate: bool,
    pub appended: bool,
    pub file_name: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
    pub entry_line: Option<String>,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RemoteAppActionRequest {
    pub event_uuid: String,
    pub device_id: String,
    pub device_name: Option<String>,
    pub platform: String,
    pub timestamp: i64,
    pub text: String,
    pub raw_text: Option<String>,
    pub language: Option<String>,
    pub active_app: Option<String>,
    pub audio_duration_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_template: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ServerAppActionResult {
    pub ok: bool,
    pub duplicate: bool,
    pub executed_by: String,
    #[serde(default)]
    pub rendered_url: String,
    #[serde(default)]
    pub status_code: Option<i64>,
    #[serde(default)]
    pub reason: Option<String>,
}

pub async fn fetch_voice_trigger_config(
    url: &str,
    token: &str,
) -> Result<ServerVoiceTriggerConfig> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(client.get(format!("{}/api/v1/voice-triggers", base)), token)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to fetch voice triggers from server: {}", e))?;
    decode_json(res).await
}

pub async fn update_voice_trigger_config(
    url: &str,
    token: &str,
    enabled: bool,
    wake_words: &[String],
    rules: &[ServerVoiceTriggerRule],
) -> Result<ServerVoiceTriggerConfig> {
    let base = normalize_base_url(url)?;
    let client = build_client(10)?;
    let res = apply_auth(client.put(format!("{}/api/v1/voice-triggers", base)), token)
        .json(&serde_json::json!({
            "enabled": enabled,
            "wake_words": wake_words,
            "rules": rules,
        }))
        .send()
        .await
        .map_err(|e| anyhow!("Failed to update voice triggers on server: {}", e))?;
    decode_json(res).await
}

pub async fn send_inbox_capture(
    url: &str,
    token: &str,
    item: RemoteInboxCapture,
) -> Result<ServerInboxCaptureResult> {
    let base = normalize_base_url(url)?;
    let client = build_client(15)?;
    let res = apply_auth(client.post(format!("{}/api/v1/inbox", base)), token)
        .json(&item)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to send inbox capture to server: {}", e))?;
    decode_json(res).await
}

pub async fn send_app_action(
    url: &str,
    token: &str,
    item: RemoteAppActionRequest,
) -> Result<ServerAppActionResult> {
    let base = normalize_base_url(url)?;
    let client = build_client(15)?;
    let res = apply_auth(client.post(format!("{}/api/v1/app-action", base)), token)
        .json(&item)
        .send()
        .await
        .map_err(|e| anyhow!("Failed to send app action to server: {}", e))?;
    decode_json(res).await
}

pub async fn execute_local_http_webhook(
    rendered_url: &str,
    text: &str,
    raw_text: &str,
    rule_id: &str,
    rule_name: &str,
    active_app: Option<&str>,
) -> Result<u16> {
    let client = build_client(10)?;
    let res = client
        .post(rendered_url)
        .json(&serde_json::json!({
            "text": text,
            "raw_text": raw_text,
            "rendered_url": rendered_url,
            "rule_id": rule_id,
            "rule_name": rule_name,
            "platform": std::env::consts::OS,
            "active_app": active_app,
            "timestamp": chrono::Utc::now().timestamp(),
        }))
        .send()
        .await
        .map_err(|e| anyhow!("Webhook request failed: {}", e))?;
    let status = res.status().as_u16();
    if !res.status().is_success() {
        return Err(anyhow!("Webhook returned HTTP {}", status));
    }
    Ok(status)
}

pub fn infer_vault_base_hint(prompts: &[crate::settings::LLMPrompt]) -> Option<std::path::PathBuf> {
    if let Some(inbox) = prompts
        .iter()
        .find(|p| p.id == "default_inbox_capture" && !p.output_file_path.trim().is_empty())
    {
        let p = crate::file_output::expand_user_path(&inbox.output_file_path);
        if p.is_absolute() {
            if let Some(parent) = p.parent() {
                return Some(parent.to_path_buf());
            }
        }
    }
    for item in prompts {
        if item.output_target == crate::settings::PostProcessOutputTarget::AppendFile
            && !item.output_file_path.trim().is_empty()
        {
            let p = crate::file_output::expand_user_path(&item.output_file_path);
            if p.is_absolute() {
                if let Some(parent) = p.parent() {
                    return Some(parent.to_path_buf());
                }
            }
        }
    }
    None
}

fn rules_from_prompts(prompts: &[crate::settings::LLMPrompt]) -> Vec<ServerVoiceTriggerRule> {
    let vault_hint = infer_vault_base_hint(prompts);
    prompts
        .iter()
        .map(|p| ServerVoiceTriggerRule {
            id: p.id.clone(),
            name: p.name.clone(),
            prompt: p.prompt.clone(),
            voice_triggers: p.voice_triggers.clone(),
            use_llm: p.use_llm,
            output_target: p.output_target,
            output_file_path: crate::file_output::normalize_vault_relative_path(
                &p.output_file_path,
                vault_hint.as_deref(),
            ),
            append_line_template: p.append_line_template.clone(),
            app_url_template: p.app_url_template.clone(),
        })
        .collect()
}

/// Reconciles server trigger settings (`enabled`, `wake_words`, `rules` order,
/// additions, edits, and deletions) into `next`, returning `true` if modified.
pub fn apply_server_voice_trigger_config(
    next: &mut crate::settings::AppSettings,
    cfg: ServerVoiceTriggerConfig,
) -> bool {
    if !cfg.configured {
        return false;
    }

    let vault_hint = infer_vault_base_hint(&next.post_process_prompts);
    let mut changed = false;

    if next.voice_trigger_enabled != cfg.enabled {
        next.voice_trigger_enabled = cfg.enabled;
        changed = true;
    }
    if next.voice_trigger_wake_words != cfg.wake_words {
        next.voice_trigger_wake_words = cfg.wake_words;
        changed = true;
    }

    let reconciled: Vec<crate::settings::LLMPrompt> = cfg
        .rules
        .into_iter()
        .map(|rule| {
            let trimmed_srv_path = rule.output_file_path.trim().to_string();
            let resolved_file_path = if let Some(existing) =
                next.post_process_prompts.iter().find(|p| p.id == rule.id)
            {
                let existing_rel = crate::file_output::normalize_vault_relative_path(
                    &existing.output_file_path,
                    vault_hint.as_deref(),
                );
                let matches_local_vault_file =
                    !trimmed_srv_path.is_empty() && existing_rel == trimmed_srv_path;
                if matches_local_vault_file {
                    existing.output_file_path.clone()
                } else {
                    trimmed_srv_path
                }
            } else {
                trimmed_srv_path
            };

            crate::settings::LLMPrompt {
                id: rule.id,
                name: rule.name,
                prompt: rule.prompt,
                voice_triggers: rule.voice_triggers,
                use_llm: rule.use_llm,
                output_target: rule.output_target,
                output_file_path: resolved_file_path,
                append_line_template: rule.append_line_template,
                app_url_template: rule.app_url_template,
            }
        })
        .collect();

    if reconciled != next.post_process_prompts {
        next.post_process_prompts = reconciled;
        changed = true;
    }

    let valid_ids: std::collections::HashSet<String> = next
        .post_process_prompts
        .iter()
        .map(|p| p.id.clone())
        .collect();
    if next
        .post_process_selected_prompt_id
        .as_ref()
        .is_some_and(|id| !valid_ids.contains(id))
    {
        next.post_process_selected_prompt_id =
            next.post_process_prompts.first().map(|p| p.id.clone());
        changed = true;
    }
    let before_slots = next.post_process_slot_prompts.len();
    next.post_process_slot_prompts
        .retain(|_, prompt_id| valid_ids.contains(prompt_id));
    if next.post_process_slot_prompts.len() != before_slots {
        changed = true;
    }

    changed
}

pub async fn sync_voice_triggers_from_server(app: &tauri::AppHandle) -> Result<()> {
    let settings = crate::settings::get_settings(app);
    if !settings.digital_self_server_enabled {
        return Ok(());
    }
    let cfg = fetch_voice_trigger_config(
        &settings.digital_self_server_url,
        &settings.digital_self_server_token,
    )
    .await?;

    let mut next = crate::settings::get_settings(app);
    let mut changed = false;

    // If the server DB has never been configured yet, seed it with Mac's existing
    // prompts/rules (adding any missing server defaults first) instead of losing
    // custom Mac rules or overwriting Mac prompts with server defaults.
    if !cfg.configured {
        for rule in cfg.rules {
            if !next.post_process_prompts.iter().any(|p| p.id == rule.id) {
                next.post_process_prompts.push(crate::settings::LLMPrompt {
                    id: rule.id,
                    name: rule.name,
                    prompt: rule.prompt,
                    voice_triggers: rule.voice_triggers,
                    use_llm: rule.use_llm,
                    output_target: rule.output_target,
                    output_file_path: rule.output_file_path,
                    append_line_template: rule.append_line_template,
                    app_url_template: rule.app_url_template,
                });
                changed = true;
            }
        }
        if changed {
            crate::settings::write_settings(app, next.clone());
            let _ = app.emit(
                "settings-changed",
                serde_json::json!({ "setting": "post_process_prompts" }),
            );
        }
        let push_rules = rules_from_prompts(&next.post_process_prompts);
        let _ = update_voice_trigger_config(
            &next.digital_self_server_url,
            &next.digital_self_server_token,
            next.voice_trigger_enabled,
            &next.voice_trigger_wake_words,
            &push_rules,
        )
        .await;
        return Ok(());
    }

    if apply_server_voice_trigger_config(&mut next, cfg) {
        crate::settings::write_settings(app, next);
        let _ = app.emit(
            "settings-changed",
            serde_json::json!({ "setting": "post_process_prompts" }),
        );
    }
    Ok(())
}

pub fn spawn_push_voice_triggers(app: &tauri::AppHandle) {
    let settings = crate::settings::get_settings(app);
    if !settings.digital_self_server_enabled {
        return;
    }
    let url = settings.digital_self_server_url.clone();
    let token = settings.digital_self_server_token.clone();
    let enabled = settings.voice_trigger_enabled;
    let wake_words = settings.voice_trigger_wake_words.clone();
    let rules = rules_from_prompts(&settings.post_process_prompts);

    tauri::async_runtime::spawn(async move {
        if let Err(e) =
            update_voice_trigger_config(&url, &token, enabled, &wake_words, &rules).await
        {
            log::debug!("Background voice trigger push to server skipped: {}", e);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{
        default_append_line_template, get_default_settings, LLMPrompt, PostProcessOutputTarget,
    };

    fn make_srv_rule(
        id: &str,
        target: PostProcessOutputTarget,
        path: &str,
    ) -> ServerVoiceTriggerRule {
        ServerVoiceTriggerRule {
            id: id.to_string(),
            name: id.to_string(),
            prompt: String::new(),
            voice_triggers: vec![id.to_string()],
            use_llm: false,
            output_target: target,
            output_file_path: path.to_string(),
            append_line_template: default_append_line_template(),
            app_url_template: String::new(),
        }
    }

    #[test]
    fn reconciles_server_deletions_ordering_and_preserves_vault_abs_path() {
        let mut settings = get_default_settings();
        settings.post_process_prompts = vec![
            LLMPrompt {
                id: "default_inbox_capture".to_string(),
                name: "Inbox Save".to_string(),
                prompt: String::new(),
                voice_triggers: vec!["인박스".to_string()],
                use_llm: false,
                output_target: PostProcessOutputTarget::AppendFile,
                output_file_path: "/tmp/Vault/01_Inbox.md".to_string(),
                append_line_template: default_append_line_template(),
                app_url_template: String::new(),
            },
            LLMPrompt {
                id: "deleted_rule".to_string(),
                name: "Deleted".to_string(),
                prompt: "p".to_string(),
                voice_triggers: vec!["삭제될규칙".to_string()],
                use_llm: true,
                output_target: PostProcessOutputTarget::Paste,
                output_file_path: String::new(),
                append_line_template: default_append_line_template(),
                app_url_template: String::new(),
            },
        ];
        settings.post_process_selected_prompt_id = Some("deleted_rule".to_string());
        settings.post_process_slot_prompts.insert(
            "transcribe_with_post_process_2".to_string(),
            "deleted_rule".to_string(),
        );

        let srv_cfg = ServerVoiceTriggerConfig {
            version: 1,
            updated_at: 100,
            configured: true,
            enabled: true,
            wake_words: vec!["자비스".to_string()],
            rules: vec![
                make_srv_rule(
                    "daily_rule",
                    PostProcessOutputTarget::AppendFile,
                    "Daily/{{YYYY-MM-DD}}.md",
                ),
                make_srv_rule(
                    "default_inbox_capture",
                    PostProcessOutputTarget::AppendFile,
                    "01_Inbox.md",
                ),
            ],
        };

        assert!(apply_server_voice_trigger_config(&mut settings, srv_cfg));
        assert_eq!(settings.post_process_prompts.len(), 2);
        assert_eq!(settings.post_process_prompts[0].id, "daily_rule");
        assert_eq!(
            settings.post_process_prompts[0].output_file_path,
            "Daily/{{YYYY-MM-DD}}.md"
        );
        assert_eq!(settings.post_process_prompts[1].id, "default_inbox_capture");
        // Local absolute vault path is preserved when relative path matches.
        assert_eq!(
            settings.post_process_prompts[1].output_file_path,
            "/tmp/Vault/01_Inbox.md"
        );
        assert_eq!(
            settings.post_process_selected_prompt_id.as_deref(),
            Some("daily_rule")
        );
        assert!(!settings
            .post_process_slot_prompts
            .contains_key("transcribe_with_post_process_2"));
    }
}
