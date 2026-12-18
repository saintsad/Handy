use crate::managers::digital_self::{
    BackfillResult, DigitalSelfManager, DigitalSelfOverview, ScoredMemory, SynthesisRunResult,
    VoiceLogsPage,
};
use crate::managers::digital_self_server::{self, ServerHealthStatus, ServerSyncResult};
use crate::settings::{get_settings, write_settings};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
#[specta::specta]
pub async fn get_digital_self_overview(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<DigitalSelfOverview, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        let overview = digital_self_server::fetch_overview(&url, &token)
            .await
            .map_err(|e| e.to_string())?;
        digital_self.cache_persona_locally(&overview.persona_markdown);
        return Ok(overview);
    }
    let manager = Arc::clone(&digital_self);
    tauri::async_runtime::spawn_blocking(move || manager.get_overview())
        .await
        .map_err(|e| format!("Failed to load Digital Self overview: {}", e))?
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn get_voice_logs(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    query: Option<String>,
    mode: Option<String>,
    only_pending: bool,
    limit: usize,
    offset: usize,
) -> Result<VoiceLogsPage, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        return digital_self_server::fetch_voice_logs(
            &url,
            &token,
            query,
            mode,
            only_pending,
            limit,
            offset,
        )
        .await
        .map_err(|e| e.to_string());
    }
    let manager = Arc::clone(&digital_self);
    tauri::async_runtime::spawn_blocking(move || {
        manager.get_voice_logs(query, mode, only_pending, limit, offset)
    })
    .await
    .map_err(|e| format!("Failed to load voice logs: {}", e))?
    .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_voice_log(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    id: i64,
) -> Result<(), String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        return digital_self_server::delete_voice_log(&url, &token, id)
            .await
            .map_err(|e| e.to_string());
    }
    let manager = Arc::clone(&digital_self);
    tauri::async_runtime::spawn_blocking(move || manager.delete_voice_log(id))
        .await
        .map_err(|e| format!("Failed to delete voice log: {}", e))?
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn save_persona_markdown(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    content: String,
) -> Result<(), String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        digital_self_server::save_persona(&url, &token, &content)
            .await
            .map_err(|e| e.to_string())?;
        digital_self.cache_persona_locally(&content);
        return Ok(());
    }
    let manager = Arc::clone(&digital_self);
    tauri::async_runtime::spawn_blocking(move || manager.save_persona_markdown(content))
        .await
        .map_err(|e| format!("Failed to save Digital Self profile: {}", e))?
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn synthesize_digital_self(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<SynthesisRunResult, String> {
    digital_self
        .synthesize_pending_logs()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn ask_digital_self(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    question: String,
) -> Result<String, String> {
    digital_self
        .ask_digital_self(question)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn open_digital_self_dir(
    app: AppHandle,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<(), String> {
    let dir = digital_self.resolve_export_dir();
    if !dir.exists() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create directory: {}", e))?;
    }
    let path_str = dir
        .to_str()
        .ok_or_else(|| "Invalid Digital Self directory path".to_string())?;
    app.opener()
        .open_path(path_str, None::<String>)
        .map_err(|e| format!("Failed to open directory: {}", e))
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_auto_capture(app: AppHandle, enabled: bool) -> Result<(), String> {
    let mut settings = get_settings(&app);
    settings.digital_self_auto_capture = enabled;
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_auto_capture",
            "value": enabled
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_custom_dir(
    app: AppHandle,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    dir: Option<String>,
) -> Result<(), String> {
    let cleaned = dir.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let old_dir = digital_self.resolve_export_dir();
    let new_dir = cleaned
        .as_ref()
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| digital_self.default_export_dir().to_path_buf());

    digital_self
        .switch_export_directory(&old_dir, &new_dir)
        .map_err(|e| format!("Failed to switch Digital Self directory: {}", e))?;

    let mut settings = get_settings(&app);
    settings.digital_self_custom_dir = cleaned.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_custom_dir",
            "value": cleaned
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_auto_synthesize_every(
    app: AppHandle,
    every: u32,
) -> Result<(), String> {
    let mut settings = get_settings(&app);
    settings.digital_self_auto_synthesize_every = every;
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_auto_synthesize_every",
            "value": every
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_synthesis_prompt(
    app: AppHandle,
    prompt: String,
) -> Result<(), String> {
    let mut settings = get_settings(&app);
    settings.digital_self_synthesis_prompt = prompt.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_synthesis_prompt",
            "value": prompt
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_auto_extract(app: AppHandle, enabled: bool) -> Result<(), String> {
    let mut settings = get_settings(&app);
    settings.digital_self_auto_extract = enabled;
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_auto_extract",
            "value": enabled
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_short_term_model(
    app: AppHandle,
    model: String,
) -> Result<(), String> {
    let trimmed = model.trim().to_string();
    let mut settings = get_settings(&app);
    settings.digital_self_short_term_model = trimmed.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_short_term_model",
            "value": trimmed
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_embedding_model(
    app: AppHandle,
    model: String,
) -> Result<(), String> {
    let trimmed = model.trim().to_string();
    let mut settings = get_settings(&app);
    settings.digital_self_embedding_model = trimmed.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_embedding_model",
            "value": trimmed
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_consolidation_model(
    app: AppHandle,
    model: String,
) -> Result<(), String> {
    let trimmed = model.trim().to_string();
    let mut settings = get_settings(&app);
    settings.digital_self_consolidation_model = trimmed.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_consolidation_model",
            "value": trimmed
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_ranking_weights(
    app: AppHandle,
    w_vector: f64,
    w_recency: f64,
    w_importance: f64,
) -> Result<(), String> {
    let w_v = w_vector.clamp(0.0, 2.0);
    let w_r = w_recency.clamp(0.0, 2.0);
    let w_i = w_importance.clamp(0.0, 2.0);
    let mut settings = get_settings(&app);
    settings.digital_self_rank_w_vector = w_v;
    settings.digital_self_rank_w_recency = w_r;
    settings.digital_self_rank_w_importance = w_i;
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_ranking_weights",
            "value": { "w_vector": w_v, "w_recency": w_r, "w_importance": w_i }
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn backfill_digital_self_memories(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    limit: Option<u32>,
) -> Result<BackfillResult, String> {
    digital_self
        .backfill_missing_memories(limit.unwrap_or(50) as usize)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn search_digital_self_memories(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<ScoredMemory>, String> {
    digital_self
        .search_memories(&query, limit.unwrap_or(15) as usize)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_server_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    let mut settings = get_settings(&app);
    settings.digital_self_server_enabled = enabled;
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_server_enabled",
            "value": enabled
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_server_url(app: AppHandle, url: String) -> Result<(), String> {
    let cleaned = url.trim().trim_end_matches('/').to_string();
    let mut settings = get_settings(&app);
    settings.digital_self_server_url = cleaned.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_server_url",
            "value": cleaned
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_server_token(app: AppHandle, token: String) -> Result<(), String> {
    let cleaned = token.trim().to_string();
    let mut settings = get_settings(&app);
    settings.digital_self_server_token = cleaned.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_server_token",
            "value": cleaned
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn update_digital_self_device_id(
    app: AppHandle,
    device_id: String,
) -> Result<(), String> {
    let cleaned = device_id.trim().to_string();
    let mut settings = get_settings(&app);
    settings.digital_self_device_id = cleaned.clone();
    write_settings(&app, settings);
    let _ = app.emit(
        "settings-changed",
        serde_json::json!({
            "setting": "digital_self_device_id",
            "value": cleaned
        }),
    );
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn test_digital_self_server(
    url: String,
    token: String,
) -> Result<ServerHealthStatus, String> {
    digital_self_server::health_check(&url, &token)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn sync_digital_self_to_server(
    app: tauri::AppHandle,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<ServerSyncResult, String> {
    let res = digital_self
        .sync_pending_logs_to_server()
        .await
        .map_err(|e| e.to_string())?;
    let _ = digital_self_server::sync_voice_triggers_from_server(&app).await;
    Ok(res)
}

#[tauri::command]
#[specta::specta]
pub async fn get_digital_self_local_unsynced_count(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<i64, String> {
    let manager = Arc::clone(&digital_self);
    tauri::async_runtime::spawn_blocking(move || manager.local_unsynced_count())
        .await
        .map_err(|e| format!("Failed to read unsynced count: {}", e))?
        .map_err(|e| e.to_string())
}
