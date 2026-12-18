# Personal Dictionary & Adaptive Correction Plan

## Overview

`handy2` currently relies on local speech-to-text (STT) models via `transcribe-cpp` (Whisper, Parakeet, Moonshine, SenseVoice, etc.), optional `custom_words` hints, LLM post-processing, and `DigitalSelfManager`. However, without changing or fine-tuning the underlying STT model, recurring misrecognitions (especially in Korean/mixed Korean-English speech) and domain-specific terms/translations need a structured, self-improving correction pipeline.

### Current Limitations Observed

1. **ASCII-only fuzzy matching in `apply_custom_words`** (`src-tauri/src/audio_toolkit/text.rs`):
   - `is_supported_fuzzy_key()` only permits ASCII alphanumeric characters, and Soundex is English-only, so Korean/CJK terms are intentionally skipped by fallback fuzzy matching.
2. **No "wrong -> correct" replacement mapping**:
   - `custom_words` is a flat list of target terms, not a substitution dictionary for recurring misrecognitions (e.g., `"우타" -> "오타"`, `"핸디투" -> "Handy2"`).
3. **No user feedback loop from corrections**:
   - Editing or reviewing past transcriptions in History does not feed corrections back into a persistent dictionary.
4. **Static LLM post-processing prompts**:
   - LLM post-processing does not automatically pull relevant glossary rules or `DigitalSelfManager` context (`persona.md`, memory fragments, active app).

---

## Phased Implementation Roadmap

### Phase 1 (Step 2): Personal Replacement Dictionary File + Hangul Jamo Fuzzy Matching

**Status:** Completed (2026-12-13)

#### Goals

- Introduce a persistent, portable-aware JSON dictionary file (`<app_data_dir>/dictionary.json`) managed by `DictionaryManager` (`src-tauri/src/managers/dictionary.rs`).
- Support explicit replacement rules (`wrong -> correct`) with three match modes:
  - `exact`: Boundary-aware exact match (supporting Korean particle suffixes on multi-char Hangul terms and word boundaries on ASCII terms).
  - `jamo_fuzzy`: Hangul Jamo (choseong/jungseong/jongseong) decomposition + weighted Levenshtein similarity (lower cost for phonetically confusable Korean vowels/consonants like `ㅗ/ㅜ`, `ㅐ/ㅔ`, `ㅓ/ㅗ`, `ㄱ/ㅋ`, `ㄷ/ㅌ`, `ㅂ/ㅍ`, `ㅈ/ㅊ`), while preserving attached Korean particles when replacing.
  - `regex`: User-authored regular expression rules for advanced patterns.
- Run dictionary corrections automatically in `post_process_transcription_text` (both live/batch dictation and background file transcription jobs), independent of `custom_words_prompted`.
- Track `hit_count` per rule for visibility and ranking.
- Provide Tauri commands (`src-tauri/src/commands/dictionary.rs`) and a UI panel in Advanced Settings (`src/components/settings/CorrectionDictionary.tsx`) to add, toggle, edit, delete, import/export, and open `dictionary.json`.

#### Key Files (Phase 1)

- `src-tauri/src/audio_toolkit/jamo.rs` (new): Hangul Jamo decomposition, phonetic distance, particle-preserving replacement.
- `src-tauri/src/managers/dictionary.rs` (new): `DictionaryManager`, `CorrectionEntry`, `MatchMode`, `EntrySource`, persistence, rule evaluation, `hit_count` tracking.
- `src-tauri/src/commands/dictionary.rs` (new): Specta-typed Tauri commands for CRUD, import/export, and opening the dictionary file.
- `src-tauri/src/managers/transcription.rs` & `src-tauri/src/managers/transcription/job.rs`: Apply `DictionaryManager` in the post-processing text pipeline.
- `src/components/settings/CorrectionDictionary.tsx` (new) & `src/components/settings/advanced/AdvancedSettings.tsx`: Settings UI.
- `src/i18n/locales/*/translation.json`: Localized strings across all locales.

---

### Phase 2 (Step 3): Feedback Loop — Inline History Editing & Auto Rule Extraction

**Status:** Completed (2026-12-13)

#### Goals

- Allow users to edit transcribed/post-processed text directly inside `HistorySettings.tsx`.
- Preserve the original STT output (`original_transcription_text`) alongside user-edited text in `history.db` (`HistoryManager`).
- Compute token-level diffs between the original and edited text to propose `(wrong -> correct)` candidate pairs immediately on save, allowing 1-click addition to `DictionaryManager` (`source: "history_edit"`).
- Optionally support a quick "Correct last transcription & learn" workflow from the tray or shortcut.

#### Planned Key Changes (Phase 2)

- `src-tauri/src/managers/history.rs`: Schema migration for `original_transcription_text` / `edited_at`; `update_entry_text` method.
- `src-tauri/src/managers/dictionary.rs`: Token diff helper (`extract_correction_candidates`) + batch/upsert support with occurrence counting (`auto_learned`).
- `src-tauri/src/commands/history.rs`: Command to save edited text and return extracted candidate rules.
- `src/components/settings/history/HistorySettings.tsx`: Inline edit mode + candidate rule chips ("Add to dictionary").

---

### Phase 3 (Step 4): Dynamic Glossary Injection (Local RAG) + Digital Self Integration

**Status:** Completed (2026-12-13)

#### Goals

- Avoid stuffing an entire large dictionary into every LLM post-process prompt by dynamically selecting only the top-K relevant glossary/correction entries for the current transcript.
- Leverage `DigitalSelfManager` (`persona.md`, `search_memories`, and `current_active_app_name()`) as optional context in `post_process_transcription` (`src-tauri/src/actions.rs`) so LLM post-processing and translation respect the user's domain terms, project names, colleagues, and active application context.

#### Planned Key Changes (Phase 3)

- `src-tauri/src/managers/dictionary.rs`: `relevant_entries_for_text(text, limit)` using Jamo/token similarity + `hit_count`.
- `src-tauri/src/settings.rs`: Settings toggles for `post_process_inject_dictionary`, `post_process_inject_digital_self`, and context limits.
- `src-tauri/src/actions.rs`: Inject matched dictionary entries, active app name, and `DigitalSelfManager` context into `build_system_prompt` / legacy prompt pipeline.
- `src/components/settings/post-processing/PostProcessingSettings.tsx`: UI toggles and preview for dynamic context injection.

---

## Progress Log

- **2026-12-13**: Initial plan created in `docs/personal-dictionary-and-adaptive-correction-plan.md`.
- **2026-12-13**: Completed Phase 1 (Step 2):
  - Added Hangul Jamo decomposition, weighted phonetic distance, Korean particle splitting, and segmented exact/fuzzy replacement in `src-tauri/src/audio_toolkit/jamo.rs`.
  - Implemented `DictionaryManager` (`dictionary.json` persistence, rule priority ordering, span locking, `hit_count` tracking, JSON import/export) in `src-tauri/src/managers/dictionary.rs`.
  - Integrated `DictionaryManager::apply_corrections` into both live/batch dictation (`src-tauri/src/managers/transcription.rs`) and background file transcription jobs (`src-tauri/src/managers/transcription/job.rs`).
  - Registered Specta-typed Tauri commands (`src-tauri/src/commands/dictionary.rs`), managed state in `src-tauri/src/lib.rs`, and regenerated `src/bindings.ts`.
  - Built `CorrectionDictionary` UI (`src/components/settings/CorrectionDictionary.tsx`) inside `AdvancedSettings.tsx` with i18n keys across all 28 locales.
  - Verified with `cargo test --lib` (370 passed, 0 failed, 21 ignored), `bun run build`, `bun run lint`, `bun run check:translations`, and `cargo fmt --check`.
- **2026-12-14**: Completed Phase 2 (Step 3) & Phase 3 (Step 4):
  - **Phase 2**: Added `original_transcription_text` and `edited_at` columns to `history.db` (`src-tauri/src/managers/history.rs`) with `update_edited_text` and `restore_original_text`, LCS token diff candidate extraction with Korean particle stripping (`extract_correction_candidates` in `src-tauri/src/managers/dictionary.rs`), Tauri commands in `src-tauri/src/commands/history.rs`, and inline edit + 1-click dictionary learning chips in `src/components/settings/history/HistorySettings.tsx`.
  - **Phase 3**: Added Jamo/substring-based top-K glossary retrieval (`relevant_entries_for_text`, `select_relevant_custom_words` in `src-tauri/src/managers/dictionary.rs`), adaptive context settings (`post_process_inject_dictionary`, `post_process_inject_digital_self` in `src-tauri/src/settings.rs` and `src-tauri/src/shortcut/mod.rs`), dynamic prompt injection using Dictionary + `DigitalSelfManager` (`persona.md` + `search_memories` with 2.5s timeout) + `current_active_app_name()` in `src-tauri/src/actions.rs`, and UI toggles in `src/components/settings/post-processing/PostProcessingSettings.tsx`.
  - Verified all phases together: `cargo test --lib` (374 passed, 0 failed, 21 ignored), `bun run build`, `bun run lint`, `bun run check:translations` (28 locales, 814 keys), and `cargo fmt --check`.
- **2026-12-14 (Follow-up 1)**: Improved Gemini `disable_reasoning` (`minimal` for `gemini-3*`, `none` for `gemini-2.5*`), compacted `persona.md` context with explicit precedence over raw `memory_fragments`, and prioritized simultaneous `transcribe_with_post_process` over `transcribe` in `handy_keys.rs`.
- **2026-12-14 (Follow-up 2 — Multi-Slot Post-Processing Profiles)**:
  - Expanded post-processing shortcuts to 4 profile slots (`transcribe_with_post_process`, `transcribe_with_post_process_2`, `transcribe_with_post_process_3`, `transcribe_with_post_process_4`) with per-slot prompt mapping (`post_process_slot_prompts` in `src-tauri/src/settings.rs`), optional empty shortcut clearing for slots 2–4, per-binding prompt execution in `src-tauri/src/actions.rs`, and 4-slot UI in `src/components/settings/post-processing/PostProcessingSettings.tsx`.
- **2026-12-14 (Follow-up 3 — Selected-Text Smart Rewrite)**:
  - Added `src-tauri/src/selection.rs` using macOS Accessibility (`AXUIElement` with 150ms timeout and `AXManualAccessibility` fallback) to read highlighted text without touching the clipboard when nothing is selected.
  - Added `paste_rewrite` in `src-tauri/src/clipboard.rs` (skipping trailing space and auto-submit) and `post_process_rewrite_selected_text` setting (`src-tauri/src/settings.rs`, `src-tauri/src/shortcut/mod.rs`, `src/components/settings/post-processing/PostProcessingSettings.tsx`).
  - Hooked `TranscribeAction::start` in `src-tauri/src/actions.rs` so pressing any post-processing profile hotkey while text is selected runs `DictionaryManager::apply_corrections` + `process_transcription_output_for_binding` + `paste_rewrite` instead of starting microphone recording.
- **2026-12-14 (Follow-up 4 — Central Server Dictionary Sync, AI Auto-Spellcheck Review Queue & Android Integration)**:
  - Extended `digital-self-server` (`db.ts`, `engine.ts`, `server.ts`, `ui.ts`) with central correction dictionary storage/import (`/api/v1/dictionary*`), LLM-assisted correction candidate queue (`/api/v1/correction-candidates*`), and configurable automated spellcheck collection (`/api/v1/spellcheck-settings`).
  - Integrated server dictionary sync and AI correction candidate analysis into `handy2` desktop (`src-tauri/src/commands/dictionary.rs`, `src-tauri/src/managers/dictionary.rs`, `src-tauri/src/managers/digital_self_server.rs`, `src/components/settings/CorrectionDictionary.tsx`, `HistorySettings.tsx`).
  - Added client-side correction dictionary caching and automatic rule application on Android (`CorrectionDictionary.kt`, `SyncCoordinator.kt`, `HandyVoiceImeService.kt`, `HandyMobileApp.kt`).
