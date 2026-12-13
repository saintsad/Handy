use crate::managers::dictionary::{
    CorrectionEntry, DictionaryImportResult, DictionaryManager, NewCorrectionEntry,
    UpdateCorrectionEntry,
};
use std::sync::Arc;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
#[specta::specta]
pub fn get_dictionary_entries(
    dictionary: State<'_, Arc<DictionaryManager>>,
) -> Result<Vec<CorrectionEntry>, String> {
    Ok(dictionary.list_entries())
}

#[tauri::command]
#[specta::specta]
pub fn add_dictionary_entry(
    dictionary: State<'_, Arc<DictionaryManager>>,
    entry: NewCorrectionEntry,
) -> Result<CorrectionEntry, String> {
    dictionary.add_entry(entry).map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub fn update_dictionary_entry(
    dictionary: State<'_, Arc<DictionaryManager>>,
    entry: UpdateCorrectionEntry,
) -> Result<CorrectionEntry, String> {
    dictionary.update_entry(entry).map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub fn delete_dictionary_entry(
    dictionary: State<'_, Arc<DictionaryManager>>,
    id: String,
) -> Result<(), String> {
    dictionary.delete_entry(&id).map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub fn export_dictionary_json(
    dictionary: State<'_, Arc<DictionaryManager>>,
) -> Result<String, String> {
    dictionary.export_json().map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub fn import_dictionary_json(
    dictionary: State<'_, Arc<DictionaryManager>>,
    json: String,
) -> Result<DictionaryImportResult, String> {
    dictionary.import_json(&json).map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub fn get_dictionary_file_path(
    dictionary: State<'_, Arc<DictionaryManager>>,
) -> Result<String, String> {
    dictionary
        .file_path()
        .to_str()
        .map(str::to_string)
        .ok_or_else(|| "Invalid dictionary file path".to_string())
}

#[tauri::command]
#[specta::specta]
pub fn open_dictionary_file(
    app: AppHandle,
    dictionary: State<'_, Arc<DictionaryManager>>,
) -> Result<(), String> {
    // Ensure the file exists before asking the OS to open it.
    if !dictionary.file_path().exists() {
        let json = dictionary.export_json().map_err(|e| e.to_string())?;
        std::fs::write(dictionary.file_path(), json).map_err(|e| e.to_string())?;
    }
    let path = dictionary
        .file_path()
        .to_str()
        .ok_or_else(|| "Invalid dictionary file path".to_string())?;
    app.opener()
        .open_path(path, None::<String>)
        .map_err(|e| format!("Failed to open dictionary file: {}", e))
}
