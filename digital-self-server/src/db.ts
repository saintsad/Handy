import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ChatMessageRecord,
  JarvisMode,
  MemoryFragmentRecord,
  MemoryTier,
  PlatformKind,
  ScoredMemory,
  SynthesisRecord,
  VoiceCaptureMode,
  VoiceLogInput,
  VoiceLogRecord,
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

export function formatLocalDateTime(unixSec: number): { localDate: string; localTime: string } {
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
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === "number") : null;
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
  for (const part of normalized.split(/[\s,.!?;:'"()[\]{}<>/\\|@#$%^&*_+=~`-]+/)) {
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
    `);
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

  public insertVoiceLogIfNew(input: VoiceLogInput): { inserted: boolean; duplicate: boolean; record?: VoiceLogRecord } {
    const raw = input.raw_text?.trim() ?? "";
    if (!raw) {
      return { inserted: false, duplicate: false };
    }
    const now = Math.floor(Date.now() / 1000);
    const ts = typeof input.timestamp === "number" && input.timestamp > 0 ? Math.floor(input.timestamp) : now;
    const { localDate, localTime } = formatLocalDateTime(ts);
    const effectiveText = (input.edited_text ?? input.processed_text ?? raw).trim();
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
      now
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
    onlyPending = false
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
        `(v.raw_text LIKE ?${pIdx} OR COALESCE(v.processed_text, '') LIKE ?${pIdx} OR COALESCE(v.edited_text, '') LIKE ?${pIdx} OR COALESCE(v.active_app, '') LIKE ?${pIdx} OR COALESCE(m.summary, '') LIKE ?${pIdx})`
      );
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM voice_logs v
         LEFT JOIN memory_fragments m ON m.voice_log_id = v.id
         ${whereSql}`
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
         LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`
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
    const info = this.db.prepare("DELETE FROM voice_logs WHERE id = ?1").run(id);
    return info.changes > 0;
  }

  public listPendingVoiceLogs(limit = 40): VoiceLogRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM voice_logs WHERE synthesized = 0 ORDER BY timestamp ASC, id ASC LIMIT ?1")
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
         WHERE voice_log_id IN (${placeholders})`
      )
      .all(...logIds) as Array<{ voice_log_id: number; has_emb: number }>;
    for (const row of rows) {
      map.set(Number(row.voice_log_id), Number(row.has_emb) === 1);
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
          embedding_json = COALESCE(excluded.embedding_json, memory_fragments.embedding_json)`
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
        params.embedding ? JSON.stringify(params.embedding) : null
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
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
        )
        .run(now, localDate, params.logIds.length, params.providerLabel, params.modelName, params.digestMarkdown);
      const synthesisId = Number(res.lastInsertRowid);
      const updateStmt = this.db.prepare(
        "UPDATE voice_logs SET synthesized = 1, synthesis_id = ?1 WHERE id = ?2"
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
         LIMIT ?1`
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemoryFragment(r));
  }

  public fetchRecentMemories(limit = 20): MemoryFragmentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_fragments ORDER BY created_at DESC, id DESC LIMIT ?1")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemoryFragment(r));
  }

  public searchMemories(query: string, queryVec: number[] | null, limit = 16): ScoredMemory[] {
    const rows = this.db.prepare("SELECT * FROM memory_fragments").all() as Array<Record<string, unknown>>;
    const nowSec = Math.floor(Date.now() / 1000);
    const queryTokens = tokenizeForMatch(query);

    const scored: ScoredMemory[] = rows.map((row) => {
      const frag = this.mapMemoryFragment(row);
      const docVec = parseJsonNumberArray(row.embedding_json as string | null);
      const vecScore = queryVec && docVec ? cosineSimilarity(queryVec, docVec) : 0;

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

      const semanticPart = queryVec && docVec ? vecScore * 0.7 + lexScore * 0.3 : lexScore;
      const finalScore = semanticPart * 0.55 + recencyScore * 0.25 + importanceScore * 0.2;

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
      const touchStmt = this.db.prepare("UPDATE memory_fragments SET last_accessed = ?1 WHERE id = ?2");
      for (const item of top) {
        touchStmt.run(nowSec, item.fragment.id);
      }
    }

    return top;
  }

  public searchRelevantLogs(query: string, limit = 15): VoiceLogRecord[] {
    const queryTokens = Array.from(tokenizeForMatch(query)).filter((t) => t.length >= 2);
    const rows = this.db
      .prepare("SELECT * FROM voice_logs ORDER BY timestamp DESC, id DESC LIMIT 200")
      .all() as Array<Record<string, unknown>>;
    const logs = rows.map((r) => this.mapVoiceLog(r));
    if (queryTokens.length === 0) {
      return logs.slice(0, limit);
    }

    const ranked = logs
      .map((log) => {
        const text = (log.edited_text || log.processed_text || log.raw_text).toLowerCase();
        let hits = 0;
        for (const tok of queryTokens) {
          if (text.includes(tok)) hits++;
        }
        return { log, hits };
      })
      .sort((a, b) => b.hits - a.hits || b.log.timestamp - a.log.timestamp);

    return ranked.slice(0, limit).map((x) => x.log);
  }

  public appendChatMessage(sessionId: string, role: "user" | "assistant", mode: JarvisMode, content: string): ChatMessageRecord {
    const now = Math.floor(Date.now() / 1000);
    const res = this.db
      .prepare(
        `INSERT INTO chat_messages (session_id, role, mode, content, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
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
        ) ORDER BY id ASC`
      )
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      session_id: String(r.session_id),
      role: r.role === "assistant" ? "assistant" : "user",
      mode: (r.mode === "recall" || r.mode === "copilot" ? r.mode : "care") as JarvisMode,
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
  } {
    const logsAgg = this.db
      .prepare(
        `SELECT COUNT(*) AS total_logs,
                COALESCE(SUM(CASE WHEN synthesized = 0 THEN 1 ELSE 0 END), 0) AS pending_logs,
                COALESCE(SUM(word_count), 0) AS total_words
         FROM voice_logs`
      )
      .get() as { total_logs: number; pending_logs: number; total_words: number };
    const totalMemories = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM memory_fragments").get() as { cnt: number }
    ).cnt;
    const coreMemories = (
      this.db.prepare("SELECT COUNT(*) AS cnt FROM memory_fragments WHERE memory_tier = 'core'").get() as {
        cnt: number;
      }
    ).cnt;
    const synthAgg = this.db
      .prepare("SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at FROM syntheses")
      .get() as { cnt: number; last_at: number | null };
    return {
      total_logs: logsAgg.total_logs,
      pending_logs: logsAgg.pending_logs,
      total_words: logsAgg.total_words,
      total_memories: totalMemories,
      core_memories: coreMemories,
      synthesis_count: synthAgg.cnt,
      last_synthesis_at: synthAgg.last_at ?? null,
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
         FROM memory_fragments`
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
         LIMIT ?1`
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
      synthesis_id: row.synthesis_id !== null && row.synthesis_id !== undefined ? Number(row.synthesis_id) : null,
    };
  }

  private mapMemoryFragment(row: Record<string, unknown>): MemoryFragmentRecord {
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
}
