import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DigitalSelfStore } from "./db";
import { LlmGateway, type LlmChatMessage } from "./llm";
import type {
  AskResult,
  BatchIngestResult,
  ChatResult,
  DigitalSelfSnapshot,
  JarvisMode,
  MemoryTier,
  SynthesisProgress,
  SynthesizeResult,
  VoiceLogInput,
  VoiceLogRecord,
} from "./types";

interface ExtractedFragmentJson {
  summary?: string;
  facts?: string[];
  emotion?: string | null;
  preferences?: string[];
  keywords?: string[];
  category?: string;
  importance?: number;
  memory_tier?: MemoryTier;
}

function effectiveText(log: VoiceLogRecord): string {
  return (log.edited_text || log.processed_text || log.raw_text).trim();
}

function parseJsonObjectFromLlm(raw: string): ExtractedFragmentJson | null {
  const cleaned = raw
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as ExtractedFragmentJson;
  } catch {
    return null;
  }
}

/** Deterministic local extraction when no LLM is configured yet. */
function heuristicExtract(log: VoiceLogRecord): Required<ExtractedFragmentJson> {
  const text = effectiveText(log);
  const words = text.split(/\s+/).filter((w) => w.length >= 2);
  const keywords = Array.from(new Set(words.slice(0, 6)));

  let category = "daily_life";
  let tier: MemoryTier = "standard";
  let importance = 5;

  if (/(원칙|가치관|중요|목표|철학|앞으로|꼭|항상)/.test(text)) {
    category = "values";
    tier = "core";
    importance = 8;
  } else if (/(프로젝트|개발|서버|안드로이드|앱|코드|기획|작업|회의)/.test(text)) {
    category = "work_project";
    tier = "standard";
    importance = 7;
  } else if (/(피곤|스트레스|기분|힘들|좋아|행복|불안|걱정|수면)/.test(text)) {
    category = "emotion";
    tier = "standard";
    importance = 6;
  } else if (log.mode === "thought_capture") {
    category = "idea";
    importance = 6;
  }

  return {
    summary: text.length > 140 ? `${text.slice(0, 140)}...` : text,
    facts: [text],
    emotion: /(피곤|스트레스|힘들|걱정)/.test(text)
      ? "strained"
      : /(좋|기쁘|재밌|기대)/.test(text)
        ? "positive"
        : null,
    preferences: [],
    keywords,
    category,
    importance,
    memory_tier: tier,
  };
}

function buildHeuristicPersonaUpdate(currentPersona: string, logs: VoiceLogRecord[]): string {
  const additions = logs
    .slice(-10)
    .map((l) => `- [${l.local_date} ${l.local_time} | ${l.platform}/${l.mode}] ${effectiveText(l)}`);

  const marker = "## Recent Captured Notes (Offline Sync)";
  const cleanBase = currentPersona.split(marker)[0].trimEnd();
  return `${cleanBase}\n\n${marker}\n${additions.join("\n")}\n`;
}

function buildModeSystemInstruction(mode: JarvisMode): string {
  switch (mode) {
    case "recall":
      return [
        "You are the user's Digital Self memory recall assistant.",
        "Answer strictly based on their Persona profile, retrieved memory fragments, and voice logs.",
        "Cite dates, platforms, or recurring patterns when helpful. State clearly if recorded memories lack evidence.",
      ].join(" ");
    case "copilot":
      return [
        "You are the user's personal AI copilot ('Jarvis') shaped by their Digital Self.",
        "Use their communication style, active projects, preferences, and decision principles to draft text, make decisions, or organize ideas tailored specifically to them.",
      ].join(" ");
    case "care":
    default:
      return [
        "You are 'Jarvis', the user's personal, sovereign AI companion built on top of their Digital Self.",
        "You know their values, ongoing projects, emotional patterns, and habits from their voice memories.",
        "Be warm, concise, honest, and genuinely helpful—care for their energy/focus, notice recurring themes, and offer practical next steps grounded in their real context.",
      ].join(" ");
  }
}

export type ProgressSnapshot = {
  progress: SynthesisProgress;
  stats: ReturnType<DigitalSelfStore["getStats"]>;
};

export type ProgressListener = (snapshot: ProgressSnapshot) => void;

export class DigitalSelfEngine {
  private progress: SynthesisProgress;
  private readonly listeners = new Set<ProgressListener>();

  constructor(
    public readonly store: DigitalSelfStore,
    public readonly llm: LlmGateway
  ) {
    const stats = this.store.getStats();
    this.progress = {
      running: false,
      phase: "idle",
      batch_index: 0,
      total_batches: 0,
      batch_total: 0,
      batch_completed: 0,
      overall_target: 0,
      overall_completed: 0,
      extracted_count: 0,
      embedded_count: 0,
      reused_count: 0,
      remaining_pending: stats.pending_logs,
      started_at: null,
      updated_at: null,
      last_message: "",
    };
  }

  public getProgressSnapshot(): ProgressSnapshot {
    const stats = this.store.getStats();
    return {
      progress: { ...this.progress, remaining_pending: stats.pending_logs },
      stats,
    };
  }

  public subscribeProgress(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitProgress(patch: Partial<SynthesisProgress>): void {
    const stats = this.store.getStats();
    this.progress = {
      ...this.progress,
      ...patch,
      remaining_pending: stats.pending_logs,
      updated_at: Date.now(),
    };
    const snapshot: ProgressSnapshot = {
      progress: { ...this.progress },
      stats,
    };
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore closed stream listeners
      }
    }
  }

  public ingestLogsBatch(logs: VoiceLogInput[]): BatchIngestResult {
    let inserted = 0;
    let duplicates = 0;
    let skippedEmpty = 0;
    const insertedUuids: string[] = [];

    for (const item of logs) {
      if (!item || typeof item.raw_text !== "string" || !item.raw_text.trim()) {
        skippedEmpty++;
        continue;
      }
      const uuid = item.event_uuid?.trim() || randomUUID();
      const res = this.store.insertVoiceLogIfNew({ ...item, event_uuid: uuid });
      if (res.inserted) {
        inserted++;
        insertedUuids.push(uuid);
      } else if (res.duplicate) {
        duplicates++;
      } else {
        skippedEmpty++;
      }
    }

    if (inserted > 0) {
      this.emitProgress({
        last_message: `새 로그 ${inserted}건이 수집되었습니다.`,
      });
    }

    return {
      received: logs.length,
      inserted,
      duplicates,
      skipped_empty: skippedEmpty,
      inserted_uuids: insertedUuids,
    };
  }

  public startBackgroundSynthesis(batchLimit = 40, drainAll = true): {
    started: boolean;
  } & ProgressSnapshot {
    if (this.progress.running) {
      return { started: false, ...this.getProgressSnapshot() };
    }
    void this.synthesizePending(batchLimit, { drainAll }).catch((err) => {
      console.error("[synthesize] background run failed:", err);
    });
    return { started: true, ...this.getProgressSnapshot() };
  }

  public async synthesizePending(
    batchLimit = 40,
    options?: { drainAll?: boolean }
  ): Promise<SynthesizeResult> {
    if (this.progress.running) {
      throw new Error("Synthesis is already in progress.");
    }

    const drainAll = Boolean(options?.drainAll);
    const overallStartedAt = Date.now();
    const initialStats = this.store.getStats();
    const currentPersonaInitial = this.store.readPersonaMarkdown();

    if (initialStats.pending_logs === 0) {
      this.emitProgress({
        running: false,
        phase: "done",
        last_message: "처리할 대기 로그가 없습니다.",
      });
      return {
        synthesized_logs: 0,
        extracted_fragments: 0,
        embedded_fragments: 0,
        remaining_pending: 0,
        synthesis: null,
        persona_markdown: currentPersonaInitial,
      };
    }

    const totalBatches = drainAll ? Math.max(1, Math.ceil(initialStats.pending_logs / batchLimit)) : 1;
    const overallTarget = drainAll
      ? initialStats.pending_logs
      : Math.min(initialStats.pending_logs, batchLimit);

    this.emitProgress({
      running: true,
      phase: "extracting",
      batch_index: 0,
      total_batches: totalBatches,
      batch_total: 0,
      batch_completed: 0,
      overall_target: overallTarget,
      overall_completed: 0,
      extracted_count: 0,
      embedded_count: 0,
      reused_count: 0,
      started_at: overallStartedAt,
      last_message: `총 ${overallTarget}건 학습 통합을 시작합니다...`,
    });

    let lastResult: SynthesizeResult | null = null;
    let totalSynthesized = 0;
    let totalExtracted = 0;
    let totalEmbedded = 0;

    try {
      let batchNumber = 0;
      while (true) {
        const pending = this.store.listPendingVoiceLogs(batchLimit);
        if (pending.length === 0) break;
        batchNumber++;

        const batchStartedAt = Date.now();
        const currentPersona = this.store.readPersonaMarkdown();
        const existingMap = this.store.getExistingFragmentStatusMap(pending.map((l) => l.id));
        const toEnrich = pending.filter((l) => !existingMap.get(l.id));
        const reusedInBatch = pending.length - toEnrich.length;
        const shortTermModel = this.llm.getShortTermModel();

        this.emitProgress({
          phase: "extracting",
          batch_index: batchNumber,
          total_batches: Math.max(totalBatches, batchNumber),
          batch_total: pending.length,
          batch_completed: reusedInBatch,
          overall_completed: this.progress.overall_completed + reusedInBatch,
          reused_count: this.progress.reused_count + reusedInBatch,
          last_message: `배치 ${batchNumber}/${Math.max(totalBatches, batchNumber)}: 기억 파편 추출 중... (${reusedInBatch}건 재사용)`,
        });

        let batchExtracted = 0;
        let batchEmbedded = 0;
        let providerLabel = "offline-heuristic";
        let modelName = "rule-based-v1";

        const processOneLog = async (log: VoiceLogRecord) => {
          const text = effectiveText(log);
          let meta = heuristicExtract(log);

          if (this.llm.isConfigured()) {
            try {
              const llmRes = await this.llm.complete(
                [
                  {
                    role: "system",
                    content: [
                      "Extract a concise JSON memory fragment from this spoken voice log.",
                      "Return ONLY valid JSON with keys:",
                      '{"summary":"1-sentence summary in speaker language","facts":["atomic fact"],"emotion":"mood or null","preferences":[],"keywords":[],"category":"values|identity|work_project|interest|preference|emotion|schedule|daily_life|relationship|goal","importance":1..10,"memory_tier":"core|standard|volatile"}',
                    ].join("\n"),
                  },
                  {
                    role: "user",
                    content: `[${log.local_date} ${log.local_time} | ${log.platform} | ${log.mode} | app=${log.active_app ?? "unknown"}]\n${text}`,
                  },
                ],
                0.2,
                { modelOverride: shortTermModel, disableThinking: true }
              );
              if (llmRes) {
                providerLabel = llmRes.provider;
                modelName = llmRes.model;
                const parsed = parseJsonObjectFromLlm(llmRes.text);
                if (parsed?.summary) {
                  meta = {
                    summary: parsed.summary,
                    facts: Array.isArray(parsed.facts) ? parsed.facts : [text],
                    emotion: parsed.emotion ?? null,
                    preferences: Array.isArray(parsed.preferences) ? parsed.preferences : [],
                    keywords: Array.isArray(parsed.keywords) ? parsed.keywords : [],
                    category: parsed.category || "general",
                    importance: typeof parsed.importance === "number" ? parsed.importance : 5,
                    memory_tier:
                      parsed.memory_tier === "core" || parsed.memory_tier === "volatile"
                        ? parsed.memory_tier
                        : "standard",
                  };
                }
              }
            } catch (err) {
              console.warn(`[synthesize] fragment extraction fallback for log ${log.id}:`, err);
            }
          }

          let embedding: { model: string; vector: number[] } | null = null;
          if (this.llm.isConfigured()) {
            try {
              const embedInput = `${meta.summary}\nCategory: ${meta.category}\nFacts: ${meta.facts.join("; ")}\nText: ${text}`;
              embedding = await this.llm.embed(embedInput);
            } catch (err) {
              console.warn(`[synthesize] embedding skipped for log ${log.id}:`, err);
            }
          }

          this.store.upsertMemoryFragment({
            voiceLogId: log.id,
            createdAt: log.timestamp,
            importance: meta.importance,
            category: meta.category,
            memoryTier: meta.memory_tier,
            summary: meta.summary,
            facts: meta.facts,
            emotion: meta.emotion,
            preferences: meta.preferences,
            keywords: meta.keywords,
            embeddingModel: embedding?.model ?? null,
            embedding: embedding?.vector ?? null,
          });

          batchExtracted++;
          if (embedding) batchEmbedded++;

          this.emitProgress({
            batch_completed: this.progress.batch_completed + 1,
            overall_completed: this.progress.overall_completed + 1,
            extracted_count: this.progress.extracted_count + 1,
            embedded_count: this.progress.embedded_count + (embedding ? 1 : 0),
            last_message: `배치 ${batchNumber}: 기억 파편 추출 중 (${this.progress.batch_completed + 1}/${pending.length})`,
          });
        };

        const CONCURRENCY = 8;
        for (let i = 0; i < toEnrich.length; i += CONCURRENCY) {
          const chunk = toEnrich.slice(i, i + CONCURRENCY);
          await Promise.all(chunk.map((log) => processOneLog(log)));
        }

        this.emitProgress({
          phase: "merging_persona",
          last_message: `배치 ${batchNumber}: persona.md 통합 반영 중...`,
        });

        let updatedPersona = buildHeuristicPersonaUpdate(currentPersona, pending);
        let digestMarkdown = `Synthesized ${pending.length} voice logs locally.`;

        if (this.llm.isConfigured()) {
          try {
            const logsBlock = pending
              .map(
                (l) =>
                  `- [${l.local_date} ${l.local_time} | ${l.platform} | ${l.mode} | app=${l.active_app ?? "unknown"}] ${effectiveText(l)}`
              )
              .join("\n");
            const synthRes = await this.llm.complete(
              [
                {
                  role: "system",
                  content: [
                    "You maintain the user's living Digital Self profile (`persona.md`).",
                    "Merge the new spoken voice logs into the existing Markdown profile cleanly without losing durable facts.",
                    "Keep the exact section headings (`## Identity & Core Context`, `## Core Values & Decision Principles`, `## Interests, Tastes & Curiosities`, `## Active Projects & Work Context`, `## Communication Style & Preferences`, `## Goals & Open Questions`, `## AI Collaboration Guidelines`).",
                    "Write in the primary language of the user's logs (Korean if logs are in Korean). Return ONLY the updated Markdown starting with `---\\nschema: digital-self/v1\\n---`.",
                  ].join("\n"),
                },
                {
                  role: "user",
                  content: `=== CURRENT PERSONA.MD ===\n${currentPersona}\n\n=== NEW VOICE LOGS (${pending.length}) ===\n${logsBlock}`,
                },
              ],
              0.3
            );
            if (synthRes?.text) {
              providerLabel = synthRes.provider;
              modelName = synthRes.model;
              updatedPersona = synthRes.text;
              digestMarkdown = `Synthesized ${pending.length} logs using ${providerLabel}/${modelName}.`;
            }
          } catch (err) {
            console.warn("[synthesize] persona LLM merge failed, using heuristic update:", err);
          }
        }

        this.store.writePersonaMarkdown(updatedPersona);
        const synthesis = this.store.recordSynthesisAndMarkLogs({
          logIds: pending.map((l) => l.id),
          providerLabel,
          modelName,
          digestMarkdown,
        });

        totalSynthesized += pending.length;
        totalExtracted += batchExtracted;
        totalEmbedded += batchEmbedded;

        const remainingPending = this.store.getStats().pending_logs;
        const elapsedSec = ((Date.now() - batchStartedAt) / 1000).toFixed(1);
        console.log(
          `[synthesize] batch ${batchNumber} processed ${pending.length} logs (${toEnrich.length} newly extracted, ${reusedInBatch} reused) in ${elapsedSec}s; remaining=${remainingPending}`
        );

        lastResult = {
          synthesized_logs: totalSynthesized,
          extracted_fragments: totalExtracted,
          embedded_fragments: totalEmbedded,
          remaining_pending: remainingPending,
          synthesis,
          persona_markdown: this.store.readPersonaMarkdown(),
        };

        this.emitProgress({
          last_message: `배치 ${batchNumber} 완료 (${elapsedSec}초) · 남은 대기 ${remainingPending}건`,
        });

        if (!drainAll || remainingPending === 0) {
          break;
        }
      }

      const finalElapsed = ((Date.now() - overallStartedAt) / 1000).toFixed(1);
      this.emitProgress({
        running: false,
        phase: "done",
        last_message: `통합 완료: ${totalSynthesized}건 처리 (${finalElapsed}초)`,
      });

      return (
        lastResult ?? {
          synthesized_logs: 0,
          extracted_fragments: 0,
          embedded_fragments: 0,
          remaining_pending: 0,
          synthesis: null,
          persona_markdown: this.store.readPersonaMarkdown(),
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitProgress({
        running: false,
        phase: "error",
        last_message: `오류: ${msg}`,
      });
      throw err;
    }
  }

  public async transcribeAudio(params: {
    audioBase64: string;
    mimeType?: string;
    language?: string;
  }): Promise<{ text: string; provider: string; model: string }> {
    const clean = params.audioBase64.trim();
    if (!clean) {
      throw new Error("audio_base64 cannot be empty.");
    }

    const mimeType = params.mimeType || "audio/wav";
    if (mimeType === "audio/wav") {
      const buf = Buffer.from(clean, "base64");
      if (buf.length > 44) {
        let maxAbs = 0;
        let sumSq = 0;
        const sampleCount = Math.floor((buf.length - 44) / 2);
        for (let offset = 44; offset + 1 < buf.length; offset += 2) {
          const sample = buf.readInt16LE(offset);
          const abs = Math.abs(sample);
          if (abs > maxAbs) maxAbs = abs;
          sumSq += sample * sample;
        }
        const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
        writeFileSync(join(this.store.dataDir, "last_stt.wav"), buf);
        console.log(
          `[transcribe] received WAV bytes=${buf.length} samples=${sampleCount} maxAbs=${maxAbs} rms=${rms.toFixed(1)}`
        );
        if (maxAbs < 200 || rms < 25) {
          console.log(
            `[transcribe] rejected silent WAV (samples=${sampleCount}, maxAbs=${maxAbs}, rms=${rms.toFixed(1)})`
          );
          return {
            text: "",
            provider: "silence-gate",
            model: "pcm-check",
          };
        }
      }
    }

    const res = await this.llm.transcribeAudio(
      clean,
      mimeType,
      params.language || "ko"
    );
    if (!res) {
      throw new Error("Server LLM is not configured for audio transcription.");
    }
    console.log(`[transcribe] model=${res.model} text=${JSON.stringify(res.text)}`);
    return {
      text: res.text,
      provider: res.provider,
      model: res.model,
    };
  }

  public async ask(question: string, mode: JarvisMode = "recall"): Promise<AskResult> {
    const trimmed = question.trim();
    if (!trimmed) {
      throw new Error("Question cannot be empty.");
    }

    const { systemPrompt, userContext, usedMemories, usedLogsCount } = await this.buildRagContext(trimmed, mode);

    if (this.llm.isConfigured()) {
      const llmRes = await this.llm.complete(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContext },
        ],
        mode === "recall" ? 0.2 : 0.5
      );
      if (llmRes?.text) {
        return {
          question: trimmed,
          answer: llmRes.text,
          mode,
          provider: llmRes.provider,
          model: llmRes.model,
          used_memories: usedMemories,
          used_logs_count: usedLogsCount,
        };
      }
    }

    const offlineAnswer = this.formatOfflineAnswer(trimmed, mode, usedMemories, usedLogsCount);
    return {
      question: trimmed,
      answer: offlineAnswer,
      mode,
      provider: "offline-retrieval",
      model: "hybrid-local-search",
      used_memories: usedMemories,
      used_logs_count: usedLogsCount,
    };
  }

  public async chat(params: {
    sessionId?: string;
    message: string;
    mode?: JarvisMode;
    saveToMemory?: boolean;
    deviceId?: string;
    platform?: "android" | "ios" | "macos" | "windows" | "linux" | "web";
  }): Promise<ChatResult> {
    const sessionId = params.sessionId?.trim() || randomUUID();
    const mode: JarvisMode = params.mode ?? "care";
    const trimmed = params.message.trim();
    if (!trimmed) {
      throw new Error("Message cannot be empty.");
    }

    const priorHistory = this.store.getChatHistory(sessionId, 10);
    const { systemPrompt, userContext, usedMemories, usedLogsCount } = await this.buildRagContext(trimmed, mode);

    let answer: string;
    let provider = "offline-retrieval";
    let model = "hybrid-local-search";

    if (this.llm.isConfigured()) {
      const messages: LlmChatMessage[] = [
        { role: "system", content: systemPrompt },
        ...priorHistory.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: userContext },
      ];
      const llmRes = await this.llm.complete(messages, mode === "recall" ? 0.2 : 0.55);
      if (llmRes?.text) {
        answer = llmRes.text;
        provider = llmRes.provider;
        model = llmRes.model;
      } else {
        answer = this.formatOfflineAnswer(trimmed, mode, usedMemories, usedLogsCount);
      }
    } else {
      answer = this.formatOfflineAnswer(trimmed, mode, usedMemories, usedLogsCount);
    }

    this.store.appendChatMessage(sessionId, "user", mode, trimmed);
    this.store.appendChatMessage(sessionId, "assistant", mode, answer);

    let savedToMemory = false;
    if (params.saveToMemory) {
      const res = this.store.insertVoiceLogIfNew({
        event_uuid: randomUUID(),
        device_id: params.deviceId || "jarvis-chat",
        platform: params.platform || "web",
        mode: "thought_capture",
        raw_text: trimmed,
        active_app: "JarvisCompanion",
      });
      savedToMemory = res.inserted;
    }

    return {
      session_id: sessionId,
      question: trimmed,
      answer,
      mode,
      provider,
      model,
      used_memories: usedMemories,
      used_logs_count: usedLogsCount,
      saved_to_memory: savedToMemory,
    };
  }

  public getSnapshot(): DigitalSelfSnapshot {
    return {
      schema_version: "digital-self-snapshot/v1",
      generated_at: new Date().toISOString(),
      stats: this.store.getStats(),
      persona_markdown: this.store.readPersonaMarkdown(),
      core_memories: this.store.fetchCoreMemories(20),
      recent_memories: this.store.fetchRecentMemories(20),
    };
  }

  public getOverview() {
    const stats = this.store.getStats();
    const memoryStats = this.store.getMemoryStats();
    const coreMemories = this.store.fetchCoreMemories(12);
    const personaMarkdown = this.store.readPersonaMarkdown();
    const recentSyntheses = this.store.getRecentSyntheses(10);
    const coreBlock =
      coreMemories.length > 0
        ? `\n\n## Core Memories\n${coreMemories.map((m) => `- [${m.category}] ${m.summary}`).join("\n")}`
        : "";
    return {
      total_logs: stats.total_logs,
      pending_logs: stats.pending_logs,
      total_words: stats.total_words,
      synthesis_count: stats.synthesis_count,
      last_synthesis_at: stats.last_synthesis_at,
      export_dir: this.store.dataDir,
      persona_markdown: personaMarkdown,
      universal_ai_context: `${personaMarkdown.trim()}${coreBlock}`,
      recent_syntheses: recentSyntheses,
      memory_stats: memoryStats,
      core_memories: coreMemories,
    };
  }

  public async searchMemories(query: string, limit = 16) {
    const trimmed = query.trim();
    if (!trimmed) return [];
    let queryVec: number[] | null = null;
    if (this.llm.isConfigured()) {
      try {
        queryVec = (await this.llm.embed(trimmed))?.vector ?? null;
      } catch {
        queryVec = null;
      }
    }
    return this.store.searchMemories(trimmed, queryVec, limit);
  }

  private async buildRagContext(query: string, mode: JarvisMode) {
    const persona = this.store.readPersonaMarkdown();
    const coreMemories = this.store.fetchCoreMemories(15);

    let queryVec: number[] | null = null;
    if (this.llm.isConfigured()) {
      try {
        queryVec = (await this.llm.embed(query))?.vector ?? null;
      } catch {
        queryVec = null;
      }
    }

    const scoredMemories = this.store.searchMemories(query, queryVec, 12);
    const relevantLogs = this.store.searchRelevantLogs(query, 10);

    const coreText =
      coreMemories.length > 0
        ? coreMemories.map((m) => `- [${m.category} | imp=${m.importance}/10] ${m.summary}`).join("\n")
        : "(No core memories yet)";

    const memText =
      scoredMemories.length > 0
        ? scoredMemories
            .map(
              (item) =>
                `- [${item.fragment.category} | ${item.fragment.memory_tier} | score=${item.final_score.toFixed(2)}] ${
                  item.fragment.summary
                }${item.fragment.facts.length > 0 ? ` (facts: ${item.fragment.facts.join("; ")})` : ""}`
            )
            .join("\n")
        : "(No structured memories yet)";

    const logText =
      relevantLogs.length > 0
        ? relevantLogs
            .map(
              (l) =>
                `- [${l.local_date} ${l.local_time} | ${l.platform}/${l.mode}] ${effectiveText(l)}`
            )
            .join("\n")
        : "(No voice logs yet)";

    const systemPrompt = [
      buildModeSystemInstruction(mode),
      "Respond in the same language as the user's message (Korean if Korean).",
      "",
      "=== CORE MEMORIES ===",
      coreText,
      "",
      "=== PERSONA PROFILE ===",
      persona,
    ].join("\n");

    const userContext = [
      "=== RETRIEVED HYBRID MEMORIES ===",
      memText,
      "",
      "=== RELEVANT VOICE LOGS ===",
      logText,
      "",
      "=== USER MESSAGE ===",
      query,
    ].join("\n");

    return {
      systemPrompt,
      userContext,
      usedMemories: scoredMemories.map((s) => ({
        id: s.fragment.id,
        summary: s.fragment.summary,
        category: s.fragment.category,
        memory_tier: s.fragment.memory_tier,
        score: Number(s.final_score.toFixed(3)),
      })),
      usedLogsCount: relevantLogs.length,
    };
  }

  private formatOfflineAnswer(
    query: string,
    mode: JarvisMode,
    usedMemories: AskResult["used_memories"],
    usedLogsCount: number
  ): string {
    const modeLabel = mode === "care" ? "자비스 케어(오프라인 검색)" : mode === "copilot" ? "코파일럿" : "기억 회상";
    if (usedMemories.length === 0 && usedLogsCount === 0) {
      return `[${modeLabel}] 아직 저장된 음성 기록이나 기억 파편이 없습니다. 먼저 생각이나 메모를 기록하고 '학습/통합(Synthesize)'을 눌러보세요.`;
    }
    const bullets = usedMemories
      .slice(0, 5)
      .map((m, idx) => `${idx + 1}. [${m.category}/${m.memory_tier}] ${m.summary}`)
      .join("\n");
    return [
      `[${modeLabel}] 현재 LLM 프로바이더가 'none'(오프라인 테스트 모드)으로 설정되어 있어, 로컬 검색 결과만 요약해 드립니다.`,
      `질문: "${query}"`,
      usedMemories.length > 0
        ? `\n관련 기억 ${usedMemories.length}건:\n${bullets}`
        : `\n관련 원문 로그 ${usedLogsCount}건이 검색되었습니다. (.env에서 LLM_PROVIDER를 ollama/gemini/openai로 설정하면 자연어 자비스 답변이 생성됩니다.)`,
    ].join("\n");
  }
}
