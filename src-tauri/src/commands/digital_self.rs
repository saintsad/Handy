use crate::managers::digital_self::{
    DigitalSelfManager, DigitalSelfOverview, SynthesisRunResult, VoiceLogsPage,
};
use crate::settings::{get_settings, write_settings};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
#[specta::specta]
pub async fn get_digital_self_overview(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<DigitalSelfOverview, String> {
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
    dir: Option<String>,
) -> Result<(), String> {
    let cleaned = dir.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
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
