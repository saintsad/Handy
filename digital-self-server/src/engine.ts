import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DigitalSelfStore } from "./db";
import {
  appendToTargetFile,
  DEFAULT_APPEND_TEMPLATE,
  formatTimeParts,
  renderUrlTemplate,
  resolveSafeTargetFilePath,
} from "./inbox";
import { LlmGateway, type LlmChatMessage } from "./llm";
import { applyPersonaPatch, formatPersonaForPatchPrompt } from "./personaPatch";
import type {
  AnalyzeCorrectionsResult,
  AnalyzedCandidateItem,
  AnalyzedLogResult,
  AppActionInput,
  AppActionResult,
  AskResult,
  BatchIngestResult,
  CandidateCategory,
  CandidateConfidence,
  ChatResult,
  DigitalSelfSnapshot,
  InboxCaptureInput,
  InboxCaptureResult,
  JarvisMode,
  MatchMode,
  MemoryTier,
  PostProcessRequest,
  PostProcessResult,
  ServerConfig,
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
function heuristicExtract(
  log: VoiceLogRecord,
): Required<ExtractedFragmentJson> {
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
  } else if (
    /(프로젝트|개발|서버|안드로이드|앱|코드|기획|작업|회의)/.test(text)
  ) {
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

function buildHeuristicPersonaUpdate(
  currentPersona: string,
  logs: VoiceLogRecord[],
): string {
  const additions = logs
    .slice(-10)
    .map(
      (l) =>
        `- [${l.local_date} ${l.local_time} | ${l.platform}/${l.mode}] ${effectiveText(l)}`,
    );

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
  private autoSpellcheckRunning = false;

  constructor(
    public readonly store: DigitalSelfStore,
    public readonly llm: LlmGateway,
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
      const spellCfg = this.store.getSpellcheckSettings();
      if (
        spellCfg.auto_collect_enabled &&
        this.llm.isConfigured() &&
        !this.autoSpellcheckRunning &&
        spellCfg.unanalyzed_logs >= spellCfg.auto_collect_every
      ) {
        this.autoSpellcheckRunning = true;
        void this.analyzeLogsForCorrections({
          limit: spellCfg.auto_collect_every,
        })
          .catch((err) => {
            console.error(
              "[spellcheck-auto-collect] background run failed:",
              err,
            );
          })
          .finally(() => {
            this.autoSpellcheckRunning = false;
          });
      }
    }

    return {
      received: logs.length,
      inserted,
      duplicates,
      skipped_empty: skippedEmpty,
      inserted_uuids: insertedUuids,
    };
  }

  public startBackgroundSynthesis(
    batchLimit = 40,
    drainAll = true,
  ): {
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
    options?: { drainAll?: boolean },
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

    const totalBatches = drainAll
      ? Math.max(1, Math.ceil(initialStats.pending_logs / batchLimit))
      : 1;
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
        const existingMap = this.store.getExistingFragmentStatusMap(
          pending.map((l) => l.id),
        );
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
                { modelOverride: shortTermModel, disableThinking: true },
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
                    preferences: Array.isArray(parsed.preferences)
                      ? parsed.preferences
                      : [],
                    keywords: Array.isArray(parsed.keywords)
                      ? parsed.keywords
                      : [],
                    category: parsed.category || "general",
                    importance:
                      typeof parsed.importance === "number"
                        ? parsed.importance
                        : 5,
                    memory_tier:
                      parsed.memory_tier === "core" ||
                      parsed.memory_tier === "volatile"
                        ? parsed.memory_tier
                        : "standard",
                  };
                }
              }
            } catch (err) {
              console.warn(
                `[synthesize] fragment extraction fallback for log ${log.id}:`,
                err,
              );
            }
          }

          let embedding: { model: string; vector: number[] } | null = null;
          if (this.llm.isConfigured()) {
            try {
              const embedInput = `${meta.summary}\nCategory: ${meta.category}\nFacts: ${meta.facts.join("; ")}\nText: ${text}`;
              embedding = await this.llm.embed(embedInput);
            } catch (err) {
              console.warn(
                `[synthesize] embedding skipped for log ${log.id}:`,
                err,
              );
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

        let updatedPersona = buildHeuristicPersonaUpdate(
          currentPersona,
          pending,
        );
        let digestMarkdown = `Synthesized ${pending.length} voice logs locally.`;

        if (this.llm.isConfigured()) {
          try {
            const fragmentsMap = this.store.getFragmentsByVoiceLogIds(
              pending.map((l) => l.id),
            );
            const logsBlock = pending
              .map((l) => {
                const raw = effectiveText(l);
                const frag = fragmentsMap.get(l.id);
                const header = `[${l.local_date} ${l.local_time} | ${l.platform}/${l.mode}]`;
                if (frag && raw.length > 180) {
                  const factsStr =
                    frag.facts.length > 0
                      ? ` | facts: ${frag.facts.join("; ")}`
                      : "";
                  return `- ${header} [${frag.category} imp=${frag.importance}] ${frag.summary}${factsStr}`;
                }
                return `- ${header} ${raw}`;
              })
              .join("\n");

            const indexedPersona = formatPersonaForPatchPrompt(currentPersona);
            const consolidationModel = this.llm.getConsolidationModel();
            const synthRes = await this.llm.complete(
              [
                {
                  role: "system",
                  content: [
                    "You maintain the user's living Digital Self profile (`persona.md`) via minimal incremental JSON patches.",
                    "NEVER rewrite or echo the entire document. Output ONLY valid JSON:",
                    '{"ops":[{"op":"add","section":"Section Name","text":"- concise bullet"},{"op":"replace","id":12,"text":"- merged concise bullet"},{"op":"remove","id":99}]}',
                    "Rules:",
                    '1. Only add genuinely new, durable traits/projects/preferences/goals. If logs have no durable persona signal, return {"ops":[]}.',
                    "2. Prefer `replace` on an existing `[id]` to update/consolidate related facts rather than creating duplicate bullets.",
                    "3. Keep each bullet concise (1-2 sentences, in Korean if logs are in Korean).",
                    "4. If `## Recent Captured Notes (Offline Sync)` items are now consolidated or superseded, remove their `[id]`s.",
                  ].join("\n"),
                },
                {
                  role: "user",
                  content: `=== CURRENT PERSONA.MD (INDEXED) ===\n${indexedPersona}\n\n=== NEW VOICE LOGS (${pending.length}) ===\n${logsBlock}`,
                },
              ],
              0.2,
              { modelOverride: consolidationModel, disableThinking: true },
            );
            if (synthRes?.text) {
              providerLabel = synthRes.provider;
              modelName = synthRes.model;
              const patchResult = applyPersonaPatch(
                currentPersona,
                synthRes.text,
              );
              updatedPersona = patchResult.markdown;
              if (
                !patchResult.parsedJson &&
                !patchResult.usedFullRewriteFallback
              ) {
                console.warn(
                  "[synthesize] persona patch JSON parse failed, keeping existing persona.md",
                );
              } else {
                console.log(
                  `[synthesize] persona patch applied=${patchResult.appliedOps} fallback=${patchResult.usedFullRewriteFallback}`,
                );
              }
              digestMarkdown = `Synthesized ${pending.length} logs using ${providerLabel}/${modelName} (ops=${patchResult.appliedOps}).`;
            }
          } catch (err) {
            console.warn(
              "[synthesize] persona LLM merge failed, using heuristic update:",
              err,
            );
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
          `[synthesize] batch ${batchNumber} processed ${pending.length} logs (${toEnrich.length} newly extracted, ${reusedInBatch} reused) in ${elapsedSec}s; remaining=${remainingPending}`,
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
          `[transcribe] received WAV bytes=${buf.length} samples=${sampleCount} maxAbs=${maxAbs} rms=${rms.toFixed(1)}`,
        );
        if (maxAbs < 200 || rms < 25) {
          console.log(
            `[transcribe] rejected silent WAV (samples=${sampleCount}, maxAbs=${maxAbs}, rms=${rms.toFixed(1)})`,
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
      params.language || "ko",
    );
    if (!res) {
      throw new Error("Server LLM is not configured for audio transcription.");
    }
    console.log(
      `[transcribe] model=${res.model} text=${JSON.stringify(res.text)}`,
    );
    return {
      text: res.text,
      provider: res.provider,
      model: res.model,
    };
  }

  public async ask(
    question: string,
    mode: JarvisMode = "recall",
  ): Promise<AskResult> {
    const trimmed = question.trim();
    if (!trimmed) {
      throw new Error("Question cannot be empty.");
    }

    const { systemPrompt, userContext, usedMemories, usedLogsCount } =
      await this.buildRagContext(trimmed, mode);

    if (this.llm.isConfigured()) {
      const recallOptions =
        mode === "recall"
          ? {
              modelOverride: this.llm.getShortTermModel(),
              disableThinking: true,
            }
          : undefined;
      const llmRes = await this.llm.complete(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContext },
        ],
        mode === "recall" ? 0.2 : 0.5,
        recallOptions,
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

    const offlineAnswer = this.formatOfflineAnswer(
      trimmed,
      mode,
      usedMemories,
      usedLogsCount,
    );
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
    const { systemPrompt, userContext, usedMemories, usedLogsCount } =
      await this.buildRagContext(trimmed, mode);

    let answer: string;
    let provider = "offline-retrieval";
    let model = "hybrid-local-search";

    if (this.llm.isConfigured()) {
      const messages: LlmChatMessage[] = [
        { role: "system", content: systemPrompt },
        ...priorHistory.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: userContext },
      ];
      const recallOptions =
        mode === "recall"
          ? {
              modelOverride: this.llm.getShortTermModel(),
              disableThinking: true,
            }
          : undefined;
      const llmRes = await this.llm.complete(
        messages,
        mode === "recall" ? 0.2 : 0.55,
        recallOptions,
      );
      if (llmRes?.text) {
        answer = llmRes.text;
        provider = llmRes.provider;
        model = llmRes.model;
      } else {
        answer = this.formatOfflineAnswer(
          trimmed,
          mode,
          usedMemories,
          usedLogsCount,
        );
      }
    } else {
      answer = this.formatOfflineAnswer(
        trimmed,
        mode,
        usedMemories,
        usedLogsCount,
      );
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
      voice_triggers: this.store.getVoiceTriggerConfig(),
    };
  }

  public async captureInbox(
    input: InboxCaptureInput,
    config: ServerConfig,
  ): Promise<InboxCaptureResult> {
    const cleanText = input.text.trim();
    if (!cleanText) {
      throw new Error("'text' is required for inbox capture.");
    }
    const eventUuid = input.event_uuid?.trim() || randomUUID();
    const rawText = input.raw_text?.trim() || cleanText;
    const processedText = rawText !== cleanText ? cleanText : null;

    const ingest = this.ingestLogsBatch([
      {
        event_uuid: eventUuid,
        device_id: input.device_id?.trim() || "unknown-device",
        device_name: input.device_name ?? null,
        platform: input.platform ?? "web",
        timestamp: input.timestamp,
        mode: "thought_capture",
        raw_text: rawText,
        processed_text: processedText,
        language: input.language ?? "ko",
        active_app: input.active_app ?? null,
        audio_duration_ms: input.audio_duration_ms ?? 0,
      },
    ]);

    const duplicate = !ingest.inserted_uuids.includes(eventUuid);
    const resolvedTarget = resolveSafeTargetFilePath(
      config.obsidianVaultRoot,
      config.obsidianInboxPath,
      input.target_path,
      input.timestamp,
    );
    if (duplicate) {
      return {
        ok: true,
        duplicate: true,
        appended: false,
        file_name:
          "error" in resolvedTarget
            ? config.obsidianInboxPath
              ? basename(config.obsidianInboxPath)
              : null
            : basename(resolvedTarget.resolvedPath),
        file_path:
          "error" in resolvedTarget ? null : resolvedTarget.relativePath,
        entry_line: null,
        reason: "duplicate_event_uuid",
      };
    }

    if ("error" in resolvedTarget) {
      return {
        ok: true,
        duplicate: false,
        appended: false,
        file_name: null,
        file_path: null,
        entry_line: null,
        reason: resolvedTarget.error,
      };
    }

    const template =
      input.line_template?.trim() ||
      config.obsidianInboxTemplate ||
      DEFAULT_APPEND_TEMPLATE;

    const written = await appendToTargetFile(
      resolvedTarget.resolvedPath,
      template,
      cleanText,
      input.timestamp,
    );

    return {
      ok: true,
      duplicate: false,
      appended: true,
      file_name: written.fileName,
      file_path: resolvedTarget.relativePath,
      entry_line: written.entryLine,
    };
  }

  public async executeAppAction(
    input: AppActionInput,
    config: ServerConfig,
  ): Promise<AppActionResult> {
    const cleanText = input.text.trim();
    if (!cleanText) {
      throw new Error("'text' is required for app action.");
    }
    const eventUuid = input.event_uuid?.trim() || randomUUID();
    const rawText = input.raw_text?.trim() || cleanText;
    const processedText = rawText !== cleanText ? cleanText : null;

    const ingest = this.ingestLogsBatch([
      {
        event_uuid: eventUuid,
        device_id: input.device_id?.trim() || "unknown-device",
        device_name: input.device_name ?? null,
        platform: input.platform ?? "web",
        timestamp: input.timestamp,
        mode: "post_process",
        raw_text: rawText,
        processed_text: processedText,
        language: input.language ?? "ko",
        active_app: input.active_app ?? null,
        audio_duration_ms: input.audio_duration_ms ?? 0,
      },
    ]);

    const duplicate = !ingest.inserted_uuids.includes(eventUuid);
    const triggerConfig = this.store.getVoiceTriggerConfig();
    const matchedRule = input.rule_id
      ? (triggerConfig.rules.find((r) => r.id === input.rule_id) ?? null)
      : null;
    const urlTemplate = (
      input.url_template ??
      matchedRule?.app_url_template ??
      ""
    ).trim();

    const rendered = renderUrlTemplate(
      urlTemplate,
      cleanText,
      rawText,
      input.timestamp,
    );
    if ("error" in rendered) {
      return {
        ok: false,
        duplicate,
        executed_by: "none",
        rendered_url: "",
        reason: rendered.error,
      };
    }

    if (duplicate) {
      return {
        ok: true,
        duplicate: true,
        executed_by: "none",
        rendered_url: rendered.url,
        reason: "duplicate_event_uuid",
      };
    }

    if (rendered.scheme === "http" || rendered.scheme === "https") {
      try {
        const res = await fetch(rendered.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            event_uuid: eventUuid,
            text: cleanText,
            raw_text: rawText,
            rendered_url: rendered.url,
            rule_id: input.rule_id ?? matchedRule?.id ?? null,
            rule_name: matchedRule?.name ?? null,
            device_id: input.device_id ?? "unknown-device",
            platform: input.platform ?? "web",
            active_app: input.active_app ?? null,
            timestamp: input.timestamp ?? Math.floor(Date.now() / 1000),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        return {
          ok: res.ok,
          duplicate: false,
          executed_by: "server_webhook",
          rendered_url: rendered.url,
          status_code: res.status,
          reason: res.ok ? undefined : `webhook_http_${res.status}`,
        };
      } catch (err) {
        return {
          ok: false,
          duplicate: false,
          executed_by: "server_webhook",
          rendered_url: rendered.url,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const bridgeUrl = config.hostAppBridgeUrl.trim();
    if (bridgeUrl) {
      try {
        const res = await fetch(bridgeUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: rendered.url,
            text: cleanText,
            rule_id: input.rule_id ?? matchedRule?.id ?? null,
          }),
          signal: AbortSignal.timeout(6_000),
        });
        if (res.ok) {
          return {
            ok: true,
            duplicate: false,
            executed_by: "host_bridge",
            rendered_url: rendered.url,
            status_code: res.status,
          };
        }
      } catch {
        // Fall through to client execution when host bridge isn't reachable.
      }
    }

    return {
      ok: true,
      duplicate: false,
      executed_by: "client",
      rendered_url: rendered.url,
    };
  }

  public async postProcessText(
    req: PostProcessRequest,
  ): Promise<PostProcessResult> {
    const cleanText = req.text.trim();
    if (!cleanText) {
      throw new Error("'text' is required for post-processing.");
    }

    const triggerConfig = this.store.getVoiceTriggerConfig();
    const rule = req.rule_id
      ? (triggerConfig.rules.find((r) => r.id === req.rule_id) ?? null)
      : null;

    const promptTemplate = (req.prompt ?? rule?.prompt ?? "").trim();
    const shouldUseLlm =
      Boolean(req.prompt?.trim()) || (rule ? rule.use_llm : true);

    if (!shouldUseLlm || !promptTemplate || !this.llm.isConfigured()) {
      return {
        processed_text: cleanText,
        provider: this.llm.isConfigured() ? "local" : "none",
        model: "passthrough",
        rule_id: rule?.id ?? req.rule_id ?? null,
        used_llm: false,
      };
    }

    const { date, time, datetime } = formatTimeParts();
    const resolvedPrompt = promptTemplate
      .replaceAll("${datetime}", datetime)
      .replaceAll("${date}", date)
      .replaceAll("${time}", time);

    const contextSections: string[] = [];
    if (req.inject_dictionary !== false) {
      const dictEntries = this.store
        .listCorrectionEntries()
        .filter((e) => e.enabled)
        .slice(0, 20);
      if (dictEntries.length > 0) {
        contextSections.push(
          "Relevant Personal Glossary:\n" +
            dictEntries
              .map((e) => `- "${e.wrong}" -> "${e.correct}"`)
              .join("\n"),
        );
      }
    }
    if (req.inject_digital_self) {
      const persona = this.store.readPersonaMarkdown().trim();
      const lines: string[] = [];
      if (req.active_app?.trim()) {
        lines.push(`- Active application: ${req.active_app.trim()}`);
      }
      if (persona) {
        lines.push(`- User Profile:\n${persona.slice(0, 2000)}`);
      }
      if (lines.length > 0) {
        contextSections.push(`User Context:\n${lines.join("\n")}`);
      }
    }

    const hasOutputVar = resolvedPrompt.includes("${output}");
    const userPrompt = hasOutputVar
      ? resolvedPrompt.replaceAll("${output}", cleanText)
      : `${resolvedPrompt}\n\n<transcript>\n${cleanText}\n</transcript>`;

    const messages: LlmChatMessage[] = [];
    if (contextSections.length > 0) {
      messages.push({
        role: "system",
        content: `${contextSections.join("\n\n")}\n\nFollow the user's transformation instructions strictly and return only the resulting text.`,
      });
    }
    messages.push({
      role: "user",
      content: userPrompt,
    });

    const modelOverride = this.llm.getShortTermModel() || undefined;
    const res = await this.llm.complete(messages, 0.2, {
      modelOverride,
      disableThinking: true,
    });

    const rawOut = res?.text?.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

    return {
      processed_text: rawOut && rawOut.length > 0 ? rawOut : cleanText,
      provider: res?.provider ?? "none",
      model: res?.model ?? "fallback",
      rule_id: rule?.id ?? req.rule_id ?? null,
      used_llm: Boolean(rawOut && rawOut.length > 0),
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
        ? coreMemories
            .map(
              (m) => `- [${m.category} | imp=${m.importance}/10] ${m.summary}`,
            )
            .join("\n")
        : "(No core memories yet)";

    const memText =
      scoredMemories.length > 0
        ? scoredMemories
            .map(
              (item) =>
                `- [${item.fragment.category} | ${item.fragment.memory_tier} | score=${item.final_score.toFixed(2)}] ${
                  item.fragment.summary
                }${item.fragment.facts.length > 0 ? ` (facts: ${item.fragment.facts.join("; ")})` : ""}`,
            )
            .join("\n")
        : "(No structured memories yet)";

    const logText =
      relevantLogs.length > 0
        ? relevantLogs
            .map(
              (l) =>
                `- [${l.local_date} ${l.local_time} | ${l.platform}/${l.mode}] ${effectiveText(l)}`,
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

  public async analyzeLogsForCorrections(options?: {
    logIds?: number[];
    limit?: number;
    texts?: Array<{
      id?: number;
      raw_text: string;
      processed_text?: string | null;
      edited_text?: string | null;
    }>;
  }): Promise<AnalyzeCorrectionsResult> {
    const targetItems: Array<{
      log_id: number;
      raw_text: string;
      reference_text: string;
      fromDb: boolean;
    }> = [];

    if (Array.isArray(options?.texts) && options.texts.length > 0) {
      options.texts.forEach((item, idx) => {
        const raw = (item.raw_text || "").trim();
        if (!raw) return;
        const ref = (item.edited_text || item.processed_text || raw).trim();
        targetItems.push({
          log_id: typeof item.id === "number" ? item.id : -(idx + 1),
          raw_text: raw,
          reference_text: ref,
          fromDb: false,
        });
      });
    } else if (Array.isArray(options?.logIds) && options.logIds.length > 0) {
      const logs = this.store.getVoiceLogsByIds(options.logIds);
      for (const l of logs) {
        targetItems.push({
          log_id: l.id,
          raw_text: l.raw_text,
          reference_text: effectiveText(l),
          fromDb: true,
        });
      }
    } else {
      const limit = Math.max(1, Math.min(30, options?.limit ?? 15));
      const logs = this.store.getUnanalyzedVoiceLogsForSpellcheck(limit);
      for (const l of logs) {
        targetItems.push({
          log_id: l.id,
          raw_text: l.raw_text,
          reference_text: effectiveText(l),
          fromDb: true,
        });
      }
    }

    if (targetItems.length === 0) {
      return {
        analyzed_logs: 0,
        queued_candidates: 0,
        skipped_existing: 0,
        provider: this.llm.isConfigured() ? "configured" : "none",
        model: this.llm.getShortTermModel() || "none",
        items: [],
      };
    }

    const dbIdsToMark = targetItems
      .filter((t) => t.fromDb)
      .map((t) => t.log_id);
    let queuedCount = 0;
    let skippedExisting = 0;
    const results: AnalyzedLogResult[] = [];
    let providerLabel = "offline-heuristic";
    let modelLabel = "heuristic";

    if (this.llm.isConfigured()) {
      const dictSummary = this.store
        .listCorrectionEntries()
        .slice(0, 60)
        .map((e) => `- "${e.wrong}" -> "${e.correct}"`)
        .join("\n");

      const systemPrompt = [
        "당신은 한국어/영어 혼합 음성인식(STT) 오탈자 및 고유명사 판별 전문가입니다.",
        "사용자의 음성 입력 로그를 읽고, 발음 오인식·오탈자·영어/기술 고유명사의 잘못된 한글 음차를 찾아 교정 후보를 제안하세요.",
        "",
        "핵심 규칙:",
        "1. 교정 사전(Dictionary) 후보에는 반드시 **재사용 가능한 단어/구절 단위(1~4어절)**만 추출하세요.",
        "2. 양쪽에 공통으로 붙은 한국어 조사(은/는/이/가/을/를/에서/으로/와/과 등)는 떼고 어간만 적으세요. (예: '우타가'->'오타가' 대신 '우타'->'오타')",
        "3. 단순 띄어쓰기, 문장부호, 어미 변화('했어'->'했습니다')는 `corrected_text`에는 반영하되, 사전에 들어가면 부작용이 크므로 `candidates`에 넣지 마세요. (정말 경계선인 경우만 `category: \"spacing_grammar\"`, `confidence: \"low\"`로 표시)",
        "4. **안전 가드**: 고정·학생·자녀·무대·로고·애플·취업·오토·웃다·사설·틀린·지고 등 일상 한국어/외래어 정상 단어를 `wrong`으로 제안하지 마세요. 문맥 추측이 빗나가면 다른 발화에서 정상 단어가 파괴됩니다.",
        "5. `confidence`: 명백한 오타/고유명사면 `high`, 문맥상 긴가민가하면 `medium` 또는 `low`로 표시해 사용자가 최종 판단하게 하세요.",
        "6. `category`: 고유명사/외래어/브랜드/기술용어는 `proper_noun`, 발음 오인식/오탈자는 `typo`, 띄어쓰기/문법은 `spacing_grammar`.",
        "7. `suggested_mode`: **3글자 이상의 한글 고유명사/음차 오인식**만 `jamo_fuzzy`, 1~2글자 단어·영문·정확 일치는 반드시 `exact`.",
        "8. 이미 아래 기존 사전에 등록된 항목과 동일한 것은 제외하세요.",
        dictSummary ? `\n[기존 교정 사전]\n${dictSummary}` : "",
        "",
        "반드시 아래 JSON 형식만 출력하세요 (마크다운 설명 금지):",
        '{"items":[{"log_id":1,"corrected_text":"...","candidates":[{"wrong":"...","correct":"...","suggested_mode":"jamo_fuzzy","confidence":"high","category":"typo","reason":"짧은 이유"}]}]}',
      ].join("\n");

      const payloadText = JSON.stringify(
        targetItems.map((t) => ({
          log_id: t.log_id,
          raw_text: t.raw_text,
          current_text: t.reference_text,
        })),
      );

      const messages: LlmChatMessage[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: payloadText },
      ];

      const llmRes = await this.llm.complete(messages, 0.1, {
        modelOverride: this.llm.getShortTermModel() || undefined,
        disableThinking: true,
      });

      if (llmRes) {
        providerLabel = llmRes.provider;
        modelLabel = llmRes.model;
        interface ParsedSpellcheckCandidate {
          wrong?: string;
          correct?: string;
          suggested_mode?: string;
          confidence?: string;
          category?: string;
          reason?: string;
        }
        interface ParsedSpellcheckItem {
          log_id?: number;
          corrected_text?: string;
          candidates?: ParsedSpellcheckCandidate[];
        }
        const parsed = parseJsonObjectFromLlm(llmRes.text) as {
          items?: ParsedSpellcheckItem[];
        } | null;

        const byId = new Map<number, ParsedSpellcheckItem>();
        for (const item of parsed?.items ?? []) {
          if (typeof item.log_id === "number") {
            byId.set(item.log_id, item);
          }
        }

        for (const target of targetItems) {
          const matched = byId.get(target.log_id);
          const correctedText = (
            matched?.corrected_text || target.reference_text
          ).trim();
          const analyzedCandidates: AnalyzedCandidateItem[] = [];

          for (const rawCand of matched?.candidates ?? []) {
            const wrong = (rawCand.wrong || "").trim();
            const correct = (rawCand.correct || "").trim();
            if (!wrong || !correct || wrong === correct) continue;

            const mode: MatchMode =
              rawCand.suggested_mode === "exact" ||
              rawCand.suggested_mode === "regex"
                ? rawCand.suggested_mode
                : "jamo_fuzzy";
            const confidence: CandidateConfidence =
              rawCand.confidence === "high" || rawCand.confidence === "low"
                ? rawCand.confidence
                : "medium";
            const category: CandidateCategory =
              rawCand.category === "proper_noun" ||
              rawCand.category === "spacing_grammar"
                ? rawCand.category
                : "typo";
            const reason = rawCand.reason?.trim() || null;

            let queued = false;
            if (category !== "spacing_grammar") {
              const enqueued = this.store.enqueueCorrectionCandidate({
                wrong,
                correct,
                suggested_mode: mode,
                confidence,
                category,
                reason,
                sample_before: target.raw_text,
                sample_after: correctedText,
                voice_log_id: target.fromDb ? target.log_id : null,
              });
              if (enqueued.queued) {
                queued = true;
                queuedCount++;
              } else if (
                enqueued.reason === "already_in_dictionary" ||
                enqueued.reason === "ignored"
              ) {
                skippedExisting++;
              }
            }

            analyzedCandidates.push({
              wrong,
              correct,
              suggested_mode: mode,
              confidence,
              category,
              reason,
              queued,
            });
          }

          results.push({
            log_id: target.log_id,
            original_text: target.raw_text,
            corrected_text: correctedText,
            candidates: analyzedCandidates,
          });
        }
      }
    } else {
      // Offline heuristic fallback: compare raw_text vs edited/processed text token-by-token
      for (const target of targetItems) {
        const candidates: AnalyzedCandidateItem[] = [];
        if (target.reference_text !== target.raw_text) {
          const rawTokens = target.raw_text.split(/\s+/);
          const refTokens = target.reference_text.split(/\s+/);
          if (rawTokens.length === refTokens.length) {
            for (let i = 0; i < rawTokens.length; i++) {
              const w = rawTokens[i].replace(
                /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,
                "",
              );
              const c = refTokens[i].replace(
                /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,
                "",
              );
              if (w && c && w !== c) {
                const mode: MatchMode =
                  /[\uac00-\ud7a3]/.test(w) && [...w].length >= 3
                    ? "jamo_fuzzy"
                    : "exact";
                const enqueued = this.store.enqueueCorrectionCandidate({
                  wrong: w,
                  correct: c,
                  suggested_mode: mode,
                  confidence: "medium",
                  category: "typo",
                  reason: "이전 수정 내역과 원문 차이에서 추출됨",
                  sample_before: target.raw_text,
                  sample_after: target.reference_text,
                  voice_log_id: target.fromDb ? target.log_id : null,
                });
                if (enqueued.queued) queuedCount++;
                else skippedExisting++;
                candidates.push({
                  wrong: w,
                  correct: c,
                  suggested_mode: mode,
                  confidence: "medium",
                  category: "typo",
                  reason: "이전 수정 내역과 원문 차이에서 추출됨",
                  queued: enqueued.queued,
                });
              }
            }
          }
        }
        results.push({
          log_id: target.log_id,
          original_text: target.raw_text,
          corrected_text: target.reference_text,
          candidates,
        });
      }
    }

    if (dbIdsToMark.length > 0) {
      this.store.markVoiceLogsSpellcheckAnalyzed(dbIdsToMark);
    }

    return {
      analyzed_logs: targetItems.length,
      queued_candidates: queuedCount,
      skipped_existing: skippedExisting,
      provider: providerLabel,
      model: modelLabel,
      items: results,
    };
  }

  private formatOfflineAnswer(
    query: string,
    mode: JarvisMode,
    usedMemories: AskResult["used_memories"],
    usedLogsCount: number,
  ): string {
    const modeLabel =
      mode === "care"
        ? "자비스 케어(오프라인 검색)"
        : mode === "copilot"
          ? "코파일럿"
          : "기억 회상";
    if (usedMemories.length === 0 && usedLogsCount === 0) {
      return `[${modeLabel}] 아직 저장된 음성 기록이나 기억 파편이 없습니다. 먼저 생각이나 메모를 기록하고 '학습/통합(Synthesize)'을 눌러보세요.`;
    }
    const bullets = usedMemories
      .slice(0, 5)
      .map(
        (m, idx) => `${idx + 1}. [${m.category}/${m.memory_tier}] ${m.summary}`,
      )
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
