use crate::managers::dictionary::{
    AnalyzeCorrectionsSummary, CandidateCategory, CandidateConfidence, CandidateStatus,
    CorrectionCandidate, CorrectionEntry, DictionaryImportResult, DictionaryManager,
    DictionaryPreviewResult, MatchMode, NewCorrectionEntry, NewReviewCandidate,
    ResolveReviewCandidateResult, ReviewCandidate, ReviewCandidateAction, UpdateCorrectionEntry,
};
use crate::managers::digital_self::DigitalSelfManager;
use crate::managers::digital_self_server::{self, ServerAnalyzeTextItem};
use crate::managers::history::HistoryManager;
use crate::managers::transcription::{LastSttCapture, TranscriptionManager};
use crate::settings::{get_settings, APPLE_INTELLIGENCE_PROVIDER_ID};
use log::warn;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::sync::Arc;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct DictionarySyncStatus {
    pub server_connected: bool,
    pub server_url: Option<String>,
}

fn status_to_query(status: Option<CandidateStatus>) -> &'static str {
    match status {
        Some(CandidateStatus::Approved) => "approved",
        Some(CandidateStatus::Ignored) => "ignored",
        _ => "pending",
    }
}

async fn sync_server_to_local_cache(
    url: &str,
    token: &str,
    dictionary: &DictionaryManager,
) -> Result<Vec<CorrectionEntry>, String> {
    let mut entries = digital_self_server::fetch_dictionary(url, token)
        .await
        .map_err(|e| e.to_string())?;
    if entries.is_empty() {
        let local = dictionary.list_entries();
        if !local.is_empty() {
            let imported = digital_self_server::import_dictionary_entries(url, token, &local)
                .await
                .map_err(|e| e.to_string())?;
            entries = imported.entries;
        }
    }
    dictionary
        .replace_entries_from_server(entries)
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub fn get_dictionary_sync_status(
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> DictionarySyncStatus {
    match digital_self.server_config() {
        Some((url, _, _)) => DictionarySyncStatus {
            server_connected: true,
            server_url: Some(url),
        },
        None => DictionarySyncStatus {
            server_connected: false,
            server_url: None,
        },
    }
}

#[tauri::command]
#[specta::specta]
pub async fn sync_dictionary_with_server(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<Vec<CorrectionEntry>, String> {
    let (url, token, _) = digital_self
        .server_config()
        .ok_or_else(|| "Digital Self server is not enabled.".to_string())?;
    sync_server_to_local_cache(&url, &token, &dictionary).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_dictionary_entries(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
) -> Result<Vec<CorrectionEntry>, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        match sync_server_to_local_cache(&url, &token, &dictionary).await {
            Ok(entries) => return Ok(entries),
            Err(err) => {
                warn!("Server dictionary fetch failed, using local cache: {}", err);
            }
        }
    }
    Ok(dictionary.list_entries())
}

#[tauri::command]
#[specta::specta]
pub async fn add_dictionary_entry(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    entry: NewCorrectionEntry,
) -> Result<CorrectionEntry, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        let saved = digital_self_server::upsert_dictionary_entry(&url, &token, &entry)
            .await
            .map_err(|e| e.to_string())?;
        if let Err(err) = sync_server_to_local_cache(&url, &token, &dictionary).await {
            warn!(
                "Failed to refresh local dictionary cache after add: {}",
                err
            );
        }
        return Ok(saved);
    }
    dictionary.add_entry(entry).map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn update_dictionary_entry(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    entry: UpdateCorrectionEntry,
) -> Result<CorrectionEntry, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        let updated = digital_self_server::update_dictionary_entry(&url, &token, &entry)
            .await
            .map_err(|e| e.to_string())?;
        if let Err(err) = sync_server_to_local_cache(&url, &token, &dictionary).await {
            warn!(
                "Failed to refresh local dictionary cache after update: {}",
                err
            );
        }
        return Ok(updated);
    }
    dictionary.update_entry(entry).map_err(|e| e.to_string())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_dictionary_entry(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    id: String,
) -> Result<(), String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        digital_self_server::delete_dictionary_entry(&url, &token, &id)
            .await
            .map_err(|e| e.to_string())?;
        if let Err(err) = sync_server_to_local_cache(&url, &token, &dictionary).await {
            warn!(
                "Failed to refresh local dictionary cache after delete: {}",
                err
            );
        }
        return Ok(());
    }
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
pub async fn import_dictionary_json(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    json: String,
) -> Result<DictionaryImportResult, String> {
    let result = dictionary.import_json(&json).map_err(|e| e.to_string())?;
    if let Some((url, token, _)) = digital_self.server_config() {
        let server_res =
            digital_self_server::import_dictionary_entries(&url, &token, &result.entries)
                .await
                .map_err(|e| e.to_string())?;
        let synced = dictionary
            .replace_entries_from_server(server_res.entries.clone())
            .map_err(|e| e.to_string())?;
        return Ok(DictionaryImportResult {
            added: server_res.added,
            updated: server_res.updated,
            skipped: server_res.skipped,
            entries: synced,
        });
    }
    Ok(result)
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
pub fn preview_dictionary_correction(
    dictionary: State<'_, Arc<DictionaryManager>>,
    text: String,
) -> DictionaryPreviewResult {
    dictionary.preview_corrections(&text)
}

#[tauri::command]
#[specta::specta]
pub fn extract_calibration_candidates(
    dictionary: State<'_, Arc<DictionaryManager>>,
    spoken_text: String,
    expected_text: String,
) -> Vec<CorrectionCandidate> {
    dictionary.extract_calibration_candidates(&spoken_text, &expected_text)
}

#[tauri::command]
#[specta::specta]
pub fn get_last_stt_capture(
    transcription_manager: State<'_, Arc<TranscriptionManager>>,
) -> Option<LastSttCapture> {
    transcription_manager.last_stt_capture()
}

#[tauri::command]
#[specta::specta]
pub fn open_dictionary_file(
    app: AppHandle,
    dictionary: State<'_, Arc<DictionaryManager>>,
) -> Result<(), String> {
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

#[tauri::command]
#[specta::specta]
pub async fn get_review_candidates(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    status: Option<CandidateStatus>,
) -> Result<Vec<ReviewCandidate>, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        return digital_self_server::fetch_review_candidates(
            &url,
            &token,
            Some(status_to_query(status)),
        )
        .await
        .map_err(|e| e.to_string());
    }
    Ok(dictionary.list_review_candidates(Some(status.unwrap_or(CandidateStatus::Pending))))
}

#[tauri::command]
#[specta::specta]
pub async fn resolve_review_candidate(
    dictionary: State<'_, Arc<DictionaryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    id: String,
    action: ReviewCandidateAction,
    wrong: Option<String>,
    correct: Option<String>,
    match_mode: Option<MatchMode>,
    notes: Option<String>,
) -> Result<ResolveReviewCandidateResult, String> {
    if let Some((url, token, _)) = digital_self.server_config() {
        let res = digital_self_server::resolve_review_candidate(
            &url, &token, &id, action, wrong, correct, match_mode, notes,
        )
        .await
        .map_err(|e| e.to_string())?;
        if action == ReviewCandidateAction::Approve {
            if let Err(err) = sync_server_to_local_cache(&url, &token, &dictionary).await {
                warn!("Failed to sync server dictionary after approval: {}", err);
            }
        }
        return Ok(res);
    }

    dictionary
        .resolve_review_candidate(&id, action, wrong, correct, match_mode, notes)
        .map_err(|e| e.to_string())
}

#[derive(Debug, Deserialize)]
struct LocalLlmAnalysisResponse {
    #[serde(default)]
    items: Vec<LocalLlmAnalysisItem>,
}

#[derive(Debug, Deserialize)]
struct LocalLlmAnalysisItem {
    log_id: Option<i64>,
    corrected_text: Option<String>,
    #[serde(default)]
    candidates: Vec<LocalLlmAnalysisCandidate>,
}

#[derive(Debug, Deserialize)]
struct LocalLlmAnalysisCandidate {
    wrong: Option<String>,
    correct: Option<String>,
    suggested_mode: Option<String>,
    confidence: Option<String>,
    category: Option<String>,
    reason: Option<String>,
}

fn strip_code_fences(raw: &str) -> &str {
    let trimmed = raw.trim();
    let without_start = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    without_start
        .strip_suffix("```")
        .unwrap_or(without_start)
        .trim()
}

#[tauri::command]
#[specta::specta]
pub async fn analyze_history_for_corrections(
    app: AppHandle,
    dictionary: State<'_, Arc<DictionaryManager>>,
    history_manager: State<'_, Arc<HistoryManager>>,
    digital_self: State<'_, Arc<DigitalSelfManager>>,
    history_ids: Vec<i64>,
) -> Result<AnalyzeCorrectionsSummary, String> {
    if history_ids.is_empty() {
        return Err("Select at least one history entry to analyze.".to_string());
    }

    let mut items: Vec<ServerAnalyzeTextItem> = Vec::new();
    for id in history_ids.into_iter().take(25) {
        if let Ok(Some(entry)) = history_manager.get_entry_by_id(id).await {
            let raw_text = entry
                .original_transcription_text
                .clone()
                .unwrap_or_else(|| entry.transcription_text.clone());
            let edited_text = entry.edited_at.map(|_| entry.transcription_text.clone());
            items.push(ServerAnalyzeTextItem {
                id: entry.id,
                raw_text,
                processed_text: entry.post_processed_text,
                edited_text,
            });
        }
    }

    if items.is_empty() {
        return Err("No matching history entries found.".to_string());
    }

    if let Some((url, token, _)) = digital_self.server_config() {
        return digital_self_server::analyze_corrections(&url, &token, items, None, None)
            .await
            .map_err(|e| e.to_string());
    }

    // Standalone local mode: prefer configured Google Gemini provider, then fallback to active provider
    let settings = get_settings(&app);
    let gemini_provider = settings.post_process_provider("gemini").cloned();
    let gemini_key = settings
        .post_process_api_keys
        .get("gemini")
        .cloned()
        .unwrap_or_default();

    let (provider, api_key, model) = if let Some(gem) =
        gemini_provider.filter(|_| !gemini_key.trim().is_empty())
    {
        let model = settings
            .post_process_models
            .get("gemini")
            .cloned()
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| "gemini-2.5-flash-lite".to_string());
        (gem, gemini_key, model)
    } else if let Some(active) = settings
        .active_post_process_provider()
        .cloned()
        .filter(|p| p.id != APPLE_INTELLIGENCE_PROVIDER_ID)
    {
        let key = settings
            .post_process_api_keys
            .get(&active.id)
            .cloned()
            .unwrap_or_default();
        let model = settings
            .post_process_models
            .get(&active.id)
            .cloned()
            .unwrap_or_default();
        if (key.trim().is_empty() && active.id != "custom") || model.trim().is_empty() {
            return Err(
                "Google Gemini API key (or Post-Processing LLM) is not configured.".to_string(),
            );
        }
        (active, key, model)
    } else {
        return Err(
            "Google Gemini API key is required for standalone AI spellcheck analysis.".to_string(),
        );
    };

    let existing_glossary = dictionary
        .list_entries()
        .into_iter()
        .take(50)
        .map(|e| format!("- \"{}\" -> \"{}\"", e.wrong, e.correct))
        .collect::<Vec<_>>()
        .join("\n");

    let glossary_section = if existing_glossary.is_empty() {
        String::new()
    } else {
        format!("\n[기존 교정 사전 - 중복 제외]\n{}", existing_glossary)
    };

    let system_prompt = [
        "당신은 한국어/영어 혼합 음성인식(STT) 오탈자 및 고유명사 판별 전문가입니다.",
        "사용자가 선택한 음성 기록을 읽고, 발음 오인식·오탈자·영어/기술 고유명사의 잘못된 한글 음차를 찾아 교정 후보를 제안하세요.",
        "1. 교정 사전 후보에는 반드시 재사용 가능한 1~4어절 단어/구절 단위만 추출하세요.",
        "2. 양쪽에 공통으로 붙은 한국어 조사(은/는/이/가/을/를/에서/으로 등)는 떼고 어간만 추출하세요.",
        "3. 단순 띄어쓰기, 문장부호, 어미 변화는 corrected_text에만 반영하고 candidates에는 넣지 마세요.",
        "4. 고정·학생·자녀·무대·로고·애플·취업·오토·웃다·사설·틀린·지고 등 일상 한국어/외래어 정상 단어를 wrong으로 넣지 마세요. 문맥 추측이 빗나가면 다른 발화에서 정상 단어가 파괴됩니다.",
        "5. suggested_mode 규칙: 3글자 이상의 한글 고유명사/음차 오인식만 jamo_fuzzy로 제안하고, 1~2글자 단어·영문·혼합 표기는 반드시 exact로 제안하세요.",
        "6. confidence는 high/medium/low 중 하나로 표시해 긴가민가한 항목을 사용자가 최종 판단하게 하세요.",
        "7. category는 proper_noun, typo, spacing_grammar 중 하나로 분류하세요.",
        glossary_section.as_str(),
    ]
    .join("\n");

    let user_payload = serde_json::to_string(
        &items
            .iter()
            .map(|i| {
                serde_json::json!({
                    "log_id": i.id,
                    "raw_text": i.raw_text,
                    "current_text": i.edited_text.as_ref().or(i.processed_text.as_ref()).unwrap_or(&i.raw_text)
                })
            })
            .collect::<Vec<_>>(),
    )
    .map_err(|e| e.to_string())?;

    let schema = serde_json::json!({
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "log_id": { "type": "integer" },
                        "corrected_text": { "type": "string" },
                        "candidates": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "wrong": { "type": "string" },
                                    "correct": { "type": "string" },
                                    "suggested_mode": { "type": "string", "enum": ["jamo_fuzzy", "exact"] },
                                    "confidence": { "type": "string", "enum": ["high", "medium", "low"] },
                                    "category": { "type": "string", "enum": ["proper_noun", "typo", "spacing_grammar"] },
                                    "reason": { "type": "string" }
                                },
                                "required": ["wrong", "correct", "suggested_mode", "confidence", "category", "reason"]
                            }
                        }
                    },
                    "required": ["log_id", "corrected_text", "candidates"]
                }
            }
        },
        "required": ["items"]
    });

    let raw_content = crate::llm_client::send_chat_completion_with_schema(
        &provider,
        api_key,
        &model,
        user_payload,
        Some(system_prompt),
        Some(schema),
        true,
    )
    .await
    .map_err(|e| format!("Gemini spellcheck request failed: {}", e))?
    .ok_or_else(|| "Gemini returned an empty response.".to_string())?;

    let cleaned = strip_code_fences(&raw_content);
    let parsed: LocalLlmAnalysisResponse = serde_json::from_str(cleaned)
        .map_err(|e| format!("Failed to parse Gemini spellcheck JSON: {}", e))?;

    let mut to_queue: Vec<NewReviewCandidate> = Vec::new();
    for item in parsed.items {
        let sample_before = item
            .log_id
            .and_then(|lid| items.iter().find(|x| x.id == lid))
            .map(|x| x.raw_text.clone());
        let sample_after = item.corrected_text.clone();

        for cand in item.candidates {
            let category = match cand.category.as_deref() {
                Some("proper_noun") => CandidateCategory::ProperNoun,
                Some("spacing_grammar") => CandidateCategory::SpacingGrammar,
                _ => CandidateCategory::Typo,
            };
            if category == CandidateCategory::SpacingGrammar {
                continue;
            }
            let wrong = cand.wrong.unwrap_or_default();
            let correct = cand.correct.unwrap_or_default();
            if wrong.trim().is_empty()
                || correct.trim().is_empty()
                || wrong.trim() == correct.trim()
            {
                continue;
            }
            let suggested_mode = match cand.suggested_mode.as_deref() {
                Some("exact") => MatchMode::Exact,
                _ => MatchMode::JamoFuzzy,
            };
            let confidence = match cand.confidence.as_deref() {
                Some("high") => CandidateConfidence::High,
                Some("low") => CandidateConfidence::Low,
                _ => CandidateConfidence::Medium,
            };
            to_queue.push(NewReviewCandidate {
                wrong,
                correct,
                suggested_mode: Some(suggested_mode),
                confidence: Some(confidence),
                category: Some(category),
                reason: cand.reason,
                sample_before: sample_before.clone(),
                sample_after: sample_after.clone(),
            });
        }
    }

    let (queued_candidates, skipped_existing) = dictionary
        .enqueue_review_candidates(to_queue)
        .map_err(|e| e.to_string())?;

    Ok(AnalyzeCorrectionsSummary {
        analyzed_logs: items.len(),
        queued_candidates,
        skipped_existing,
        provider: provider.id,
        model,
        via_server: false,
    })
}
