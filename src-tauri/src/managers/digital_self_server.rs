use anyhow::{anyhow, Result};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use specta::Type;
use std::time::Duration;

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
