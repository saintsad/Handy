use anyhow::{anyhow, Result};
use chrono::Utc;
use log::{debug, error, warn};
use regex::Regex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use tauri::AppHandle;
use tauri_specta::Event;

use crate::audio_toolkit::jamo::{
    decompose_to_jamo_units, is_safe_for_jamo_fuzzy, jamo_normalized_distance,
    replace_exact_segmented, replace_jamo_fuzzy_segmented, split_korean_particle,
};

const DICTIONARY_FILE_NAME: &str = "dictionary.json";
const REVIEW_QUEUE_FILE_NAME: &str = "dictionary_review_queue.json";
const DICTIONARY_SCHEMA_VERSION: u32 = 1;
const DEFAULT_JAMO_THRESHOLD: f64 = 0.22;

static NEXT_ENTRY_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum MatchMode {
    Exact,
    JamoFuzzy,
    Regex,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum EntrySource {
    Manual,
    HistoryEdit,
    AutoLearned,
    AiReview,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum CandidateConfidence {
    High,
    Medium,
    Low,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum CandidateCategory {
    ProperNoun,
    Typo,
    SpacingGrammar,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum CandidateStatus {
    Pending,
    Approved,
    Ignored,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ReviewCandidateAction {
    Approve,
    Ignore,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct ReviewCandidate {
    pub id: String,
    pub wrong: String,
    pub correct: String,
    pub suggested_mode: MatchMode,
    pub confidence: CandidateConfidence,
    pub category: CandidateCategory,
    pub reason: Option<String>,
    pub sample_before: Option<String>,
    pub sample_after: Option<String>,
    pub occurrence_count: u64,
    pub status: CandidateStatus,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct NewReviewCandidate {
    pub wrong: String,
    pub correct: String,
    pub suggested_mode: Option<MatchMode>,
    pub confidence: Option<CandidateConfidence>,
    pub category: Option<CandidateCategory>,
    pub reason: Option<String>,
    pub sample_before: Option<String>,
    pub sample_after: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct ResolveReviewCandidateResult {
    pub candidate: ReviewCandidate,
    pub entry: Option<CorrectionEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct AnalyzeCorrectionsSummary {
    pub analyzed_logs: usize,
    pub queued_candidates: usize,
    pub skipped_existing: usize,
    pub provider: String,
    pub model: String,
    pub via_server: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct CorrectionEntry {
    pub id: String,
    pub wrong: String,
    pub correct: String,
    pub match_mode: MatchMode,
    pub case_sensitive: bool,
    pub enabled: bool,
    pub hit_count: u64,
    pub source: EntrySource,
    pub notes: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct NewCorrectionEntry {
    pub wrong: String,
    pub correct: String,
    pub match_mode: Option<MatchMode>,
    pub case_sensitive: Option<bool>,
    pub enabled: Option<bool>,
    pub source: Option<EntrySource>,
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct UpdateCorrectionEntry {
    pub id: String,
    pub wrong: Option<String>,
    pub correct: Option<String>,
    pub match_mode: Option<MatchMode>,
    pub case_sensitive: Option<bool>,
    pub enabled: Option<bool>,
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct DictionaryImportResult {
    pub added: usize,
    pub updated: usize,
    pub skipped: usize,
    pub entries: Vec<CorrectionEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct CorrectionCandidate {
    pub wrong: String,
    pub correct: String,
    pub suggested_mode: MatchMode,
    pub already_in_dictionary: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct DictionaryMatchTrace {
    pub rule_id: String,
    pub wrong: String,
    pub correct: String,
    pub match_mode: MatchMode,
    pub hits: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct DictionaryPreviewResult {
    pub input: String,
    pub output: String,
    pub applied_rules: Vec<DictionaryMatchTrace>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type, tauri_specta::Event)]
#[serde(tag = "action")]
pub enum DictionaryUpdatePayload {
    #[serde(rename = "changed")]
    Changed { entries: Vec<CorrectionEntry> },
}

#[derive(Clone, Debug, Serialize, Deserialize, Type, tauri_specta::Event)]
#[serde(tag = "action")]
pub enum ReviewQueueUpdatePayload {
    #[serde(rename = "changed")]
    Changed { candidates: Vec<ReviewCandidate> },
}

#[derive(Debug, Serialize, Deserialize)]
struct ReviewQueueFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    candidates: Vec<ReviewCandidate>,
}

impl Default for ReviewQueueFile {
    fn default() -> Self {
        Self {
            version: DICTIONARY_SCHEMA_VERSION,
            candidates: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct DictionaryFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    entries: Vec<CorrectionEntry>,
}

fn default_version() -> u32 {
    DICTIONARY_SCHEMA_VERSION
}

impl Default for DictionaryFile {
    fn default() -> Self {
        Self {
            version: DICTIONARY_SCHEMA_VERSION,
            entries: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
enum TextSegment {
    Raw(String),
    Locked(String),
}

pub struct DictionaryManager {
    app_handle: Option<AppHandle>,
    file_path: PathBuf,
    review_path: PathBuf,
    entries: RwLock<Vec<CorrectionEntry>>,
    review_queue: RwLock<Vec<ReviewCandidate>>,
}

impl DictionaryManager {
    pub fn new(app_handle: &AppHandle) -> Result<Self> {
        let app_data_dir = crate::portable::app_data_dir(app_handle)?;
        if !app_data_dir.exists() {
            fs::create_dir_all(&app_data_dir)?;
        }
        let file_path = app_data_dir.join(DICTIONARY_FILE_NAME);
        let review_path = app_data_dir.join(REVIEW_QUEUE_FILE_NAME);
        let entries = load_entries_from_path(&file_path)?;
        let review_queue = load_review_queue_from_path(&review_path)?;

        debug!(
            "DictionaryManager initialized at {:?} ({} entries, {} review candidates)",
            file_path,
            entries.len(),
            review_queue.len()
        );

        Ok(Self {
            app_handle: Some(app_handle.clone()),
            file_path,
            review_path,
            entries: RwLock::new(entries),
            review_queue: RwLock::new(review_queue),
        })
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(file_path: PathBuf) -> Result<Self> {
        let entries = load_entries_from_path(&file_path)?;
        let review_path = file_path.with_file_name(format!(
            "{}_review.json",
            file_path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("dict")
        ));
        let review_queue = load_review_queue_from_path(&review_path)?;
        Ok(Self {
            app_handle: None,
            file_path,
            review_path,
            entries: RwLock::new(entries),
            review_queue: RwLock::new(review_queue),
        })
    }

    pub fn file_path(&self) -> &PathBuf {
        &self.file_path
    }

    pub fn list_entries(&self) -> Vec<CorrectionEntry> {
        let guard = self.entries.read().expect("dictionary RwLock poisoned");
        guard.clone()
    }

    pub fn add_entry(&self, input: NewCorrectionEntry) -> Result<CorrectionEntry> {
        let wrong = normalize_term(&input.wrong);
        let correct = normalize_term(&input.correct);
        validate_pair(&wrong, &correct)?;

        let match_mode = input
            .match_mode
            .unwrap_or_else(|| default_match_mode(&wrong));
        let case_sensitive = input.case_sensitive.unwrap_or(false);
        validate_rule_pattern(&wrong, match_mode)?;

        let notes = normalize_notes(input.notes);
        let now = Utc::now().timestamp();

        let mut guard = self.entries.write().expect("dictionary RwLock poisoned");

        // Update existing entry with the same (wrong, match_mode, case_sensitive) key
        // instead of creating confusing duplicates.
        if let Some(existing) = guard.iter_mut().find(|e| {
            e.match_mode == match_mode
                && e.case_sensitive == case_sensitive
                && (if case_sensitive {
                    e.wrong == wrong
                } else {
                    e.wrong.eq_ignore_ascii_case(&wrong)
                        && e.wrong.to_lowercase() == wrong.to_lowercase()
                })
        }) {
            existing.wrong = wrong;
            existing.correct = correct;
            existing.enabled = input.enabled.unwrap_or(true);
            if notes.is_some() {
                existing.notes = notes;
            }
            existing.updated_at = now;
            let result = existing.clone();
            let snapshot = guard.clone();
            drop(guard);
            self.persist_and_emit(&snapshot)?;
            return Ok(result);
        }

        let entry = CorrectionEntry {
            id: generate_entry_id(now),
            wrong,
            correct,
            match_mode,
            case_sensitive,
            enabled: input.enabled.unwrap_or(true),
            hit_count: 0,
            source: input.source.unwrap_or(EntrySource::Manual),
            notes,
            created_at: now,
            updated_at: now,
        };

        guard.insert(0, entry.clone());
        let snapshot = guard.clone();
        drop(guard);
        self.persist_and_emit(&snapshot)?;
        Ok(entry)
    }

    pub fn update_entry(&self, input: UpdateCorrectionEntry) -> Result<CorrectionEntry> {
        let now = Utc::now().timestamp();
        let mut guard = self.entries.write().expect("dictionary RwLock poisoned");

        let pos = guard
            .iter()
            .position(|e| e.id == input.id)
            .ok_or_else(|| anyhow!("Dictionary entry '{}' not found", input.id))?;

        let mut candidate = guard[pos].clone();
        if let Some(wrong) = input.wrong {
            candidate.wrong = normalize_term(&wrong);
        }
        if let Some(correct) = input.correct {
            candidate.correct = normalize_term(&correct);
        }
        if let Some(mode) = input.match_mode {
            candidate.match_mode = mode;
        }
        if let Some(cs) = input.case_sensitive {
            candidate.case_sensitive = cs;
        }
        if let Some(enabled) = input.enabled {
            candidate.enabled = enabled;
        }
        if let Some(notes) = input.notes {
            candidate.notes = normalize_notes(Some(notes));
        }

        validate_pair(&candidate.wrong, &candidate.correct)?;
        validate_rule_pattern(&candidate.wrong, candidate.match_mode)?;
        candidate.updated_at = now;

        guard[pos] = candidate.clone();
        let snapshot = guard.clone();
        drop(guard);
        self.persist_and_emit(&snapshot)?;
        Ok(candidate)
    }

    pub fn delete_entry(&self, id: &str) -> Result<()> {
        let mut guard = self.entries.write().expect("dictionary RwLock poisoned");
        let before = guard.len();
        guard.retain(|e| e.id != id);
        if guard.len() == before {
            return Err(anyhow!("Dictionary entry '{}' not found", id));
        }
        let snapshot = guard.clone();
        drop(guard);
        self.persist_and_emit(&snapshot)?;
        Ok(())
    }

    pub fn export_json(&self) -> Result<String> {
        let guard = self.entries.read().expect("dictionary RwLock poisoned");
        let file = DictionaryFile {
            version: DICTIONARY_SCHEMA_VERSION,
            entries: guard.clone(),
        };
        Ok(serde_json::to_string_pretty(&file)?)
    }

    /// Imports entries from either a `DictionaryFile` JSON object (`{ version, entries }`)
    /// or a bare JSON array of `CorrectionEntry` / `NewCorrectionEntry` objects.
    pub fn import_json(&self, raw_json: &str) -> Result<DictionaryImportResult> {
        let trimmed = raw_json.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("Import JSON is empty"));
        }

        let incoming: Vec<NewCorrectionEntry> =
            if let Ok(file) = serde_json::from_str::<DictionaryFile>(trimmed) {
                file.entries
                    .into_iter()
                    .map(|e| NewCorrectionEntry {
                        wrong: e.wrong,
                        correct: e.correct,
                        match_mode: Some(e.match_mode),
                        case_sensitive: Some(e.case_sensitive),
                        enabled: Some(e.enabled),
                        source: Some(e.source),
                        notes: e.notes,
                    })
                    .collect()
            } else if let Ok(entries) = serde_json::from_str::<Vec<NewCorrectionEntry>>(trimmed) {
                entries
            } else {
                return Err(anyhow!(
                    "Invalid dictionary JSON format. Expected {{ \"entries\": [...] }} or [...]."
                ));
            };

        let mut added = 0usize;
        let mut updated = 0usize;
        let mut skipped = 0usize;
        let now = Utc::now().timestamp();

        let mut guard = self.entries.write().expect("dictionary RwLock poisoned");

        for item in incoming {
            let wrong = normalize_term(&item.wrong);
            let correct = normalize_term(&item.correct);
            if validate_pair(&wrong, &correct).is_err() {
                skipped += 1;
                continue;
            }
            let match_mode = item
                .match_mode
                .unwrap_or_else(|| default_match_mode(&wrong));
            let case_sensitive = item.case_sensitive.unwrap_or(false);
            if validate_rule_pattern(&wrong, match_mode).is_err() {
                skipped += 1;
                continue;
            }
            let notes = normalize_notes(item.notes);

            if let Some(existing) = guard.iter_mut().find(|e| {
                e.match_mode == match_mode
                    && e.case_sensitive == case_sensitive
                    && e.wrong.to_lowercase() == wrong.to_lowercase()
            }) {
                if existing.correct == correct
                    && existing.enabled == item.enabled.unwrap_or(existing.enabled)
                    && (notes.is_none() || existing.notes == notes)
                {
                    skipped += 1;
                } else {
                    existing.wrong = wrong;
                    existing.correct = correct;
                    existing.enabled = item.enabled.unwrap_or(existing.enabled);
                    if notes.is_some() {
                        existing.notes = notes;
                    }
                    existing.updated_at = now;
                    updated += 1;
                }
            } else {
                guard.push(CorrectionEntry {
                    id: generate_entry_id(now),
                    wrong,
                    correct,
                    match_mode,
                    case_sensitive,
                    enabled: item.enabled.unwrap_or(true),
                    hit_count: 0,
                    source: item.source.unwrap_or(EntrySource::Manual),
                    notes,
                    created_at: now,
                    updated_at: now,
                });
                added += 1;
            }
        }

        let snapshot = guard.clone();
        drop(guard);
        self.persist_and_emit(&snapshot)?;

        Ok(DictionaryImportResult {
            added,
            updated,
            skipped,
            entries: snapshot,
        })
    }

    /// Applies enabled dictionary rules to `text` in deterministic priority order:
    /// 1. `Exact` (longest `wrong` first)
    /// 2. `Regex` (longest pattern first)
    /// 3. `JamoFuzzy` (longest `wrong` first)
    ///
    /// Matched replacements are locked for the remainder of the pass so shorter
    /// or fuzzy rules cannot accidentally re-rewrite an already-corrected span.
    pub fn apply_corrections(&self, text: &str) -> String {
        if text.trim().is_empty() {
            return text.to_string();
        }

        let mut rules: Vec<CorrectionEntry> = {
            let guard = self.entries.read().expect("dictionary RwLock poisoned");
            guard.iter().filter(|e| e.enabled).cloned().collect()
        };

        if rules.is_empty() {
            return text.to_string();
        }

        rules.sort_by(|a, b| {
            mode_priority(a.match_mode)
                .cmp(&mode_priority(b.match_mode))
                .then_with(|| b.wrong.chars().count().cmp(&a.wrong.chars().count()))
        });

        let (output, traces) = apply_rules_to_text_traced(text, &rules);

        if !traces.is_empty() {
            let hit_counts: HashMap<String, u64> =
                traces.into_iter().map(|t| (t.rule_id, t.hits)).collect();
            self.record_hits(&hit_counts);
        }

        output
    }

    /// Runs enabled dictionary rules on `text` without recording hit counts,
    /// returning both the resulting text and the exact list of rules that fired.
    pub fn preview_corrections(&self, text: &str) -> DictionaryPreviewResult {
        if text.trim().is_empty() {
            return DictionaryPreviewResult {
                input: text.to_string(),
                output: text.to_string(),
                applied_rules: Vec::new(),
            };
        }

        let mut rules: Vec<CorrectionEntry> = {
            let guard = self.entries.read().expect("dictionary RwLock poisoned");
            guard.iter().filter(|e| e.enabled).cloned().collect()
        };

        if rules.is_empty() {
            return DictionaryPreviewResult {
                input: text.to_string(),
                output: text.to_string(),
                applied_rules: Vec::new(),
            };
        }

        rules.sort_by(|a, b| {
            mode_priority(a.match_mode)
                .cmp(&mode_priority(b.match_mode))
                .then_with(|| b.wrong.chars().count().cmp(&a.wrong.chars().count()))
        });

        let (output, applied_rules) = apply_rules_to_text_traced(text, &rules);
        DictionaryPreviewResult {
            input: text.to_string(),
            output,
            applied_rules,
        }
    }

    /// Extracts candidate `(wrong -> correct)` replacement pairs from a manual
    /// edit diff (`before -> after`) so users can register them in one click.
    pub fn extract_candidates(&self, before: &str, after: &str) -> Vec<CorrectionCandidate> {
        let guard = self.entries.read().expect("dictionary RwLock poisoned");
        extract_correction_candidates(before, after, &guard)
    }

    /// Extracts calibration candidates from `(spoken_text -> expected_text)`,
    /// filtering out replacements that active dictionary rules already resolved
    /// identically in `expected_text` so users only see newly edited fixes.
    pub fn extract_calibration_candidates(
        &self,
        spoken_text: &str,
        expected_text: &str,
    ) -> Vec<CorrectionCandidate> {
        let raw_cands = self.extract_candidates(spoken_text, expected_text);
        if raw_cands.is_empty() {
            return raw_cands;
        }
        let preview = self.preview_corrections(spoken_text);
        if preview.applied_rules.is_empty() || preview.output == spoken_text {
            return raw_cands;
        }
        let post_cands = self.extract_candidates(&preview.output, expected_text);
        if post_cands.is_empty() {
            return Vec::new();
        }

        let guard = self.entries.read().expect("dictionary RwLock poisoned");
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();

        for post in post_cands {
            let post_w_lower = post.wrong.to_lowercase();
            let post_c_lower = post.correct.to_lowercase();

            // Skip if an active rule misfired (`rule.wrong -> post.wrong`) and the user
            // simply reverted `post.wrong` back to `rule.wrong`.
            if preview.applied_rules.iter().any(|r| {
                r.correct.to_lowercase() == post_w_lower && r.wrong.to_lowercase() == post_c_lower
            }) {
                continue;
            }

            // Pick the sharper (shorter) hunk between `post` and any matching `raw_cand`:
            // - If a rule already fixed an adjacent token, `post` is shorter.
            // - If a rule misfired on an adjacent unchanged token (or replaced with a wrong value),
            //   `raw` has the sharper or original `wrong` term.
            let raw_match = raw_cands.iter().find(|r| {
                let rc = r.correct.to_lowercase();
                rc == post_c_lower || rc.contains(&post_c_lower) || post_c_lower.contains(&rc)
            });

            let (chosen_wrong, chosen_correct) = match raw_match {
                Some(raw) if raw.correct.chars().count() <= post.correct.chars().count() => {
                    (raw.wrong.clone(), raw.correct.clone())
                }
                _ => (post.wrong.clone(), post.correct.clone()),
            };

            if chosen_wrong == chosen_correct {
                continue;
            }
            let key = (chosen_wrong.to_lowercase(), chosen_correct.to_lowercase());
            if !seen.insert(key) {
                continue;
            }
            let already = guard.iter().any(|e| {
                e.wrong.to_lowercase() == chosen_wrong.to_lowercase()
                    && e.correct.to_lowercase() == chosen_correct.to_lowercase()
            });
            out.push(CorrectionCandidate {
                suggested_mode: default_match_mode(&chosen_wrong),
                wrong: chosen_wrong,
                correct: chosen_correct,
                already_in_dictionary: already,
            });
        }

        out
    }

    /// Selects the top-`limit` enabled dictionary entries most relevant to `text`
    /// using exact/substring checks and Hangul Jamo similarity (comparing against
    /// both `wrong` and `correct` terms), plus `hit_count` tie-breaking.
    pub fn relevant_entries_for_text(&self, text: &str, limit: usize) -> Vec<CorrectionEntry> {
        if limit == 0 || text.trim().is_empty() {
            return Vec::new();
        }
        let guard = self.entries.read().expect("dictionary RwLock poisoned");
        select_relevant_entries(text, &guard, limit)
    }

    pub fn list_review_candidates(
        &self,
        status_filter: Option<CandidateStatus>,
    ) -> Vec<ReviewCandidate> {
        let guard = self
            .review_queue
            .read()
            .expect("review queue RwLock poisoned");
        let mut out: Vec<ReviewCandidate> = guard
            .iter()
            .filter(|c| status_filter.map_or(true, |s| c.status == s))
            .cloned()
            .collect();
        out.sort_by(|a, b| {
            b.occurrence_count
                .cmp(&a.occurrence_count)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });
        out
    }

    pub fn enqueue_review_candidates(
        &self,
        items: Vec<NewReviewCandidate>,
    ) -> Result<(usize, usize)> {
        if items.is_empty() {
            return Ok((0, 0));
        }

        let dict_guard = self.entries.read().expect("dictionary RwLock poisoned");
        let existing_dict_pairs: Vec<(String, String)> = dict_guard
            .iter()
            .map(|e| (e.wrong.to_lowercase(), e.correct.to_lowercase()))
            .collect();
        drop(dict_guard);

        let now = Utc::now().timestamp();
        let mut queue_guard = self
            .review_queue
            .write()
            .expect("review queue RwLock poisoned");

        let mut queued = 0usize;
        let mut skipped = 0usize;

        for item in items {
            let wrong = normalize_term(&item.wrong);
            let correct = normalize_term(&item.correct);
            if validate_pair(&wrong, &correct).is_err() || wrong == correct {
                skipped += 1;
                continue;
            }
            let suggested_mode = item
                .suggested_mode
                .unwrap_or_else(|| default_match_mode(&wrong));
            if validate_rule_pattern(&wrong, suggested_mode).is_err() {
                skipped += 1;
                continue;
            }

            let wrong_lower = wrong.to_lowercase();
            let correct_lower = correct.to_lowercase();

            if existing_dict_pairs
                .iter()
                .any(|(w, c)| w == &wrong_lower && c == &correct_lower)
            {
                skipped += 1;
                continue;
            }

            if queue_guard.iter().any(|c| {
                c.status == CandidateStatus::Ignored
                    && c.wrong.to_lowercase() == wrong_lower
                    && c.correct.to_lowercase() == correct_lower
            }) {
                skipped += 1;
                continue;
            }

            let confidence = item.confidence.unwrap_or(CandidateConfidence::Medium);
            let category = item.category.unwrap_or(CandidateCategory::Typo);
            let reason = normalize_notes(item.reason);
            let sample_before = normalize_notes(item.sample_before);
            let sample_after = normalize_notes(item.sample_after);

            if let Some(existing) = queue_guard.iter_mut().find(|c| {
                c.status == CandidateStatus::Pending
                    && c.wrong.to_lowercase() == wrong_lower
                    && c.correct.to_lowercase() == correct_lower
            }) {
                existing.occurrence_count = existing.occurrence_count.saturating_add(1);
                if confidence_rank(confidence) >= confidence_rank(existing.confidence) {
                    existing.confidence = confidence;
                }
                existing.category = category;
                if reason.is_some() {
                    existing.reason = reason;
                }
                if sample_before.is_some() {
                    existing.sample_before = sample_before;
                }
                if sample_after.is_some() {
                    existing.sample_after = sample_after;
                }
                existing.updated_at = now;
                queued += 1;
            } else {
                queue_guard.insert(
                    0,
                    ReviewCandidate {
                        id: generate_review_id(now),
                        wrong,
                        correct,
                        suggested_mode,
                        confidence,
                        category,
                        reason,
                        sample_before,
                        sample_after,
                        occurrence_count: 1,
                        status: CandidateStatus::Pending,
                        created_at: now,
                        updated_at: now,
                    },
                );
                queued += 1;
            }
        }

        let snapshot = queue_guard.clone();
        drop(queue_guard);
        self.persist_review_and_emit(&snapshot)?;
        Ok((queued, skipped))
    }

    pub fn resolve_review_candidate(
        &self,
        id: &str,
        action: ReviewCandidateAction,
        wrong: Option<String>,
        correct: Option<String>,
        match_mode: Option<MatchMode>,
        notes: Option<String>,
    ) -> Result<ResolveReviewCandidateResult> {
        let now = Utc::now().timestamp();
        let mut queue_guard = self
            .review_queue
            .write()
            .expect("review queue RwLock poisoned");
        let pos = queue_guard
            .iter()
            .position(|c| c.id == id)
            .ok_or_else(|| anyhow!("Review candidate '{}' not found", id))?;

        let mut cand = queue_guard[pos].clone();
        if action == ReviewCandidateAction::Ignore {
            cand.status = CandidateStatus::Ignored;
            cand.updated_at = now;
            queue_guard[pos] = cand.clone();
            let snapshot = queue_guard.clone();
            drop(queue_guard);
            self.persist_review_and_emit(&snapshot)?;
            return Ok(ResolveReviewCandidateResult {
                candidate: cand,
                entry: None,
            });
        }

        let final_wrong = wrong.unwrap_or_else(|| cand.wrong.clone());
        let final_correct = correct.unwrap_or_else(|| cand.correct.clone());
        let final_mode = match_mode.unwrap_or(cand.suggested_mode);
        let final_notes = notes.or_else(|| cand.reason.clone());

        drop(queue_guard);
        let entry = self.add_entry(NewCorrectionEntry {
            wrong: final_wrong,
            correct: final_correct,
            match_mode: Some(final_mode),
            case_sensitive: None,
            enabled: Some(true),
            source: Some(EntrySource::AiReview),
            notes: final_notes,
        })?;

        let mut queue_guard = self
            .review_queue
            .write()
            .expect("review queue RwLock poisoned");
        if let Some(slot) = queue_guard.iter_mut().find(|c| c.id == id) {
            slot.wrong = entry.wrong.clone();
            slot.correct = entry.correct.clone();
            slot.suggested_mode = entry.match_mode;
            slot.status = CandidateStatus::Approved;
            slot.updated_at = now;
            cand = slot.clone();
        }
        let snapshot = queue_guard.clone();
        drop(queue_guard);
        self.persist_review_and_emit(&snapshot)?;

        Ok(ResolveReviewCandidateResult {
            candidate: cand,
            entry: Some(entry),
        })
    }

    pub fn replace_entries_from_server(
        &self,
        mut server_entries: Vec<CorrectionEntry>,
    ) -> Result<Vec<CorrectionEntry>> {
        let mut guard = self.entries.write().expect("dictionary RwLock poisoned");
        for srv in server_entries.iter_mut() {
            if let Some(local) = guard.iter().find(|l| {
                l.id == srv.id
                    || (l.wrong.eq_ignore_ascii_case(&srv.wrong)
                        && l.wrong.to_lowercase() == srv.wrong.to_lowercase()
                        && l.correct == srv.correct)
            }) {
                srv.hit_count = srv.hit_count.max(local.hit_count);
            }
        }
        *guard = server_entries.clone();
        let snapshot = guard.clone();
        drop(guard);
        self.persist_and_emit(&snapshot)?;
        Ok(snapshot)
    }

    fn persist_review_and_emit(&self, candidates: &[ReviewCandidate]) -> Result<()> {
        save_review_queue_to_path(&self.review_path, candidates)?;
        if let Some(app) = &self.app_handle {
            let pending: Vec<ReviewCandidate> = candidates
                .iter()
                .filter(|c| c.status == CandidateStatus::Pending)
                .cloned()
                .collect();
            if let Err(e) = (ReviewQueueUpdatePayload::Changed {
                candidates: pending,
            })
            .emit(app)
            {
                error!("Failed to emit review-queue-updated event: {}", e);
            }
        }
        Ok(())
    }

    fn record_hits(&self, hit_counts: &HashMap<String, u64>) {
        let snapshot = {
            let mut guard = self.entries.write().expect("dictionary RwLock poisoned");
            let mut changed = false;
            for entry in guard.iter_mut() {
                if let Some(&hits) = hit_counts.get(&entry.id) {
                    if hits > 0 {
                        entry.hit_count = entry.hit_count.saturating_add(hits);
                        changed = true;
                    }
                }
            }
            if !changed {
                return;
            }
            guard.clone()
        };

        if let Err(e) = self.persist_and_emit(&snapshot) {
            warn!("Failed to persist dictionary hit counts: {}", e);
        }
    }

    fn persist_and_emit(&self, entries: &[CorrectionEntry]) -> Result<()> {
        save_entries_to_path(&self.file_path, entries)?;
        if let Some(app) = &self.app_handle {
            if let Err(e) = (DictionaryUpdatePayload::Changed {
                entries: entries.to_vec(),
            })
            .emit(app)
            {
                error!("Failed to emit dictionary-updated event: {}", e);
            }
        }
        Ok(())
    }
}

fn mode_priority(mode: MatchMode) -> u8 {
    match mode {
        MatchMode::Exact => 0,
        MatchMode::Regex => 1,
        MatchMode::JamoFuzzy => 2,
    }
}

fn default_match_mode(wrong: &str) -> MatchMode {
    if is_safe_for_jamo_fuzzy(wrong) {
        MatchMode::JamoFuzzy
    } else {
        MatchMode::Exact
    }
}

fn normalize_term(term: &str) -> String {
    term.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_notes(notes: Option<String>) -> Option<String> {
    notes.and_then(|n| {
        let trimmed = n.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    })
}

fn validate_pair(wrong: &str, correct: &str) -> Result<()> {
    if wrong.is_empty() {
        return Err(anyhow!("Misrecognized term cannot be empty"));
    }
    if correct.is_empty() {
        return Err(anyhow!("Replacement term cannot be empty"));
    }
    if wrong == correct {
        return Err(anyhow!(
            "Misrecognized and replacement terms cannot be identical"
        ));
    }
    if wrong.chars().count() > 120 || correct.chars().count() > 120 {
        return Err(anyhow!("Term length must be 120 characters or fewer"));
    }
    Ok(())
}

fn validate_rule_pattern(wrong: &str, mode: MatchMode) -> Result<()> {
    if mode == MatchMode::Regex {
        Regex::new(wrong).map_err(|e| anyhow!("Invalid regex '{}': {}", wrong, e))?;
    }
    Ok(())
}

fn generate_entry_id(now_ts: i64) -> String {
    let seq = NEXT_ENTRY_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("dict_{now_ts}_{seq}")
}

fn generate_review_id(now_ts: i64) -> String {
    let seq = NEXT_ENTRY_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("rev_{now_ts}_{seq}")
}

fn confidence_rank(c: CandidateConfidence) -> u8 {
    match c {
        CandidateConfidence::High => 3,
        CandidateConfidence::Medium => 2,
        CandidateConfidence::Low => 1,
    }
}

fn load_review_queue_from_path(path: &PathBuf) -> Result<Vec<ReviewCandidate>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(Vec::new());
    }
    let parsed: ReviewQueueFile =
        serde_json::from_str(&content).map_err(|e| anyhow!("Failed to parse {:?}: {}", path, e))?;
    Ok(parsed.candidates)
}

fn save_review_queue_to_path(path: &PathBuf, candidates: &[ReviewCandidate]) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent)?;
        }
    }
    let payload = ReviewQueueFile {
        version: DICTIONARY_SCHEMA_VERSION,
        candidates: candidates.to_vec(),
    };
    let json = serde_json::to_string_pretty(&payload)?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json)?;
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn load_entries_from_path(path: &PathBuf) -> Result<Vec<CorrectionEntry>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(Vec::new());
    }
    let parsed: DictionaryFile =
        serde_json::from_str(&content).map_err(|e| anyhow!("Failed to parse {:?}: {}", path, e))?;
    Ok(parsed.entries)
}

fn save_entries_to_path(path: &PathBuf, entries: &[CorrectionEntry]) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent)?;
        }
    }
    let payload = DictionaryFile {
        version: DICTIONARY_SCHEMA_VERSION,
        entries: entries.to_vec(),
    };
    let json = serde_json::to_string_pretty(&payload)?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json)?;
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn replace_regex_segmented(
    segment: &str,
    pattern: &str,
    correct: &str,
) -> (Vec<(bool, String)>, u64) {
    let Ok(regex) = Regex::new(pattern) else {
        return (vec![(false, segment.to_string())], 0);
    };

    let mut out: Vec<(bool, String)> = Vec::new();
    let mut hits = 0u64;
    let mut last_byte = 0usize;

    for captures in regex.captures_iter(segment) {
        let Some(matched) = captures.get(0) else {
            continue;
        };
        // Guard against zero-length matches causing empty splits.
        if matched.start() == matched.end() {
            continue;
        }
        if matched.start() > last_byte {
            out.push((false, segment[last_byte..matched.start()].to_string()));
        }
        let mut expanded = String::new();
        captures.expand(correct, &mut expanded);
        if expanded != matched.as_str() {
            hits += 1;
        }
        out.push((true, expanded));
        last_byte = matched.end();
    }

    if out.is_empty() {
        return (vec![(false, segment.to_string())], 0);
    }
    if last_byte < segment.len() {
        out.push((false, segment[last_byte..].to_string()));
    }
    (out, hits)
}

pub(crate) fn apply_rules_to_text_traced(
    text: &str,
    rules: &[CorrectionEntry],
) -> (String, Vec<DictionaryMatchTrace>) {
    let mut segments = vec![TextSegment::Raw(text.to_string())];
    let mut traces: Vec<DictionaryMatchTrace> = Vec::new();

    for rule in rules {
        if !rule.enabled {
            continue;
        }
        let mut next_segments: Vec<TextSegment> = Vec::with_capacity(segments.len());
        let mut rule_hits = 0u64;

        for seg in segments {
            match seg {
                TextSegment::Locked(s) => next_segments.push(TextSegment::Locked(s)),
                TextSegment::Raw(raw) => {
                    let (pieces, hits) = match rule.match_mode {
                        MatchMode::Exact => replace_exact_segmented(
                            &raw,
                            &rule.wrong,
                            &rule.correct,
                            rule.case_sensitive,
                        ),
                        MatchMode::Regex => {
                            replace_regex_segmented(&raw, &rule.wrong, &rule.correct)
                        }
                        MatchMode::JamoFuzzy => {
                            // Try exact substring first (handles multi-word phrases with particles),
                            // then fall back to Jamo fuzzy on remaining raw spans.
                            let (exact_pieces, exact_hits) = replace_exact_segmented(
                                &raw,
                                &rule.wrong,
                                &rule.correct,
                                rule.case_sensitive,
                            );
                            let mut combined = Vec::new();
                            let mut total_hits = exact_hits;
                            for (locked, sub) in exact_pieces {
                                if locked {
                                    combined.push((true, sub));
                                } else {
                                    let (fuzzy_pieces, fuzzy_hits) = replace_jamo_fuzzy_segmented(
                                        &sub,
                                        &rule.wrong,
                                        &rule.correct,
                                        DEFAULT_JAMO_THRESHOLD,
                                    );
                                    total_hits += fuzzy_hits;
                                    combined.extend(fuzzy_pieces);
                                }
                            }
                            (combined, total_hits)
                        }
                    };

                    rule_hits += hits;
                    for (locked, piece) in pieces {
                        if piece.is_empty() {
                            continue;
                        }
                        if locked {
                            next_segments.push(TextSegment::Locked(piece));
                        } else {
                            next_segments.push(TextSegment::Raw(piece));
                        }
                    }
                }
            }
        }

        if rule_hits > 0 {
            traces.push(DictionaryMatchTrace {
                rule_id: rule.id.clone(),
                wrong: rule.wrong.clone(),
                correct: rule.correct.clone(),
                match_mode: rule.match_mode,
                hits: rule_hits,
            });
        }
        segments = next_segments;
    }

    let result = segments
        .into_iter()
        .map(|seg| match seg {
            TextSegment::Raw(s) | TextSegment::Locked(s) => s,
        })
        .collect::<Vec<_>>()
        .join("");

    (result, traces)
}

/// Token-level LCS diff that extracts localized `(wrong -> correct)` replacement
/// candidates, automatically stripping shared trailing Korean particles and
/// outer punctuation.
pub fn extract_correction_candidates(
    before: &str,
    after: &str,
    existing_entries: &[CorrectionEntry],
) -> Vec<CorrectionCandidate> {
    let before_tokens: Vec<&str> = before.split_whitespace().collect();
    let after_tokens: Vec<&str> = after.split_whitespace().collect();
    if before_tokens.is_empty() || after_tokens.is_empty() {
        return Vec::new();
    }

    let m = before_tokens.len();
    let n = after_tokens.len();
    // Guard against huge quadratic DP on very long transcripts.
    if m * n > 250_000 {
        return Vec::new();
    }

    // Standard LCS table on raw whitespace tokens
    let mut dp = vec![vec![0usize; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i][j] = if before_tokens[i] == after_tokens[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }

    // Collect aligned anchor pairs (i, j)
    let mut anchors: Vec<(usize, usize)> = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < m && j < n {
        if before_tokens[i] == after_tokens[j] {
            anchors.push((i, j));
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    anchors.push((m, n));

    let mut candidates: Vec<CorrectionCandidate> = Vec::new();
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    let (mut prev_i, mut prev_j) = (0usize, 0usize);

    for (anc_i, anc_j) in anchors {
        let len_a = anc_i - prev_i;
        let len_b = anc_j - prev_j;
        if len_a > 0 && len_b > 0 && len_a <= 5 && len_b <= 5 {
            if let Some((wrong, correct)) =
                normalize_diff_hunk(&before_tokens[prev_i..anc_i], &after_tokens[prev_j..anc_j])
            {
                let key = (wrong.to_lowercase(), correct.to_lowercase());
                if seen.insert(key) {
                    let already = existing_entries.iter().any(|e| {
                        e.wrong.to_lowercase() == wrong.to_lowercase()
                            && e.correct.to_lowercase() == correct.to_lowercase()
                    });
                    candidates.push(CorrectionCandidate {
                        suggested_mode: default_match_mode(&wrong),
                        wrong,
                        correct,
                        already_in_dictionary: already,
                    });
                }
            }
        }
        prev_i = anc_i + 1;
        prev_j = anc_j + 1;
    }

    candidates
}

fn strip_outer_punct(s: &str) -> &str {
    s.trim_matches(|c: char| !c.is_alphanumeric())
}

fn normalize_diff_hunk(a: &[&str], b: &[&str]) -> Option<(String, String)> {
    let mut wrong = strip_outer_punct(&a.join(" ")).to_string();
    let mut correct = strip_outer_punct(&b.join(" ")).to_string();

    if wrong.is_empty() || correct.is_empty() || wrong == correct {
        return None;
    }

    // If the trailing token of both sides ends with the same Korean particle
    // (e.g. "우타가" vs "오타가", or "구글 디마인드가" vs "Google DeepMind가"),
    // strip the shared particle so the learned rule stays clean and reusable.
    if let (Some(last_a), Some(last_b)) = (
        wrong.split_whitespace().last(),
        correct.split_whitespace().last(),
    ) {
        let (stem_a, part_a) = split_korean_particle(last_a);
        let (stem_b, part_b) = split_korean_particle(last_b);
        if !part_a.is_empty() && part_a == part_b && !stem_a.is_empty() && !stem_b.is_empty() {
            if let (Some(w_stripped), Some(c_stripped)) =
                (wrong.strip_suffix(part_a), correct.strip_suffix(part_b))
            {
                wrong = w_stripped.trim().to_string();
                correct = c_stripped.trim().to_string();
            }
        }
    }

    if wrong.is_empty()
        || correct.is_empty()
        || wrong == correct
        || wrong.chars().count() > 80
        || correct.chars().count() > 80
    {
        return None;
    }

    Some((wrong, correct))
}

/// Selects up to `limit` enabled dictionary entries most relevant to `text` for
/// dynamic LLM post-process glossary injection.
pub fn select_relevant_entries(
    text: &str,
    entries: &[CorrectionEntry],
    limit: usize,
) -> Vec<CorrectionEntry> {
    if limit == 0 || text.trim().is_empty() || entries.is_empty() {
        return Vec::new();
    }

    let text_lower = text.to_lowercase();
    let raw_tokens: Vec<&str> = text
        .split_whitespace()
        .map(strip_outer_punct)
        .filter(|t| !t.is_empty())
        .collect();

    // Precompute Jamo unit sequences for 1..=3 token windows (plus stem without Korean particle).
    let mut text_unit_windows: Vec<Vec<char>> = Vec::new();
    for i in 0..raw_tokens.len() {
        for n in 1..=3 {
            if i + n > raw_tokens.len() {
                break;
            }
            let joined = raw_tokens[i..i + n].join(" ");
            let units = decompose_to_jamo_units(&joined);
            if !units.is_empty() {
                text_unit_windows.push(units);
            }
            if n == 1 {
                let (stem, part) = split_korean_particle(raw_tokens[i]);
                if !part.is_empty() && !stem.is_empty() {
                    let stem_units = decompose_to_jamo_units(stem);
                    if !stem_units.is_empty() {
                        text_unit_windows.push(stem_units);
                    }
                }
            }
        }
    }

    let mut scored: Vec<(f64, &CorrectionEntry)> = Vec::new();
    for entry in entries.iter().filter(|e| e.enabled) {
        let mut score = 0.0f64;

        if entry.match_mode != MatchMode::Regex {
            let wrong_lower = entry.wrong.to_lowercase();
            let correct_lower = entry.correct.to_lowercase();
            if text_lower.contains(&wrong_lower) || text_lower.contains(&correct_lower) {
                score = 3.0;
            } else if !text_unit_windows.is_empty() {
                let wrong_units = decompose_to_jamo_units(&entry.wrong);
                let correct_units = decompose_to_jamo_units(&entry.correct);
                let mut best_dist = f64::MAX;

                for win in &text_unit_windows {
                    if wrong_units.len() >= 2 {
                        let d = jamo_normalized_distance(win, &wrong_units);
                        if d < best_dist {
                            best_dist = d;
                        }
                    }
                    if correct_units.len() >= 2 {
                        let d = jamo_normalized_distance(win, &correct_units);
                        if d < best_dist {
                            best_dist = d;
                        }
                    }
                }

                if best_dist <= 0.40 {
                    score = 1.0 + (1.0 - best_dist);
                }
            }
        }

        if score > 0.0 {
            score += (entry.hit_count as f64).ln_1p() * 0.05;
            scored.push((score, entry));
        }
    }

    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.hit_count.cmp(&a.1.hit_count))
    });

    scored
        .into_iter()
        .take(limit)
        .map(|(_, e)| e.clone())
        .collect()
}

/// Filters `custom_words` to terms relevant to `text` (exact substring or Jamo/ASCII similarity).
pub fn select_relevant_custom_words(
    text: &str,
    custom_words: &[String],
    limit: usize,
) -> Vec<String> {
    if limit == 0 || text.trim().is_empty() || custom_words.is_empty() {
        return Vec::new();
    }
    let text_lower = text.to_lowercase();
    let tokens: Vec<Vec<char>> = text
        .split_whitespace()
        .map(strip_outer_punct)
        .filter(|t| !t.is_empty())
        .map(|t| decompose_to_jamo_units(split_korean_particle(t).0))
        .filter(|u| !u.is_empty())
        .collect();

    let mut matched: Vec<(f64, String)> = Vec::new();
    for word in custom_words {
        let trimmed = word.trim();
        if trimmed.is_empty() {
            continue;
        }
        if text_lower.contains(&trimmed.to_lowercase()) {
            matched.push((2.0, trimmed.to_string()));
            continue;
        }
        let word_units = decompose_to_jamo_units(trimmed);
        if word_units.len() < 2 {
            continue;
        }
        let best_dist = tokens
            .iter()
            .map(|t| jamo_normalized_distance(t, &word_units))
            .fold(f64::MAX, f64::min);
        if best_dist <= 0.35 {
            matched.push((1.0 - best_dist, trimmed.to_string()));
        }
    }

    matched.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    matched.into_iter().take(limit).map(|(_, w)| w).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dict_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("handy_dict_test_{name}_{nanos}.json"))
    }

    #[test]
    fn add_apply_persist_and_track_hits() {
        let path = temp_dict_path("persist");
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        let e1 = mgr
            .add_entry(NewCorrectionEntry {
                wrong: "우타".to_string(),
                correct: "오타".to_string(),
                match_mode: None,
                case_sensitive: None,
                enabled: None,
                source: None,
                notes: Some("자주 틀리는 단어".to_string()),
            })
            .unwrap();
        assert_eq!(e1.match_mode, MatchMode::Exact);

        let e2 = mgr
            .add_entry(NewCorrectionEntry {
                wrong: "구글 디마인드".to_string(),
                correct: "Google DeepMind".to_string(),
                match_mode: Some(MatchMode::Exact),
                case_sensitive: None,
                enabled: None,
                source: None,
                notes: None,
            })
            .unwrap();

        let corrected = mgr.apply_corrections("구글 디마인드에서 우타가 나왔다.");
        assert_eq!(corrected, "Google DeepMind에서 오타가 나왔다.");

        // Reload from disk to verify persistence and hit counts
        let reloaded = DictionaryManager::new_for_test(path.clone()).unwrap();
        let entries = reloaded.list_entries();
        assert_eq!(entries.len(), 2);
        let reloaded_e1 = entries.iter().find(|e| e.id == e1.id).unwrap();
        let reloaded_e2 = entries.iter().find(|e| e.id == e2.id).unwrap();
        assert_eq!(reloaded_e1.hit_count, 1);
        assert_eq!(reloaded_e2.hit_count, 1);

        let _ = fs::remove_file(path);
    }

    #[test]
    fn longest_exact_rule_wins_and_locks_span() {
        let path = temp_dict_path("priority");
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        mgr.add_entry(NewCorrectionEntry {
            wrong: "디마인드".to_string(),
            correct: "D-Mind".to_string(),
            match_mode: Some(MatchMode::Exact),
            case_sensitive: None,
            enabled: None,
            source: None,
            notes: None,
        })
        .unwrap();

        mgr.add_entry(NewCorrectionEntry {
            wrong: "구글 디마인드".to_string(),
            correct: "Google DeepMind".to_string(),
            match_mode: Some(MatchMode::Exact),
            case_sensitive: None,
            enabled: None,
            source: None,
            notes: None,
        })
        .unwrap();

        assert_eq!(
            mgr.apply_corrections("구글 디마인드 발표"),
            "Google DeepMind 발표"
        );

        let _ = fs::remove_file(path);
    }

    #[test]
    fn regex_and_disabled_rules_behave_correctly() {
        let path = temp_dict_path("regex");
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        let entry = mgr
            .add_entry(NewCorrectionEntry {
                wrong: r"지피티\s*(\d+)".to_string(),
                correct: "GPT-$1".to_string(),
                match_mode: Some(MatchMode::Regex),
                case_sensitive: None,
                enabled: None,
                source: None,
                notes: None,
            })
            .unwrap();

        assert_eq!(mgr.apply_corrections("지피티 4 모델"), "GPT-4 모델");

        mgr.update_entry(UpdateCorrectionEntry {
            id: entry.id,
            wrong: None,
            correct: None,
            match_mode: None,
            case_sensitive: None,
            enabled: Some(false),
            notes: None,
        })
        .unwrap();

        assert_eq!(mgr.apply_corrections("지피티 4 모델"), "지피티 4 모델");

        let _ = fs::remove_file(path);
    }

    #[test]
    fn import_and_export_roundtrip() {
        let path = temp_dict_path("import_export");
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        let raw = r#"[
          { "wrong": "핸디투", "correct": "Handy2" },
          { "wrong": "클로드", "correct": "Claude", "match_mode": "exact" }
        ]"#;
        let res = mgr.import_json(raw).unwrap();
        assert_eq!(res.added, 2);
        assert_eq!(res.skipped, 0);

        let exported = mgr.export_json().unwrap();
        assert!(exported.contains("Handy2"));
        assert!(exported.contains("Claude"));

        let res2 = mgr.import_json(&exported).unwrap();
        assert_eq!(res2.added, 0);
        assert_eq!(res2.skipped, 2);

        let _ = fs::remove_file(path);
    }

    #[test]
    fn extracts_diff_candidates_with_korean_particle_stripping() {
        let path = temp_dict_path("diff_candidates");
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        let candidates = mgr.extract_candidates(
            "오늘 구글 디 마인드에서 우타가 많네.",
            "오늘 Google DeepMind에서 오타가 많네.",
        );
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].wrong, "구글 디 마인드에서 우타");
        assert_eq!(candidates[0].correct, "Google DeepMind에서 오타");

        let separated = mgr.extract_candidates(
            "오늘 우타가 있어서 구글 디 마인드를 고쳤다.",
            "오늘 오타가 있어서 Google DeepMind를 고쳤다.",
        );
        assert_eq!(separated.len(), 2);
        assert_eq!(separated[0].wrong, "우타");
        assert_eq!(separated[0].correct, "오타");
        assert_eq!(separated[1].wrong, "구글 디 마인드");
        assert_eq!(separated[1].correct, "Google DeepMind");

        let _ = fs::remove_file(path);
    }

    #[test]
    fn selects_only_relevant_dictionary_entries_for_text() {
        let path = temp_dict_path("rag_select");
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        mgr.add_entry(NewCorrectionEntry {
            wrong: "클로드".to_string(),
            correct: "Claude".to_string(),
            match_mode: Some(MatchMode::JamoFuzzy),
            case_sensitive: None,
            enabled: None,
            source: None,
            notes: Some("AI assistant".to_string()),
        })
        .unwrap();

        mgr.add_entry(NewCorrectionEntry {
            wrong: "안티그래비티".to_string(),
            correct: "Antigravity".to_string(),
            match_mode: Some(MatchMode::JamoFuzzy),
            case_sensitive: None,
            enabled: None,
            source: None,
            notes: None,
        })
        .unwrap();

        mgr.add_entry(NewCorrectionEntry {
            wrong: "쿠버네티스".to_string(),
            correct: "Kubernetes".to_string(),
            match_mode: Some(MatchMode::Exact),
            case_sensitive: None,
            enabled: None,
            source: None,
            notes: None,
        })
        .unwrap();

        let relevant = mgr.relevant_entries_for_text("끌로드한테 코드 리뷰를 부탁했다.", 5);
        assert_eq!(relevant.len(), 1);
        assert_eq!(relevant[0].correct, "Claude");

        let preview = mgr.preview_corrections("안티그레비티에서 끌로드한테 물어봤다.");
        assert_eq!(preview.output, "Antigravity에서 Claude한테 물어봤다.");
        assert_eq!(preview.applied_rules.len(), 2);
        // Preview must not increment persisted hit counts
        assert!(mgr.list_entries().iter().all(|e| e.hit_count == 0));

        // Calibration extraction skips already-fixed Antigravity, keeps only new 오피디언 -> 옵시디언
        let cal_cands = mgr.extract_calibration_candidates(
            "안티그레비티에서 오피디언을 열었다.",
            "Antigravity에서 옵시디언을 열었다.",
        );
        assert_eq!(cal_cands.len(), 1);
        assert_eq!(cal_cands[0].wrong, "오피디언");
        assert_eq!(cal_cands[0].correct, "옵시디언");

        // Calibration extraction ignores reverted misfires (when spoken already equals expected)
        mgr.add_entry(NewCorrectionEntry {
            wrong: "고정".to_string(),
            correct: "과정".to_string(),
            match_mode: Some(MatchMode::Exact),
            case_sensitive: None,
            enabled: None,
            source: None,
            notes: None,
        })
        .unwrap();
        let reverted = mgr.extract_calibration_candidates("고정 오피디언", "고정 옵시디언");
        assert_eq!(reverted.len(), 1);
        assert_eq!(reverted[0].wrong, "오피디언");
        assert_eq!(reverted[0].correct, "옵시디언");

        let _ = fs::remove_file(path);
    }

    #[test]
    fn review_queue_deduplicates_approves_and_ignores() {
        let path = temp_dict_path("review_queue");
        let review_path = path.with_file_name(format!(
            "{}_review.json",
            path.file_stem().and_then(|s| s.to_str()).unwrap()
        ));
        let mgr = DictionaryManager::new_for_test(path.clone()).unwrap();

        let (queued, skipped) = mgr
            .enqueue_review_candidates(vec![
                NewReviewCandidate {
                    wrong: "끌로드".to_string(),
                    correct: "Claude".to_string(),
                    suggested_mode: None,
                    confidence: Some(CandidateConfidence::Medium),
                    category: Some(CandidateCategory::ProperNoun),
                    reason: Some("음차 표기".to_string()),
                    sample_before: Some("끌로드한테 물어봤다".to_string()),
                    sample_after: Some("Claude한테 물어봤다".to_string()),
                },
                NewReviewCandidate {
                    wrong: "끌로드".to_string(),
                    correct: "Claude".to_string(),
                    suggested_mode: None,
                    confidence: Some(CandidateConfidence::High),
                    category: Some(CandidateCategory::ProperNoun),
                    reason: None,
                    sample_before: None,
                    sample_after: None,
                },
                NewReviewCandidate {
                    wrong: "안돼요".to_string(),
                    correct: "안되요".to_string(),
                    suggested_mode: None,
                    confidence: Some(CandidateConfidence::Low),
                    category: Some(CandidateCategory::Typo),
                    reason: None,
                    sample_before: None,
                    sample_after: None,
                },
            ])
            .unwrap();
        assert_eq!(queued, 3);
        assert_eq!(skipped, 0);

        let pending = mgr.list_review_candidates(Some(CandidateStatus::Pending));
        assert_eq!(pending.len(), 2);
        let claude = pending.iter().find(|c| c.wrong == "끌로드").unwrap();
        assert_eq!(claude.occurrence_count, 2);
        assert_eq!(claude.confidence, CandidateConfidence::High);

        let bad = pending.iter().find(|c| c.wrong == "안돼요").unwrap();

        let approved = mgr
            .resolve_review_candidate(
                &claude.id,
                ReviewCandidateAction::Approve,
                Some("클로드".to_string()),
                None,
                None,
                None,
            )
            .unwrap();
        assert_eq!(approved.candidate.status, CandidateStatus::Approved);
        assert_eq!(approved.entry.as_ref().unwrap().wrong, "클로드");
        assert_eq!(
            approved.entry.as_ref().unwrap().source,
            EntrySource::AiReview
        );

        let ignored = mgr
            .resolve_review_candidate(
                &bad.id,
                ReviewCandidateAction::Ignore,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert_eq!(ignored.candidate.status, CandidateStatus::Ignored);

        let (q2, s2) = mgr
            .enqueue_review_candidates(vec![NewReviewCandidate {
                wrong: "안돼요".to_string(),
                correct: "안되요".to_string(),
                suggested_mode: None,
                confidence: None,
                category: None,
                reason: None,
                sample_before: None,
                sample_after: None,
            }])
            .unwrap();
        assert_eq!(q2, 0);
        assert_eq!(s2, 1);

        let _ = fs::remove_file(path);
        let _ = fs::remove_file(review_path);
    }
}
