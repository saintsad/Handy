export type VoiceCaptureMode = "dictation" | "post_process" | "thought_capture";
export type PlatformKind =
  | "android"
  | "ios"
  | "macos"
  | "windows"
  | "linux"
  | "web";
export type MemoryTier = "core" | "standard" | "volatile";
export type JarvisMode = "recall" | "care" | "copilot";
export type LlmProviderKind = "none" | "ollama" | "openai" | "gemini";

export interface VoiceLogInput {
  event_uuid: string;
  device_id: string;
  device_name?: string | null;
  platform: PlatformKind;
  /** Unix epoch seconds. Defaults to server receive time if omitted. */
  timestamp?: number;
  mode?: VoiceCaptureMode;
  raw_text: string;
  processed_text?: string | null;
  edited_text?: string | null;
  language?: string | null;
  active_app?: string | null;
  audio_duration_ms?: number;
}

export interface VoiceLogRecord {
  id: number;
  event_uuid: string;
  device_id: string;
  device_name: string | null;
  platform: PlatformKind;
  timestamp: number;
  local_date: string;
  local_time: string;
  mode: VoiceCaptureMode;
  raw_text: string;
  processed_text: string | null;
  edited_text: string | null;
  language: string | null;
  active_app: string | null;
  audio_duration_ms: number;
  word_count: number;
  synthesized: boolean;
  synthesis_id: number | null;
}

export interface MemoryFragmentRecord {
  id: number;
  voice_log_id: number;
  created_at: number;
  last_accessed: number;
  importance: number;
  category: string;
  memory_tier: MemoryTier;
  decay_rate: number;
  summary: string;
  facts: string[];
  emotion: string | null;
  preferences: string[];
  keywords: string[];
  embedding_model: string | null;
  has_embedding: boolean;
}

export interface ScoredMemory {
  fragment: MemoryFragmentRecord;
  final_score: number;
  vector_score: number;
  lexical_score: number;
  recency_score: number;
  importance_score: number;
}

export interface SynthesisRecord {
  id: number;
  created_at: number;
  local_date: string;
  log_count: number;
  provider_label: string;
  model_name: string;
  digest_markdown: string;
}

export interface ChatMessageRecord {
  id: number;
  session_id: string;
  role: "user" | "assistant";
  mode: JarvisMode;
  content: string;
  created_at: number;
}

export interface BatchIngestResult {
  received: number;
  inserted: number;
  duplicates: number;
  skipped_empty: number;
  inserted_uuids: string[];
}

export interface SynthesizeResult {
  synthesized_logs: number;
  extracted_fragments: number;
  embedded_fragments: number;
  remaining_pending: number;
  synthesis: SynthesisRecord | null;
  persona_markdown: string;
}

export type SynthesisPhase =
  | "idle"
  | "extracting"
  | "merging_persona"
  | "done"
  | "error";

export interface SynthesisProgress {
  running: boolean;
  phase: SynthesisPhase;
  batch_index: number;
  total_batches: number;
  batch_total: number;
  batch_completed: number;
  overall_target: number;
  overall_completed: number;
  extracted_count: number;
  embedded_count: number;
  reused_count: number;
  remaining_pending: number;
  started_at: number | null;
  updated_at: number | null;
  last_message: string;
}

export interface AskResult {
  question: string;
  answer: string;
  mode: JarvisMode;
  provider: string;
  model: string;
  used_memories: Array<{
    id: number;
    summary: string;
    category: string;
    memory_tier: MemoryTier;
    score: number;
  }>;
  used_logs_count: number;
}

export interface ChatResult extends AskResult {
  session_id: string;
  saved_to_memory: boolean;
}

export type PostProcessOutputTarget = "paste" | "append_file" | "app_scheme";

export interface VoiceTriggerRule {
  id: string;
  name: string;
  prompt: string;
  voice_triggers: string[];
  use_llm: boolean;
  output_target: PostProcessOutputTarget;
  output_file_path?: string;
  append_line_template: string;
  app_url_template?: string;
}

export interface VoiceTriggerConfig {
  version: number;
  updated_at: number;
  configured?: boolean;
  enabled: boolean;
  wake_words: string[];
  rules: VoiceTriggerRule[];
}

export interface InboxCaptureInput {
  event_uuid: string;
  device_id: string;
  device_name?: string | null;
  platform: PlatformKind;
  timestamp?: number;
  text: string;
  raw_text?: string | null;
  language?: string | null;
  active_app?: string | null;
  audio_duration_ms?: number;
  target_path?: string | null;
  line_template?: string | null;
}

export interface InboxCaptureResult {
  ok: boolean;
  duplicate: boolean;
  appended: boolean;
  file_name: string | null;
  file_path?: string | null;
  entry_line: string | null;
  reason?: string;
}

export interface AppActionInput {
  event_uuid?: string;
  device_id?: string;
  device_name?: string | null;
  platform?: PlatformKind;
  timestamp?: number;
  text: string;
  raw_text?: string | null;
  language?: string | null;
  active_app?: string | null;
  audio_duration_ms?: number;
  rule_id?: string | null;
  url_template?: string | null;
}

export interface AppActionResult {
  ok: boolean;
  duplicate: boolean;
  executed_by: "server_webhook" | "host_bridge" | "client" | "none";
  rendered_url: string;
  status_code?: number;
  reason?: string;
}

export interface PostProcessRequest {
  text: string;
  rule_id?: string | null;
  prompt?: string | null;
  inject_dictionary?: boolean;
  inject_digital_self?: boolean;
  active_app?: string | null;
}

export interface PostProcessResult {
  processed_text: string;
  provider: string;
  model: string;
  rule_id: string | null;
  used_llm: boolean;
}

export interface DigitalSelfSnapshot {
  schema_version: string;
  generated_at: string;
  stats: {
    total_logs: number;
    pending_logs: number;
    total_memories: number;
    core_memories: number;
    synthesis_count: number;
  };
  persona_markdown: string;
  core_memories: MemoryFragmentRecord[];
  recent_memories: MemoryFragmentRecord[];
  voice_triggers?: VoiceTriggerConfig;
}

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  apiToken: string;
  obsidianVaultRoot: string;
  obsidianInboxPath: string;
  obsidianInboxTemplate: string;
  hostAppBridgeUrl: string;
  llmProvider: LlmProviderKind;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  shortTermModel: string;
  consolidationModel: string;
  sttModel: string;
  embeddingModel: string;
}

export type MatchMode = "exact" | "jamo_fuzzy" | "regex";
export type EntrySource =
  | "manual"
  | "history_edit"
  | "auto_learned"
  | "ai_review";
export type CandidateConfidence = "high" | "medium" | "low";
export type CandidateCategory = "proper_noun" | "typo" | "spacing_grammar";
export type CandidateStatus = "pending" | "approved" | "ignored";

export interface CorrectionEntryRecord {
  id: string;
  wrong: string;
  correct: string;
  match_mode: MatchMode;
  case_sensitive: boolean;
  enabled: boolean;
  hit_count: number;
  source: EntrySource;
  notes: string | null;
  created_at: number;
  updated_at: number;
}

export interface CorrectionCandidateRecord {
  id: number;
  wrong: string;
  correct: string;
  suggested_mode: MatchMode;
  confidence: CandidateConfidence;
  category: CandidateCategory;
  reason: string | null;
  sample_before: string | null;
  sample_after: string | null;
  voice_log_id: number | null;
  occurrence_count: number;
  status: CandidateStatus;
  created_at: number;
  updated_at: number;
}

export interface AnalyzedCandidateItem {
  wrong: string;
  correct: string;
  suggested_mode: MatchMode;
  confidence: CandidateConfidence;
  category: CandidateCategory;
  reason: string | null;
  queued: boolean;
}

export interface AnalyzedLogResult {
  log_id: number;
  original_text: string;
  corrected_text: string;
  candidates: AnalyzedCandidateItem[];
}

export interface AnalyzeCorrectionsResult {
  analyzed_logs: number;
  queued_candidates: number;
  skipped_existing: number;
  provider: string;
  model: string;
  items: AnalyzedLogResult[];
}
