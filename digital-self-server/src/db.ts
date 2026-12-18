import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CandidateCategory,
  CandidateConfidence,
  CandidateStatus,
  ChatMessageRecord,
  CorrectionCandidateRecord,
  CorrectionEntryRecord,
  EntrySource,
  JarvisMode,
  MatchMode,
  MemoryFragmentRecord,
  MemoryTier,
  PlatformKind,
  PostProcessOutputTarget,
  ScoredMemory,
  SynthesisRecord,
  VoiceCaptureMode,
  VoiceLogInput,
  VoiceLogRecord,
  VoiceTriggerConfig,
  VoiceTriggerRule,
} from "./types";

const DEFAULT_PERSONA_MARKDOWN = `---
schema: digital-self/v1
---

# Digital Self

This living profile is automatically synthesized from your spoken voice inputs across desktop and mobile.

## Identity & Core Context
- (Not yet synthesized)

## Core Values & Decision Principles
- (Not yet synthesized)

## Interests, Tastes & Curiosities
- (Not yet synthesized)

## Active Projects & Work Context
- (Not yet synthesized)

## Communication Style & Preferences
- (Not yet synthesized)

## Goals & Open Questions
- (Not yet synthesized)

## AI Collaboration Guidelines
- (Not yet synthesized)
`;

export function formatLocalDateTime(unixSec: number): {
  localDate: string;
  localTime: string;
} {
  const date = new Date(unixSec * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return {
    localDate: `${year}-${month}-${day}`,
    localTime: `${hours}:${minutes}:${seconds}`,
  };
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function defaultDecayRate(tier: MemoryTier): number {
  switch (tier) {
    case "core":
      return 0.05;
    case "volatile":
      return 2.5;
    default:
      return 1.0;
  }
}

function normalizeMode(mode?: string): VoiceCaptureMode {
  if (mode === "post_process" || mode === "thought_capture") {
    return mode;
  }
  return "dictation";
}

function normalizePlatform(platform?: string): PlatformKind {
  if (
    platform === "android" ||
    platform === "ios" ||
    platform === "macos" ||
    platform === "windows" ||
    platform === "linux" ||
    platform === "web"
  ) {
    return platform;
  }
  return "android";
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is number => typeof x === "number")
      : null;
  } catch {
    return null;
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return Math.max(0, Math.min(1, dot / denom));
}

/** Extract lowercase tokens + Korean 2-char shingles for robust offline lexical scoring. */
function tokenizeForMatch(text: string): Set<string> {
  const normalized = text.toLowerCase().trim();
  const tokens = new Set<string>();
  for (const part of normalized.split(
    /[\s,.!?;:'"()[\]{}<>/\\|@#$%^&*_+=~`-]+/,
  )) {
    if (!part) continue;
    tokens.add(part);
    if (part.length >= 2) {
      for (let i = 0; i <= part.length - 2; i++) {
        tokens.add(part.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function lexicalSimilarity(queryTokens: Set<string>, docText: string): number {
  if (queryTokens.size === 0 || !docText.trim()) return 0;
  const docTokens = tokenizeForMatch(docText);
  if (docTokens.size === 0) return 0;
  let overlap = 0;
  for (const tok of queryTokens) {
    if (docTokens.has(tok)) overlap++;
  }
  return Math.min(1, overlap / Math.max(2, Math.min(queryTokens.size, 8)));
}

const DEFAULT_APPEND_LINE_TEMPLATE = "- {{YYYY-MM-DD HH:mm}} {{text}}";

function normalizePhraseList(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (
      trimmed &&
      !out.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())
    ) {
      out.push(trimmed);
    }
  }
  return out;
}

export function defaultVoiceTriggerConfig(): VoiceTriggerConfig {
  return {
    version: 1,
    updated_at: Math.floor(Date.now() / 1000),
    configured: false,
    enabled: true,
    wake_words: ["자비스", "Jarvis"],
    rules: [
      {
        id: "default_inbox_capture",
        name: "Inbox Save",
        prompt: "",
        voice_triggers: ["인박스", "인박스로 저장", "생각 저장"],
        use_llm: false,
        output_target: "append_file",
        output_file_path: "01_Inbox.md",
        append_line_template: DEFAULT_APPEND_LINE_TEMPLATE,
        app_url_template: "",
      },
      {
        id: "default_improve_transcriptions",
        name: "Improve Transcriptions",
        prompt:
          "<transcript>\n${output}\n</transcript>\n\nThe above is a transcript generated by a speech-to-text model. Clean it by:\n1. Fix spelling, capitalization, and punctuation errors\n2. Remove filler words\n3. Keep the language in the original version\n\nPreserve exact meaning and word order. Return only the cleaned text.",
        voice_triggers: ["다듬어줘", "정리해줘"],
        use_llm: true,
        output_target: "paste",
        output_file_path: "",
        append_line_template: DEFAULT_APPEND_LINE_TEMPLATE,
        app_url_template: "",
      },
    ],
  };
}

function normalizeVoiceTriggerRule(
  raw: Partial<VoiceTriggerRule>,
  idx: number,
): VoiceTriggerRule {
  const outputTarget: PostProcessOutputTarget =
    raw.output_target === "append_file" || raw.output_target === "app_scheme"
      ? raw.output_target
      : "paste";
  return {
    id:
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : `rule_${Date.now()}_${idx}`,
    name:
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : `Rule ${idx + 1}`,
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    voice_triggers: normalizePhraseList(raw.voice_triggers),
    use_llm: typeof raw.use_llm === "boolean" ? raw.use_llm : true,
    output_target: outputTarget,
    output_file_path:
      typeof raw.output_file_path === "string"
        ? raw.output_file_path.trim()
        : "",
    append_line_template:
      typeof raw.append_line_template === "string" &&
      raw.append_line_template.trim()
        ? raw.append_line_template
        : DEFAULT_APPEND_LINE_TEMPLATE,
    app_url_template:
      typeof raw.app_url_template === "string"
        ? raw.app_url_template.trim()
        : "",
  };
}

export class DigitalSelfStore {
  public readonly db: Database;
  public readonly dataDir: string;
  public readonly personaPath: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.personaPath = join(dataDir, "persona.md");
    this.db = new Database(join(dataDir, "digital_self.db"));
    this.initSchema();
    this.ensurePersonaFile();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS voice_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_uuid TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_name TEXT,
        platform TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        local_date TEXT NOT NULL,
        local_time TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'dictation',
        raw_text TEXT NOT NULL,
        processed_text TEXT,
        edited_text TEXT,
        language TEXT,
        active_app TEXT,
        audio_duration_ms INTEGER NOT NULL DEFAULT 0,
        word_count INTEGER NOT NULL DEFAULT 0,
        synthesized INTEGER NOT NULL DEFAULT 0,
        synthesis_id INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_voice_logs_timestamp ON voice_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_voice_logs_synthesized ON voice_logs(synthesized, timestamp ASC);

      CREATE TABLE IF NOT EXISTS memory_fragments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        voice_log_id INTEGER NOT NULL UNIQUE REFERENCES voice_logs(id) ON DELETE CASCADE,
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
        embedding_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memory_tier ON memory_fragments(memory_tier, importance DESC);

      CREATE TABLE IF NOT EXISTS syntheses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        local_date TEXT NOT NULL,
        log_count INTEGER NOT NULL,
        provider_label TEXT NOT NULL,
        model_name TEXT NOT NULL,
        digest_markdown TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'care',
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_session ON chat_messages(session_id, id ASC);

      CREATE TABLE IF NOT EXISTS correction_entries (
        id TEXT PRIMARY KEY,
        wrong TEXT NOT NULL,
        correct TEXT NOT NULL,
        match_mode TEXT NOT NULL DEFAULT 'jamo_fuzzy',
        case_sensitive INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        hit_count INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'manual',
        notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_correction_entries_updated ON correction_entries(updated_at DESC);

      CREATE TABLE IF NOT EXISTS correction_candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        wrong TEXT NOT NULL,
        correct TEXT NOT NULL,
        suggested_mode TEXT NOT NULL DEFAULT 'jamo_fuzzy',
        confidence TEXT NOT NULL DEFAULT 'medium',
        category TEXT NOT NULL DEFAULT 'typo',
        reason TEXT,
        sample_before TEXT,
        sample_after TEXT,
        voice_log_id INTEGER REFERENCES voice_logs(id) ON DELETE SET NULL,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_correction_candidates_status ON correction_candidates(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS server_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const cols = this.db
      .prepare("PRAGMA table_info(voice_logs)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "spellcheck_analyzed")) {
      this.db.exec(
        "ALTER TABLE voice_logs ADD COLUMN spellcheck_analyzed INTEGER NOT NULL DEFAULT 0;",
      );
    }
  }

  private ensurePersonaFile(): void {
    if (!existsSync(this.personaPath)) {
      writeFileSync(this.personaPath, DEFAULT_PERSONA_MARKDOWN, "utf8");
    }
  }

  public readPersonaMarkdown(): string {
    this.ensurePersonaFile();
    return readFileSync(this.personaPath, "utf8");
  }

  public writePersonaMarkdown(markdown: string): void {
    const normalized = markdown.trim().startsWith("---")
      ? markdown.trim() + "\n"
      : `---\nschema: digital-self/v1\n---\n\n${markdown.trim()}\n`;
    writeFileSync(this.personaPath, normalized, "utf8");
  }

  public insertVoiceLogIfNew(input: VoiceLogInput): {
    inserted: boolean;
    duplicate: boolean;
    record?: VoiceLogRecord;
  } {
    const raw = input.raw_text?.trim() ?? "";
    if (!raw) {
      return { inserted: false, duplicate: false };
    }
    const now = Math.floor(Date.now() / 1000);
    const ts =
      typeof input.timestamp === "number" && input.timestamp > 0
        ? Math.floor(input.timestamp)
        : now;
    const { localDate, localTime } = formatLocalDateTime(ts);
    const effectiveText = (
      input.edited_text ??
      input.processed_text ??
      raw
    ).trim();
    const wordCount = countWords(effectiveText);
    const eventUuid = input.event_uuid.trim();
    const deviceId = (input.device_id || "unknown-device").trim();
    const mode = normalizeMode(input.mode);
    const platform = normalizePlatform(input.platform);

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO voice_logs (
        event_uuid, device_id, device_name, platform, timestamp, local_date, local_time,
        mode, raw_text, processed_text, edited_text, language, active_app,
        audio_duration_ms, word_count, synthesized, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 0, ?16)
    `);
    const info = stmt.run(
      eventUuid,
      deviceId,
      input.device_name?.trim() || null,
      platform,
      ts,
      localDate,
      localTime,
      mode,
      raw,
      input.processed_text?.trim() || null,
      input.edited_text?.trim() || null,
      input.language?.trim() || null,
      input.active_app?.trim() || null,
      Math.max(0, Math.floor(input.audio_duration_ms ?? 0)),
      wordCount,
      now,
    );

    if (info.changes === 0) {
      return { inserted: false, duplicate: true };
    }

    const row = this.db
      .prepare("SELECT * FROM voice_logs WHERE id = ?1")
      .get(Number(info.lastInsertRowid)) as Record<string, unknown> | null;
    return {
      inserted: true,
      duplicate: false,
      record: row ? this.mapVoiceLog(row) : undefined,
    };
  }

  public listVoiceLogs(
    limit = 50,
    offset = 0,
    query?: string,
    mode?: string,
    onlyPending = false,
  ): {
    entries: Array<VoiceLogRecord & { memory: MemoryFragmentRecord | null }>;
    total: number;
    total_count: number;
    has_more: boolean;
  } {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const safeOffset = Math.max(0, offset);
    const trimmedQuery = query?.trim();
    const trimmedMode = mode?.trim();

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (onlyPending) {
      conditions.push("v.synthesized = 0");
    }
    if (trimmedMode && trimmedMode !== "all") {
      params.push(trimmedMode);
      conditions.push(`v.mode = ?${params.length}`);
    }
    if (trimmedQuery) {
      const pattern = `%${trimmedQuery}%`;
      params.push(pattern);
      const pIdx = params.length;
      conditions.push(
        `(v.raw_text LIKE ?${pIdx} OR COALESCE(v.processed_text, '') LIKE ?${pIdx} OR COALESCE(v.edited_text, '') LIKE ?${pIdx} OR COALESCE(v.active_app, '') LIKE ?${pIdx} OR COALESCE(m.summary, '') LIKE ?${pIdx})`,
      );
    }

    const whereSql =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM voice_logs v
         LEFT JOIN memory_fragments m ON m.voice_log_id = v.id
         ${whereSql}`,
      )
      .get(...params) as { cnt: number };

    const fetchLimit = safeLimit + 1;
    const rows = this.db
      .prepare(
        `SELECT v.*,
                m.id AS mf_id, m.voice_log_id AS mf_voice_log_id, m.created_at AS mf_created_at,
                m.last_accessed AS mf_last_accessed, m.importance AS mf_importance,
                m.category AS mf_category, m.memory_tier AS mf_memory_tier, m.decay_rate AS mf_decay_rate,
                m.summary AS mf_summary, m.facts_json AS mf_facts_json, m.emotion AS mf_emotion,
                m.preferences_json AS mf_preferences_json, m.keywords_json AS mf_keywords_json,
                m.embedding_model AS mf_embedding_model, m.embedding_json AS mf_embedding_json
         FROM voice_logs v
         LEFT JOIN memory_fragments m ON m.voice_log_id = v.id
         ${whereSql}
         ORDER BY v.timestamp DESC, v.id DESC
         LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`,
      )
      .all(...params, fetchLimit, safeOffset) as Array<Record<string, unknown>>;

    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    const entries = sliced.map((r) => {
      const log = this.mapVoiceLog(r);
      const memory =
        r.mf_id !== null && r.mf_id !== undefined
          ? this.mapMemoryFragment({
              id: r.mf_id,
              voice_log_id: r.mf_voice_log_id,
              created_at: r.mf_created_at,
              last_accessed: r.mf_last_accessed,
              importance: r.mf_importance,
              category: r.mf_category,
              memory_tier: r.mf_memory_tier,
              decay_rate: r.mf_decay_rate,
              summary: r.mf_summary,
              facts_json: r.mf_facts_json,
              emotion: r.mf_emotion,
              preferences_json: r.mf_preferences_json,
              keywords_json: r.mf_keywords_json,
              embedding_model: r.mf_embedding_model,
              embedding_json: r.mf_embedding_json,
            })
          : null;
      return { ...log, memory };
    });

    return {
      entries,
      total: totalRow.cnt,
      total_count: totalRow.cnt,
      has_more: hasMore,
    };
  }

  public deleteVoiceLog(id: number): boolean {
    const info = this.db
      .prepare("DELETE FROM voice_logs WHERE id = ?1")
      .run(id);
    return info.changes > 0;
  }

  public listPendingVoiceLogs(limit = 40): VoiceLogRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM voice_logs WHERE synthesized = 0 ORDER BY timestamp ASC, id ASC LIMIT ?1",
      )
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVoiceLog(r));
  }

  public getExistingFragmentStatusMap(logIds: number[]): Map<number, boolean> {
    const map = new Map<number, boolean>();
    if (logIds.length === 0) return map;
    const placeholders = logIds.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = this.db
      .prepare(
        `SELECT voice_log_id, embedding_json IS NOT NULL AS has_emb
         FROM memory_fragments
         WHERE voice_log_id IN (${placeholders})`,
      )
      .all(...logIds) as Array<{ voice_log_id: number; has_emb: number }>;
    for (const row of rows) {
      map.set(Number(row.voice_log_id), Number(row.has_emb) === 1);
    }
    return map;
  }

  public getFragmentsByVoiceLogIds(
    logIds: number[],
  ): Map<
    number,
    { summary: string; facts: string[]; category: string; importance: number }
  > {
    const map = new Map<
      number,
      { summary: string; facts: string[]; category: string; importance: number }
    >();
    if (logIds.length === 0) return map;
    const placeholders = logIds.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = this.db
      .prepare(
        `SELECT voice_log_id, summary, facts_json, category, importance
         FROM memory_fragments
         WHERE voice_log_id IN (${placeholders})`,
      )
      .all(...logIds) as Array<{
      voice_log_id: number;
      summary: string;
      facts_json: string;
      category: string;
      importance: number;
    }>;
    for (const row of rows) {
      map.set(Number(row.voice_log_id), {
        summary: row.summary,
        facts: parseJsonStringArray(row.facts_json),
        category: row.category,
        importance: Number(row.importance ?? 5),
      });
    }
    return map;
  }

  public upsertMemoryFragment(params: {
    voiceLogId: number;
    createdAt: number;
    importance: number;
    category: string;
    memoryTier: MemoryTier;
    summary: string;
    facts: string[];
    emotion: string | null;
    preferences: string[];
    keywords: string[];
    embeddingModel: string | null;
    embedding: number[] | null;
  }): void {
    const now = Math.floor(Date.now() / 1000);
    const decay = defaultDecayRate(params.memoryTier);
    this.db
      .prepare(
        `INSERT INTO memory_fragments (
          voice_log_id, created_at, last_accessed, importance, category, memory_tier, decay_rate,
          summary, facts_json, emotion, preferences_json, keywords_json, embedding_model, embedding_json
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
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
          embedding_json = COALESCE(excluded.embedding_json, memory_fragments.embedding_json)`,
      )
      .run(
        params.voiceLogId,
        params.createdAt,
        now,
        Math.max(1, Math.min(10, Math.round(params.importance))),
        params.category || "general",
        params.memoryTier,
        decay,
        params.summary,
        JSON.stringify(params.facts),
        params.emotion,
        JSON.stringify(params.preferences),
        JSON.stringify(params.keywords),
        params.embeddingModel,
        params.embedding ? JSON.stringify(params.embedding) : null,
      );
  }

  public recordSynthesisAndMarkLogs(params: {
    logIds: number[];
    providerLabel: string;
    modelName: string;
    digestMarkdown: string;
  }): SynthesisRecord {
    const now = Math.floor(Date.now() / 1000);
    const { localDate } = formatLocalDateTime(now);
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO syntheses (created_at, local_date, log_count, provider_label, model_name, digest_markdown)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        )
        .run(
          now,
          localDate,
          params.logIds.length,
          params.providerLabel,
          params.modelName,
          params.digestMarkdown,
        );
      const synthesisId = Number(res.lastInsertRowid);
      const updateStmt = this.db.prepare(
        "UPDATE voice_logs SET synthesized = 1, synthesis_id = ?1 WHERE id = ?2",
      );
      for (const id of params.logIds) {
        updateStmt.run(synthesisId, id);
      }
      return {
        id: synthesisId,
        created_at: now,
        local_date: localDate,
        log_count: params.logIds.length,
        provider_label: params.providerLabel,
        model_name: params.modelName,
        digest_markdown: params.digestMarkdown,
      };
    });
    return tx();
  }

  public fetchCoreMemories(limit = 20): MemoryFragmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_fragments
         WHERE memory_tier = 'core'
         ORDER BY importance DESC, created_at DESC
         LIMIT ?1`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemoryFragment(r));
  }

  public fetchRecentMemories(limit = 20): MemoryFragmentRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM memory_fragments ORDER BY created_at DESC, id DESC LIMIT ?1",
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemoryFragment(r));
  }

  public searchMemories(
    query: string,
    queryVec: number[] | null,
    limit = 16,
  ): ScoredMemory[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_fragments")
      .all() as Array<Record<string, unknown>>;
    const nowSec = Math.floor(Date.now() / 1000);
    const queryTokens = tokenizeForMatch(query);

    const scored: ScoredMemory[] = rows.map((row) => {
      const frag = this.mapMemoryFragment(row);
      const docVec = parseJsonNumberArray(row.embedding_json as string | null);
      const vecScore =
        queryVec && docVec ? cosineSimilarity(queryVec, docVec) : 0;

      const searchableText = [
        frag.summary,
        frag.category,
        frag.facts.join(" "),
        frag.keywords.join(" "),
        frag.preferences.join(" "),
      ].join(" ");
      const lexScore = lexicalSimilarity(queryTokens, searchableText);

      const ageDays = Math.max(0, (nowSec - frag.created_at) / 86400);
      const recencyScore = Math.exp((-frag.decay_rate * ageDays) / 30);
      const importanceScore = Math.max(0, Math.min(1, frag.importance / 10));

      const semanticPart =
        queryVec && docVec ? vecScore * 0.7 + lexScore * 0.3 : lexScore;
      const finalScore =
        semanticPart * 0.55 + recencyScore * 0.25 + importanceScore * 0.2;

      return {
        fragment: frag,
        final_score: finalScore,
        vector_score: vecScore,
        lexical_score: lexScore,
        recency_score: recencyScore,
        importance_score: importanceScore,
      };
    });

    scored.sort((a, b) => b.final_score - a.final_score);
    const top = scored.slice(0, Math.max(1, limit));

    if (top.length > 0) {
      const touchStmt = this.db.prepare(
        "UPDATE memory_fragments SET last_accessed = ?1 WHERE id = ?2",
      );
      for (const item of top) {
        touchStmt.run(nowSec, item.fragment.id);
      }
    }

    return top;
  }

  public searchRelevantLogs(query: string, limit = 15): VoiceLogRecord[] {
    const queryTokens = Array.from(tokenizeForMatch(query)).filter(
      (t) => t.length >= 2,
    );
    const rows = this.db
      .prepare(
        "SELECT * FROM voice_logs ORDER BY timestamp DESC, id DESC LIMIT 200",
      )
      .all() as Array<Record<string, unknown>>;
    const logs = rows.map((r) => this.mapVoiceLog(r));
    if (queryTokens.length === 0) {
      return logs.slice(0, limit);
    }

    const ranked = logs
      .map((log) => {
        const text = (
          log.edited_text ||
          log.processed_text ||
          log.raw_text
        ).toLowerCase();
        let hits = 0;
        for (const tok of queryTokens) {
          if (text.includes(tok)) hits++;
        }
        return { log, hits };
      })
      .sort((a, b) => b.hits - a.hits || b.log.timestamp - a.log.timestamp);

    return ranked.slice(0, limit).map((x) => x.log);
  }

  public appendChatMessage(
    sessionId: string,
    role: "user" | "assistant",
    mode: JarvisMode,
    content: string,
  ): ChatMessageRecord {
    const now = Math.floor(Date.now() / 1000);
    const res = this.db
      .prepare(
        `INSERT INTO chat_messages (session_id, role, mode, content, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .run(sessionId, role, mode, content, now);
    return {
      id: Number(res.lastInsertRowid),
      session_id: sessionId,
      role,
      mode,
      content,
      created_at: now,
    };
  }

  public getChatHistory(sessionId: string, limit = 12): ChatMessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT * FROM chat_messages WHERE session_id = ?1 ORDER BY id DESC LIMIT ?2
        ) ORDER BY id ASC`,
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      session_id: String(r.session_id),
      role: r.role === "assistant" ? "assistant" : "user",
      mode: (r.mode === "recall" || r.mode === "copilot"
        ? r.mode
        : "care") as JarvisMode,
      content: String(r.content),
      created_at: Number(r.created_at),
    }));
  }

  public getStats(): {
    total_logs: number;
    pending_logs: number;
    total_words: number;
    total_memories: number;
    core_memories: number;
    synthesis_count: number;
    last_synthesis_at: number | null;
    dictionary_count: number;
    pending_candidates: number;
  } {
    const logsAgg = this.db
      .prepare(
        `SELECT COUNT(*) AS total_logs,
                COALESCE(SUM(CASE WHEN synthesized = 0 THEN 1 ELSE 0 END), 0) AS pending_logs,
                COALESCE(SUM(word_count), 0) AS total_words
         FROM voice_logs`,
      )
      .get() as {
      total_logs: number;
      pending_logs: number;
      total_words: number;
    };
    const totalMemories = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM memory_fragments").get() as {
        cnt: number;
      }
    ).cnt;
    const coreMemories = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM memory_fragments WHERE memory_tier = 'core'",
        )
        .get() as {
        cnt: number;
      }
    ).cnt;
    const synthAgg = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at FROM syntheses",
      )
      .get() as { cnt: number; last_at: number | null };
    const dictionaryCount = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM correction_entries")
        .get() as { cnt: number }
    ).cnt;
    const pendingCandidates = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM correction_candidates WHERE status = 'pending'",
        )
        .get() as {
        cnt: number;
      }
    ).cnt;
    return {
      total_logs: logsAgg.total_logs,
      pending_logs: logsAgg.pending_logs,
      total_words: logsAgg.total_words,
      total_memories: totalMemories,
      core_memories: coreMemories,
      synthesis_count: synthAgg.cnt,
      last_synthesis_at: synthAgg.last_at ?? null,
      dictionary_count: dictionaryCount,
      pending_candidates: pendingCandidates,
    };
  }

  public getMemoryStats(): {
    total_fragments: number;
    embedded_fragments: number;
    core_count: number;
    standard_count: number;
    volatile_count: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total_fragments,
                COALESCE(SUM(CASE WHEN embedding_json IS NOT NULL THEN 1 ELSE 0 END), 0) AS embedded_fragments,
                COALESCE(SUM(CASE WHEN memory_tier = 'core' THEN 1 ELSE 0 END), 0) AS core_count,
                COALESCE(SUM(CASE WHEN memory_tier = 'standard' THEN 1 ELSE 0 END), 0) AS standard_count,
                COALESCE(SUM(CASE WHEN memory_tier = 'volatile' THEN 1 ELSE 0 END), 0) AS volatile_count
         FROM memory_fragments`,
      )
      .get() as {
      total_fragments: number;
      embedded_fragments: number;
      core_count: number;
      standard_count: number;
      volatile_count: number;
    };
    return row;
  }

  public getRecentSyntheses(limit = 10): SynthesisRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, created_at, local_date, log_count, provider_label, model_name, digest_markdown
         FROM syntheses
         ORDER BY id DESC
         LIMIT ?1`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      created_at: Number(r.created_at),
      local_date: String(r.local_date),
      log_count: Number(r.log_count),
      provider_label: String(r.provider_label),
      model_name: String(r.model_name),
      digest_markdown: String(r.digest_markdown),
    }));
  }

  private mapVoiceLog(row: Record<string, unknown>): VoiceLogRecord {
    return {
      id: Number(row.id),
      event_uuid: String(row.event_uuid),
      device_id: String(row.device_id),
      device_name: row.device_name ? String(row.device_name) : null,
      platform: normalizePlatform(String(row.platform)),
      timestamp: Number(row.timestamp),
      local_date: String(row.local_date),
      local_time: String(row.local_time),
      mode: normalizeMode(String(row.mode)),
      raw_text: String(row.raw_text),
      processed_text: row.processed_text ? String(row.processed_text) : null,
      edited_text: row.edited_text ? String(row.edited_text) : null,
      language: row.language ? String(row.language) : null,
      active_app: row.active_app ? String(row.active_app) : null,
      audio_duration_ms: Number(row.audio_duration_ms ?? 0),
      word_count: Number(row.word_count ?? 0),
      synthesized: Number(row.synthesized ?? 0) === 1,
      synthesis_id:
        row.synthesis_id !== null && row.synthesis_id !== undefined
          ? Number(row.synthesis_id)
          : null,
    };
  }

  private mapMemoryFragment(
    row: Record<string, unknown>,
  ): MemoryFragmentRecord {
    const tierRaw = String(row.memory_tier ?? "standard");
    const tier: MemoryTier =
      tierRaw === "core" || tierRaw === "volatile" ? tierRaw : "standard";
    return {
      id: Number(row.id),
      voice_log_id: Number(row.voice_log_id),
      created_at: Number(row.created_at),
      last_accessed: Number(row.last_accessed),
      importance: Number(row.importance ?? 5),
      category: String(row.category ?? "general"),
      memory_tier: tier,
      decay_rate: Number(row.decay_rate ?? 1.0),
      summary: String(row.summary ?? ""),
      facts: parseJsonStringArray(row.facts_json as string | null),
      emotion: row.emotion ? String(row.emotion) : null,
      preferences: parseJsonStringArray(row.preferences_json as string | null),
      keywords: parseJsonStringArray(row.keywords_json as string | null),
      embedding_model: row.embedding_model ? String(row.embedding_model) : null,
      has_embedding: Boolean(row.embedding_json),
    };
  }

  private normalizeTerm(term: string): string {
    return term.trim().split(/\s+/).join(" ");
  }

  private normalizeMatchMode(
    mode: string | undefined,
    wrong: string,
  ): MatchMode {
    if (mode === "exact" || mode === "jamo_fuzzy" || mode === "regex") {
      return mode;
    }
    const hasHangul = /[\uac00-\ud7a3]/.test(wrong);
    return hasHangul && [...wrong].length >= 3 ? "jamo_fuzzy" : "exact";
  }

  private normalizeEntrySource(source?: string): EntrySource {
    if (
      source === "history_edit" ||
      source === "auto_learned" ||
      source === "ai_review"
    ) {
      return source;
    }
    return "manual";
  }

  private mapCorrectionEntry(
    row: Record<string, unknown>,
  ): CorrectionEntryRecord {
    return {
      id: String(row.id),
      wrong: String(row.wrong),
      correct: String(row.correct),
      match_mode: this.normalizeMatchMode(
        String(row.match_mode),
        String(row.wrong),
      ),
      case_sensitive: Number(row.case_sensitive ?? 0) === 1,
      enabled: Number(row.enabled ?? 1) === 1,
      hit_count: Number(row.hit_count ?? 0),
      source: this.normalizeEntrySource(String(row.source)),
      notes: row.notes ? String(row.notes) : null,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  private mapCorrectionCandidate(
    row: Record<string, unknown>,
  ): CorrectionCandidateRecord {
    const confRaw = String(row.confidence ?? "medium");
    const confidence: CandidateConfidence =
      confRaw === "high" || confRaw === "low" ? confRaw : "medium";
    const catRaw = String(row.category ?? "typo");
    const category: CandidateCategory =
      catRaw === "proper_noun" || catRaw === "spacing_grammar"
        ? catRaw
        : "typo";
    const statusRaw = String(row.status ?? "pending");
    const status: CandidateStatus =
      statusRaw === "approved" || statusRaw === "ignored"
        ? statusRaw
        : "pending";
    return {
      id: Number(row.id),
      wrong: String(row.wrong),
      correct: String(row.correct),
      suggested_mode: this.normalizeMatchMode(
        String(row.suggested_mode),
        String(row.wrong),
      ),
      confidence,
      category,
      reason: row.reason ? String(row.reason) : null,
      sample_before: row.sample_before ? String(row.sample_before) : null,
      sample_after: row.sample_after ? String(row.sample_after) : null,
      voice_log_id:
        row.voice_log_id !== null && row.voice_log_id !== undefined
          ? Number(row.voice_log_id)
          : null,
      occurrence_count: Number(row.occurrence_count ?? 1),
      status,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  public listCorrectionEntries(): CorrectionEntryRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM correction_entries ORDER BY updated_at DESC, created_at DESC",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCorrectionEntry(r));
  }

  public upsertCorrectionEntry(input: {
    id?: string;
    wrong: string;
    correct: string;
    match_mode?: MatchMode;
    case_sensitive?: boolean;
    enabled?: boolean;
    source?: EntrySource;
    notes?: string | null;
    hit_count?: number;
  }): CorrectionEntryRecord {
    const wrong = this.normalizeTerm(input.wrong);
    const correct = this.normalizeTerm(input.correct);
    if (!wrong) throw new Error("Misrecognized term cannot be empty.");
    if (!correct) throw new Error("Replacement term cannot be empty.");
    if (wrong === correct) {
      throw new Error(
        "Misrecognized and replacement terms cannot be identical.",
      );
    }
    if (wrong.length > 120 || correct.length > 120) {
      throw new Error("Term length must be 120 characters or fewer.");
    }

    const matchMode = this.normalizeMatchMode(input.match_mode, wrong);
    if (matchMode === "regex") {
      new RegExp(wrong);
    }
    const caseSensitive = Boolean(input.case_sensitive);
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
    const notes = input.notes?.trim() ? input.notes.trim() : null;
    const now = Math.floor(Date.now() / 1000);

    const existingRows = this.db
      .prepare(
        "SELECT * FROM correction_entries WHERE match_mode = ?1 AND case_sensitive = ?2",
      )
      .all(matchMode, caseSensitive ? 1 : 0) as Array<Record<string, unknown>>;
    const existing = existingRows.find((r) => {
      const w = String(r.wrong);
      return caseSensitive
        ? w === wrong
        : w.toLowerCase() === wrong.toLowerCase();
    });

    if (existing) {
      const id = String(existing.id);
      const nextNotes =
        notes ?? (existing.notes ? String(existing.notes) : null);
      this.db
        .prepare(
          `UPDATE correction_entries
           SET wrong = ?1, correct = ?2, enabled = ?3, notes = ?4, updated_at = ?5
           WHERE id = ?6`,
        )
        .run(wrong, correct, enabled ? 1 : 0, nextNotes, now, id);
      const updated = this.db
        .prepare("SELECT * FROM correction_entries WHERE id = ?1")
        .get(id) as Record<string, unknown>;
      return this.mapCorrectionEntry(updated);
    }

    const id =
      input.id?.trim() ||
      `srv_dict_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const source = this.normalizeEntrySource(input.source);
    const hitCount = Math.max(0, Math.floor(input.hit_count ?? 0));
    this.db
      .prepare(
        `INSERT INTO correction_entries (
          id, wrong, correct, match_mode, case_sensitive, enabled, hit_count, source, notes, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      )
      .run(
        id,
        wrong,
        correct,
        matchMode,
        caseSensitive ? 1 : 0,
        enabled ? 1 : 0,
        hitCount,
        source,
        notes,
        now,
        now,
      );
    const inserted = this.db
      .prepare("SELECT * FROM correction_entries WHERE id = ?1")
      .get(id) as Record<string, unknown>;
    return this.mapCorrectionEntry(inserted);
  }

  public updateCorrectionEntry(
    id: string,
    patch: {
      wrong?: string;
      correct?: string;
      match_mode?: MatchMode;
      case_sensitive?: boolean;
      enabled?: boolean;
      notes?: string | null;
    },
  ): CorrectionEntryRecord | null {
    const existing = this.db
      .prepare("SELECT * FROM correction_entries WHERE id = ?1")
      .get(id) as Record<string, unknown> | null;
    if (!existing) return null;

    const current = this.mapCorrectionEntry(existing);
    const wrong =
      patch.wrong !== undefined
        ? this.normalizeTerm(patch.wrong)
        : current.wrong;
    const correct =
      patch.correct !== undefined
        ? this.normalizeTerm(patch.correct)
        : current.correct;
    if (!wrong || !correct) {
      throw new Error("Both misrecognized and replacement terms are required.");
    }
    if (wrong === correct) {
      throw new Error(
        "Misrecognized and replacement terms cannot be identical.",
      );
    }
    const matchMode = patch.match_mode ?? current.match_mode;
    if (matchMode === "regex") {
      new RegExp(wrong);
    }
    const caseSensitive = patch.case_sensitive ?? current.case_sensitive;
    const enabled = patch.enabled ?? current.enabled;
    const notes =
      patch.notes !== undefined
        ? patch.notes?.trim()
          ? patch.notes.trim()
          : null
        : current.notes;
    const now = Math.floor(Date.now() / 1000);

    this.db
      .prepare(
        `UPDATE correction_entries
         SET wrong = ?1, correct = ?2, match_mode = ?3, case_sensitive = ?4, enabled = ?5, notes = ?6, updated_at = ?7
         WHERE id = ?8`,
      )
      .run(
        wrong,
        correct,
        matchMode,
        caseSensitive ? 1 : 0,
        enabled ? 1 : 0,
        notes,
        now,
        id,
      );

    const row = this.db
      .prepare("SELECT * FROM correction_entries WHERE id = ?1")
      .get(id) as Record<string, unknown>;
    return this.mapCorrectionEntry(row);
  }

  public deleteCorrectionEntry(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM correction_entries WHERE id = ?1")
      .run(id);
    return res.changes > 0;
  }

  public importCorrectionEntries(
    incoming: Array<{
      id?: string;
      wrong: string;
      correct: string;
      match_mode?: MatchMode;
      case_sensitive?: boolean;
      enabled?: boolean;
      source?: EntrySource;
      notes?: string | null;
      hit_count?: number;
    }>,
  ): {
    added: number;
    updated: number;
    skipped: number;
    entries: CorrectionEntryRecord[];
  } {
    let added = 0;
    let updated = 0;
    let skipped = 0;

    const beforeIds = new Set(this.listCorrectionEntries().map((e) => e.id));
    for (const item of incoming) {
      try {
        const beforeCount = this.listCorrectionEntries().length;
        const entry = this.upsertCorrectionEntry(item);
        if (
          !beforeIds.has(entry.id) &&
          this.listCorrectionEntries().length > beforeCount
        ) {
          added++;
          beforeIds.add(entry.id);
        } else {
          updated++;
        }
      } catch {
        skipped++;
      }
    }

    return { added, updated, skipped, entries: this.listCorrectionEntries() };
  }

  public listCorrectionCandidates(
    status: CandidateStatus | "all" = "pending",
    limit = 100,
  ): CorrectionCandidateRecord[] {
    const safeLimit = Math.max(1, Math.min(300, limit));
    if (status === "all") {
      const rows = this.db
        .prepare(
          "SELECT * FROM correction_candidates ORDER BY occurrence_count DESC, updated_at DESC LIMIT ?1",
        )
        .all(safeLimit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapCorrectionCandidate(r));
    }
    const rows = this.db
      .prepare(
        "SELECT * FROM correction_candidates WHERE status = ?1 ORDER BY occurrence_count DESC, updated_at DESC LIMIT ?2",
      )
      .all(status, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCorrectionCandidate(r));
  }

  public enqueueCorrectionCandidate(input: {
    wrong: string;
    correct: string;
    suggested_mode?: MatchMode;
    confidence?: CandidateConfidence;
    category?: CandidateCategory;
    reason?: string | null;
    sample_before?: string | null;
    sample_after?: string | null;
    voice_log_id?: number | null;
    force?: boolean;
  }): {
    candidate: CorrectionCandidateRecord | null;
    queued: boolean;
    reason: string;
  } {
    const wrong = this.normalizeTerm(input.wrong);
    const correct = this.normalizeTerm(input.correct);
    if (
      !wrong ||
      !correct ||
      wrong === correct ||
      wrong.length > 120 ||
      correct.length > 120
    ) {
      return { candidate: null, queued: false, reason: "invalid" };
    }

    const wrongLower = wrong.toLowerCase();
    const correctLower = correct.toLowerCase();

    const existingDict = this.listCorrectionEntries().find(
      (e) =>
        e.wrong.toLowerCase() === wrongLower &&
        e.correct.toLowerCase() === correctLower,
    );
    if (existingDict) {
      return {
        candidate: null,
        queued: false,
        reason: "already_in_dictionary",
      };
    }

    const existingRows = this.db
      .prepare(
        "SELECT * FROM correction_candidates WHERE LOWER(wrong) = ?1 AND LOWER(correct) = ?2",
      )
      .all(wrongLower, correctLower) as Array<Record<string, unknown>>;

    const ignored = existingRows.find((r) => String(r.status) === "ignored");
    if (ignored && !input.force) {
      return { candidate: null, queued: false, reason: "ignored" };
    }

    const now = Math.floor(Date.now() / 1000);
    const suggestedMode = this.normalizeMatchMode(input.suggested_mode, wrong);
    const confidence: CandidateConfidence =
      input.confidence === "high" || input.confidence === "low"
        ? input.confidence
        : "medium";
    const category: CandidateCategory =
      input.category === "proper_noun" || input.category === "spacing_grammar"
        ? input.category
        : "typo";
    const reason = input.reason?.trim() || null;
    const sampleBefore = input.sample_before?.trim() || null;
    const sampleAfter = input.sample_after?.trim() || null;

    const pending = existingRows.find((r) => String(r.status) === "pending");
    if (pending) {
      const id = Number(pending.id);
      const nextCount = Number(pending.occurrence_count ?? 1) + 1;
      const confRank = (c: string) =>
        c === "high" ? 3 : c === "medium" ? 2 : 1;
      const bestConf =
        confRank(confidence) >= confRank(String(pending.confidence ?? "medium"))
          ? confidence
          : String(pending.confidence);

      this.db
        .prepare(
          `UPDATE correction_candidates
           SET occurrence_count = ?1,
               confidence = ?2,
               category = ?3,
               reason = COALESCE(?4, reason),
               sample_before = COALESCE(?5, sample_before),
               sample_after = COALESCE(?6, sample_after),
               voice_log_id = COALESCE(?7, voice_log_id),
               updated_at = ?8
           WHERE id = ?9`,
        )
        .run(
          nextCount,
          bestConf,
          category,
          reason,
          sampleBefore,
          sampleAfter,
          input.voice_log_id ?? null,
          now,
          id,
        );
      const row = this.db
        .prepare("SELECT * FROM correction_candidates WHERE id = ?1")
        .get(id) as Record<string, unknown>;
      return {
        candidate: this.mapCorrectionCandidate(row),
        queued: true,
        reason: "updated_existing",
      };
    }

    const res = this.db
      .prepare(
        `INSERT INTO correction_candidates (
          wrong, correct, suggested_mode, confidence, category, reason,
          sample_before, sample_after, voice_log_id, occurrence_count, status, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, 'pending', ?10, ?11)`,
      )
      .run(
        wrong,
        correct,
        suggestedMode,
        confidence,
        category,
        reason,
        sampleBefore,
        sampleAfter,
        input.voice_log_id ?? null,
        now,
        now,
      );
    const row = this.db
      .prepare("SELECT * FROM correction_candidates WHERE id = ?1")
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return {
      candidate: this.mapCorrectionCandidate(row),
      queued: true,
      reason: "inserted",
    };
  }

  public resolveCorrectionCandidate(
    id: number,
    params: {
      action: "approve" | "ignore";
      wrong?: string;
      correct?: string;
      match_mode?: MatchMode;
      notes?: string | null;
    },
  ): { candidate: CorrectionCandidateRecord; entry?: CorrectionEntryRecord } {
    const existing = this.db
      .prepare("SELECT * FROM correction_candidates WHERE id = ?1")
      .get(id) as Record<string, unknown> | null;
    if (!existing) {
      throw new Error(`Correction candidate ${id} not found.`);
    }
    const current = this.mapCorrectionCandidate(existing);
    const now = Math.floor(Date.now() / 1000);

    if (params.action === "ignore") {
      this.db
        .prepare(
          "UPDATE correction_candidates SET status = 'ignored', updated_at = ?1 WHERE id = ?2",
        )
        .run(now, id);
      const updated = this.db
        .prepare("SELECT * FROM correction_candidates WHERE id = ?1")
        .get(id) as Record<string, unknown>;
      return { candidate: this.mapCorrectionCandidate(updated) };
    }

    const finalWrong =
      params.wrong !== undefined
        ? this.normalizeTerm(params.wrong)
        : current.wrong;
    const finalCorrect =
      params.correct !== undefined
        ? this.normalizeTerm(params.correct)
        : current.correct;
    const finalMode = params.match_mode ?? current.suggested_mode;
    const notes = params.notes !== undefined ? params.notes : current.reason;

    const entry = this.upsertCorrectionEntry({
      wrong: finalWrong,
      correct: finalCorrect,
      match_mode: finalMode,
      source: "ai_review",
      notes,
      enabled: true,
    });

    this.db
      .prepare(
        `UPDATE correction_candidates
         SET wrong = ?1, correct = ?2, suggested_mode = ?3, status = 'approved', updated_at = ?4
         WHERE id = ?5`,
      )
      .run(entry.wrong, entry.correct, entry.match_mode, now, id);

    const updated = this.db
      .prepare("SELECT * FROM correction_candidates WHERE id = ?1")
      .get(id) as Record<string, unknown>;
    return { candidate: this.mapCorrectionCandidate(updated), entry };
  }

  public getVoiceLogsByIds(ids: number[]): VoiceLogRecord[] {
    const validIds = ids.filter((id) => Number.isInteger(id) && id > 0);
    if (validIds.length === 0) return [];
    const placeholders = validIds.map((_, i) => `?${i + 1}`).join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM voice_logs WHERE id IN (${placeholders}) ORDER BY timestamp DESC`,
      )
      .all(...validIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVoiceLog(r));
  }

  public getUnanalyzedVoiceLogsForSpellcheck(limit = 20): VoiceLogRecord[] {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM voice_logs
         WHERE COALESCE(spellcheck_analyzed, 0) = 0
         ORDER BY timestamp DESC, id DESC
         LIMIT ?1`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVoiceLog(r));
  }

  public markVoiceLogsSpellcheckAnalyzed(ids: number[]): void {
    const validIds = ids.filter((id) => Number.isInteger(id) && id > 0);
    if (validIds.length === 0) return;
    const placeholders = validIds.map((_, i) => `?${i + 1}`).join(", ");
    this.db
      .prepare(
        `UPDATE voice_logs SET spellcheck_analyzed = 1 WHERE id IN (${placeholders})`,
      )
      .run(...validIds);
  }

  public countUnanalyzedLogsForSpellcheck(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM voice_logs WHERE COALESCE(spellcheck_analyzed, 0) = 0",
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  private getSetting(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM server_settings WHERE key = ?1")
      .get(key) as { value: string } | null;
    return row ? row.value : null;
  }

  private setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO server_settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  public getSpellcheckSettings(): {
    auto_collect_enabled: boolean;
    auto_collect_every: number;
    unanalyzed_logs: number;
  } {
    const enabledRaw = this.getSetting("auto_spellcheck_collect");
    const everyRaw = Number(this.getSetting("auto_spellcheck_every") || "10");
    return {
      auto_collect_enabled: enabledRaw !== "false",
      auto_collect_every: Number.isFinite(everyRaw)
        ? Math.max(3, Math.min(50, Math.floor(everyRaw)))
        : 10,
      unanalyzed_logs: this.countUnanalyzedLogsForSpellcheck(),
    };
  }

  public setSpellcheckSettings(patch: {
    auto_collect_enabled?: boolean;
    auto_collect_every?: number;
  }): {
    auto_collect_enabled: boolean;
    auto_collect_every: number;
    unanalyzed_logs: number;
  } {
    if (patch.auto_collect_enabled !== undefined) {
      this.setSetting(
        "auto_spellcheck_collect",
        patch.auto_collect_enabled ? "true" : "false",
      );
    }
    if (
      patch.auto_collect_every !== undefined &&
      Number.isFinite(patch.auto_collect_every)
    ) {
      const clamped = Math.max(
        3,
        Math.min(50, Math.floor(patch.auto_collect_every)),
      );
      this.setSetting("auto_spellcheck_every", String(clamped));
    }
    return this.getSpellcheckSettings();
  }

  public getVoiceTriggerConfig(): VoiceTriggerConfig {
    const raw = this.getSetting("voice_trigger_config");
    if (!raw) {
      return defaultVoiceTriggerConfig();
    }
    try {
      const parsed = JSON.parse(raw) as Partial<VoiceTriggerConfig>;
      const fallback = defaultVoiceTriggerConfig();
      const wakeWords = Array.isArray(parsed.wake_words)
        ? normalizePhraseList(parsed.wake_words)
        : fallback.wake_words;
      const rules = Array.isArray(parsed.rules)
        ? parsed.rules.map((r, idx) => normalizeVoiceTriggerRule(r, idx))
        : fallback.rules;
      return {
        version: typeof parsed.version === "number" ? parsed.version : 1,
        updated_at:
          typeof parsed.updated_at === "number"
            ? parsed.updated_at
            : Math.floor(Date.now() / 1000),
        configured: true,
        enabled:
          typeof parsed.enabled === "boolean"
            ? parsed.enabled
            : fallback.enabled,
        wake_words: wakeWords,
        rules,
      };
    } catch {
      return defaultVoiceTriggerConfig();
    }
  }

  public setVoiceTriggerConfig(
    patch: Partial<VoiceTriggerConfig>,
  ): VoiceTriggerConfig {
    const current = this.getVoiceTriggerConfig();
    const next: VoiceTriggerConfig = {
      version: current.version,
      updated_at: Math.floor(Date.now() / 1000),
      configured: true,
      enabled:
        typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
      wake_words: Array.isArray(patch.wake_words)
        ? normalizePhraseList(patch.wake_words)
        : current.wake_words,
      rules: Array.isArray(patch.rules)
        ? patch.rules.map((r, idx) => normalizeVoiceTriggerRule(r, idx))
        : current.rules,
    };
    this.setSetting("voice_trigger_config", JSON.stringify(next));
    return next;
  }
}
