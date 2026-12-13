import { randomUUID } from "node:crypto";
import { DigitalSelfStore } from "./db";
import { LlmGateway, type LlmChatMessage } from "./llm";
import type {
  AskResult,
  BatchIngestResult,
  ChatResult,
  DigitalSelfSnapshot,
  JarvisMode,
  MemoryTier,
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

export class DigitalSelfEngine {
  constructor(
    public readonly store: DigitalSelfStore,
    public readonly llm: LlmGateway
  ) {}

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

    return {
      received: logs.length,
      inserted,
      duplicates,
      skipped_empty: skippedEmpty,
      inserted_uuids: insertedUuids,
    };
  }

  public async synthesizePending(batchLimit = 40): Promise<SynthesizeResult> {
    const pending = this.store.listPendingVoiceLogs(batchLimit);
    const currentPersona = this.store.readPersonaMarkdown();

    if (pending.length === 0) {
      return {
        synthesized_logs: 0,
        extracted_fragments: 0,
        embedded_fragments: 0,
        remaining_pending: 0,
        synthesis: null,
        persona_markdown: currentPersona,
      };
    }

    let extractedCount = 0;
    let embeddedCount = 0;
    let providerLabel = "offline-heuristic";
    let modelName = "rule-based-v1";

    for (const log of pending) {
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
            0.2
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

      extractedCount++;
      if (embedding) embeddedCount++;
    }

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
    const remainingPending = this.store.getStats().pending_logs;

    return {
      synthesized_logs: pending.length,
      extracted_fragments: extractedCount,
      embedded_fragments: embeddedCount,
      remaining_pending: remainingPending,
      synthesis,
      persona_markdown: this.store.readPersonaMarkdown(),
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
