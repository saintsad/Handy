import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, loadConfigFromEnv } from "../src/server";
import { LlmGateway } from "../src/llm";
import {
  applyPersonaPatch,
  formatPersonaForPatchPrompt,
} from "../src/personaPatch";
import type {
  AskResult,
  BatchIngestResult,
  ChatResult,
  DigitalSelfSnapshot,
  SynthesizeResult,
} from "../src/types";

const tempDirs: string[] = [];

function createTestHandler(apiToken = "") {
  const dataDir = mkdtempSync(join(tmpdir(), "digital-self-test-"));
  tempDirs.push(dataDir);
  const config = loadConfigFromEnv({
    dataDir,
    apiToken,
    llmProvider: "none",
  });
  return createApp(config);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("digital-self-server API", () => {
  it("serves web console and health check", async () => {
    const { handler } = createTestHandler();

    const uiRes = await handler(new Request("http://localhost/"));
    expect(uiRes.status).toBe(200);
    const uiHtml = await uiRes.text();
    expect(uiHtml).toContain("Sovereign Digital Self");
    expect(uiHtml.match(/<nav class="tab-bar"/g)?.length).toBe(1);
    expect(uiHtml.match(/class="tab-panel/g)?.length).toBe(4);
    const scriptMatch = uiHtml.match(/<script>([\s\S]*)<\/script>/);
    expect(scriptMatch).toBeTruthy();
    expect(() => new Function(scriptMatch![1])).not.toThrow();

    const healthRes = await handler(new Request("http://localhost/health"));
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      llm_provider: string;
      apk_available: boolean;
    };
    expect(health.ok).toBe(true);
    expect(health.llm_provider).toBe("none");
    if (health.apk_available) {
      const apkRes = await handler(
        new Request("http://localhost/download/android.apk"),
      );
      expect(apkRes.status).toBe(200);
      expect(apkRes.headers.get("content-type")).toContain(
        "android.package-archive",
      );
    }
  });

  it("enforces bearer token auth when API_TOKEN is set", async () => {
    const { handler } = createTestHandler("secret-token-123");

    const unauth = await handler(
      new Request("http://localhost/api/v1/snapshot"),
    );
    expect(unauth.status).toBe(401);

    const wrong = await handler(
      new Request("http://localhost/api/v1/snapshot", {
        headers: { Authorization: "Bearer wrong" },
      }),
    );
    expect(wrong.status).toBe(401);

    const ok = await handler(
      new Request("http://localhost/api/v1/snapshot", {
        headers: { Authorization: "Bearer secret-token-123" },
      }),
    );
    expect(ok.status).toBe(200);
  });

  it("deduplicates batch logs, synthesizes memories, and answers Jarvis recall/chat", async () => {
    const { handler } = createTestHandler();

    const batchPayload = {
      logs: [
        {
          event_uuid: "evt-1",
          device_id: "galaxy-s24",
          platform: "android",
          mode: "thought_capture",
          raw_text:
            "나는 대기업 포털에 종속되지 않는 독립적인 개인 디지털 자아 서버를 만들고 싶다.",
          active_app: "HandyMobile",
        },
        {
          event_uuid: "evt-1",
          device_id: "galaxy-s24",
          platform: "android",
          mode: "thought_capture",
          raw_text: "중복 전송 테스트",
        },
        {
          event_uuid: "evt-2",
          device_id: "galaxy-s24",
          platform: "android",
          mode: "dictation",
          raw_text:
            "오늘 밤에는 조금 피곤하지만 안드로이드 음성 키보드 프로토타입 구조를 잡아야 한다.",
          active_app: "KakaoTalk",
        },
      ],
    };

    const ingestRes = await handler(
      new Request("http://localhost/api/v1/logs/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batchPayload),
      }),
    );
    expect(ingestRes.status).toBe(200);
    const ingest = (await ingestRes.json()) as BatchIngestResult;
    expect(ingest.received).toBe(3);
    expect(ingest.inserted).toBe(2);
    expect(ingest.duplicates).toBe(1);

    const synthRes = await handler(
      new Request("http://localhost/api/v1/synthesize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(synthRes.status).toBe(200);
    const synth = (await synthRes.json()) as SynthesizeResult;
    expect(synth.synthesized_logs).toBe(2);
    expect(synth.extracted_fragments).toBe(2);
    expect(synth.remaining_pending).toBe(0);
    expect(synth.persona_markdown).toContain("독립적인 개인 디지털 자아");

    const askRes = await handler(
      new Request("http://localhost/api/v1/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: "내가 왜 디지털 자아 서버를 만들려고 하지?",
          mode: "recall",
        }),
      }),
    );
    expect(askRes.status).toBe(200);
    const ask = (await askRes.json()) as AskResult;
    expect(ask.used_memories.length).toBeGreaterThan(0);
    expect(ask.answer).toContain("디지털 자아");

    const chatRes = await handler(
      new Request("http://localhost/api/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: "s-1",
          message: "오늘 내 컨디션이랑 작업 계획 좀 챙겨줘",
          mode: "care",
          save_to_memory: true,
          platform: "android",
        }),
      }),
    );
    expect(chatRes.status).toBe(200);
    const chat = (await chatRes.json()) as ChatResult;
    expect(chat.session_id).toBe("s-1");
    expect(chat.saved_to_memory).toBe(true);

    const snapRes = await handler(
      new Request("http://localhost/api/v1/snapshot"),
    );
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as DigitalSelfSnapshot;
    expect(snap.stats.total_logs).toBe(3);
    expect(snap.stats.pending_logs).toBe(1);
    expect(snap.stats.total_memories).toBe(2);

    const ovRes = await handler(
      new Request("http://localhost/api/v1/overview"),
    );
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      total_logs: number;
      pending_logs: number;
      memory_stats: { total_fragments: number };
      recent_syntheses: unknown[];
    };
    expect(ov.total_logs).toBe(3);
    expect(ov.pending_logs).toBe(1);
    expect(ov.memory_stats.total_fragments).toBe(2);
    expect(ov.recent_syntheses.length).toBe(1);

    const searchRes = await handler(
      new Request(
        "http://localhost/api/v1/memories/search?q=안드로이드&limit=5",
      ),
    );
    expect(searchRes.status).toBe(200);
    const searchHits = (await searchRes.json()) as Array<{
      fragment: { summary: string };
    }>;
    expect(searchHits.length).toBeGreaterThan(0);

    const logsRes = await handler(
      new Request(
        "http://localhost/api/v1/logs?mode=dictation&only_pending=false&limit=10",
      ),
    );
    expect(logsRes.status).toBe(200);
    const logsPage = (await logsRes.json()) as {
      entries: Array<{ id: number }>;
      total_count: number;
    };
    expect(logsPage.total_count).toBe(1);

    const delRes = await handler(
      new Request(`http://localhost/api/v1/logs/${logsPage.entries[0].id}`, {
        method: "DELETE",
      }),
    );
    expect(delRes.status).toBe(200);
  });

  it("streams SSE progress and drains pending batches in background", async () => {
    const { handler } = createTestHandler();

    const ingestRes = await handler(
      new Request("http://localhost/api/v1/logs/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          logs: [
            {
              event_uuid: "bg-1",
              device_id: "mac",
              platform: "macos",
              raw_text: "첫 번째 배경 로그",
            },
            {
              event_uuid: "bg-2",
              device_id: "mac",
              platform: "macos",
              raw_text: "두 번째 배경 로그",
            },
          ],
        }),
      }),
    );
    expect(ingestRes.status).toBe(200);

    const sseRes = await handler(new Request("http://localhost/api/v1/events"));
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body?.getReader();
    const firstChunk = reader ? await reader.read() : null;
    const chunkText = firstChunk?.value
      ? new TextDecoder().decode(firstChunk.value)
      : "";
    expect(chunkText).toContain("event: progress");
    await reader?.cancel();

    const startRes = await handler(
      new Request("http://localhost/api/v1/synthesize/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batch_limit: 1, drain_all: true }),
      }),
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { started: boolean };
    expect(startJson.started).toBe(true);

    // Wait briefly for offline background synthesis to drain both 1-log batches
    let finalProgress = {
      running: true,
      phase: "idle",
      overall_completed: 0,
      remaining_pending: 2,
    };
    for (let i = 0; i < 20; i++) {
      const progRes = await handler(
        new Request("http://localhost/api/v1/synthesize/progress"),
      );
      const progJson = (await progRes.json()) as {
        progress: typeof finalProgress;
      };
      finalProgress = progJson.progress;
      if (!finalProgress.running && finalProgress.phase === "done") break;
      await Bun.sleep(25);
    }

    expect(finalProgress.running).toBe(false);
    expect(finalProgress.phase).toBe("done");
    expect(finalProgress.overall_completed).toBe(2);
    expect(finalProgress.remaining_pending).toBe(0);

    const badTranscribe = await handler(
      new Request("http://localhost/api/v1/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(badTranscribe.status).toBe(400);

    // Silent 16kHz WAV (44-byte header + 3200 zero bytes) must be rejected by silence-gate
    const silentWav = Buffer.alloc(44 + 3200, 0);
    const silentRes = await handler(
      new Request("http://localhost/api/v1/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          audio_base64: silentWav.toString("base64"),
          mime_type: "audio/wav",
        }),
      }),
    );
    expect(silentRes.status).toBe(200);
    const silentJson = (await silentRes.json()) as {
      text: string;
      provider: string;
    };
    expect(silentJson.text).toBe("");
    expect(silentJson.provider).toBe("silence-gate");
  });

  it("manages correction candidates review queue, ignores rejected items, and syncs dictionary", async () => {
    const { handler } = createTestHandler();

    // 1. Enqueue candidates (with a duplicate occurrence to verify occurrence_count increments)
    const enqueueRes = await handler(
      new Request("http://localhost/api/v1/correction-candidates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidates: [
            {
              wrong: "끌로드",
              correct: "Claude",
              confidence: "medium",
              category: "proper_noun",
              reason: "음차 표기",
            },
            {
              wrong: "끌로드",
              correct: "Claude",
              confidence: "high",
              category: "proper_noun",
            },
            {
              wrong: "안돼요",
              correct: "안되요",
              confidence: "low",
              category: "typo",
            },
          ],
        }),
      }),
    );
    expect(enqueueRes.status).toBe(200);
    const enqueueJson = (await enqueueRes.json()) as {
      queued: number;
      candidates: Array<{
        id: number;
        wrong: string;
        correct: string;
        occurrence_count: number;
        confidence: string;
      }>;
    };
    expect(enqueueJson.queued).toBe(3);
    expect(enqueueJson.candidates.length).toBe(2);

    const claudeCand = enqueueJson.candidates.find(
      (c) => c.wrong === "끌로드",
    )!;
    expect(claudeCand.occurrence_count).toBe(2);
    expect(claudeCand.confidence).toBe("high");

    const badCand = enqueueJson.candidates.find((c) => c.wrong === "안돼요")!;

    // 2. Approve the good candidate with slight edit
    const approveRes = await handler(
      new Request(
        `http://localhost/api/v1/correction-candidates/${claudeCand.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "approve",
            wrong: "클로드",
            correct: "Claude",
            match_mode: "jamo_fuzzy",
          }),
        },
      ),
    );
    expect(approveRes.status).toBe(200);

    // 3. Ignore the bad candidate
    const ignoreRes = await handler(
      new Request(
        `http://localhost/api/v1/correction-candidates/${badCand.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "ignore" }),
        },
      ),
    );
    expect(ignoreRes.status).toBe(200);

    // 4. Re-submitting the ignored or already-in-dictionary pair must be skipped
    const reEnqueue = await handler(
      new Request("http://localhost/api/v1/correction-candidates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidates: [
            { wrong: "클로드", correct: "Claude" },
            { wrong: "안돼요", correct: "안되요" },
          ],
        }),
      }),
    );
    const reJson = (await reEnqueue.json()) as {
      queued: number;
      skipped: number;
    };
    expect(reJson.queued).toBe(0);
    expect(reJson.skipped).toBe(2);

    // 5. Verify dictionary reflects the approved entry and supports toggle/delete
    const dictRes = await handler(
      new Request("http://localhost/api/v1/dictionary"),
    );
    const dictJson = (await dictRes.json()) as {
      entries: Array<{
        id: string;
        wrong: string;
        correct: string;
        enabled: boolean;
      }>;
    };
    expect(dictJson.entries.length).toBe(1);
    expect(dictJson.entries[0].wrong).toBe("클로드");
    expect(dictJson.entries[0].correct).toBe("Claude");

    // 6. Log analysis (offline fallback compares raw_text vs processed_text)
    await handler(
      new Request("http://localhost/api/v1/logs/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          logs: [
            {
              event_uuid: "spell-log-1",
              device_id: "mac-1",
              platform: "macos",
              raw_text: "오늘 우타가 생겼다",
              processed_text: "오늘 오타가 생겼다",
            },
          ],
        }),
      }),
    );
    const analyzeRes = await handler(
      new Request("http://localhost/api/v1/correction-candidates/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 5 }),
      }),
    );
    expect(analyzeRes.status).toBe(200);
    const analyzeJson = (await analyzeRes.json()) as {
      analyzed_logs: number;
      queued_candidates: number;
    };
    expect(analyzeJson.analyzed_logs).toBe(1);
    expect(analyzeJson.queued_candidates).toBe(1);

    // 7. Spellcheck auto-collect settings persist via GET/PUT
    const spellGet = await handler(
      new Request("http://localhost/api/v1/spellcheck-settings"),
    );
    expect(spellGet.status).toBe(200);
    const spellGetJson = (await spellGet.json()) as {
      auto_collect_enabled: boolean;
      auto_collect_every: number;
    };
    expect(spellGetJson.auto_collect_enabled).toBe(true);
    expect(spellGetJson.auto_collect_every).toBe(10);

    const spellPut = await handler(
      new Request("http://localhost/api/v1/spellcheck-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          auto_collect_enabled: false,
          auto_collect_every: 5,
        }),
      }),
    );
    expect(spellPut.status).toBe(200);
    const spellPutJson = (await spellPut.json()) as {
      auto_collect_enabled: boolean;
      auto_collect_every: number;
    };
    expect(spellPutJson.auto_collect_enabled).toBe(false);
    expect(spellPutJson.auto_collect_every).toBe(5);
  });

  it("applies incremental persona JSON patches without rewriting untouched sections", () => {
    const initial = `---
schema: digital-self/v1
---

# Digital Self

Intro line.

## Identity & Core Context
- (Not yet synthesized)

## Active Projects & Work Context
- Building Handy2 desktop voice tool
  - Rust + Tauri backend
- Evaluating cloud cost

## Recent Captured Notes (Offline Sync)
- [2026-12-15 | macos] old offline note
`;

    const indexed = formatPersonaForPatchPrompt(initial);
    expect(indexed).toContain("## Identity & Core Context\n(empty)");
    expect(indexed).toContain(
      "[1] - Building Handy2 desktop voice tool\n  - Rust + Tauri backend",
    );
    expect(indexed).toContain("[2] - Evaluating cloud cost");
    expect(indexed).toContain("[3] - [2026-12-15 | macos] old offline note");

    const patchOutput = JSON.stringify({
      ops: [
        {
          op: "add",
          section: "Identity & Core Context",
          text: "Korean developer prioritizing data sovereignty",
        },
        {
          op: "replace",
          id: 2,
          text: "- Optimizing Gemini token costs with JSON patches",
        },
        { op: "remove", id: 3 },
      ],
    });

    const applied = applyPersonaPatch(initial, patchOutput);
    expect(applied.parsedJson).toBe(true);
    expect(applied.usedFullRewriteFallback).toBe(false);
    expect(applied.appliedOps).toBe(3);
    expect(applied.markdown).toContain(
      "## Identity & Core Context\n- Korean developer prioritizing data sovereignty",
    );
    expect(applied.markdown).not.toContain("(Not yet synthesized)");
    expect(applied.markdown).toContain(
      "- Building Handy2 desktop voice tool\n  - Rust + Tauri backend",
    );
    expect(applied.markdown).toContain(
      "- Optimizing Gemini token costs with JSON patches",
    );
    expect(applied.markdown).not.toContain("Evaluating cloud cost");
    expect(applied.markdown).not.toContain(
      "Recent Captured Notes (Offline Sync)",
    );

    const noop = applyPersonaPatch(applied.markdown, '{"ops":[]}');
    expect(noop.parsedJson).toBe(true);
    expect(noop.appliedOps).toBe(0);
    expect(noop.markdown).toBe(applied.markdown);
  });

  it("routes STT, recall, and consolidation to dedicated models with minimal thinking", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "digital-self-routing-"));
    tempDirs.push(dataDir);

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      calls.push({ url, body });

      if (url.includes(":embedContent")) {
        return new Response(
          JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }

      const isConsolidation = url.includes("gemini-4-hydrogen");
      const text = isConsolidation
        ? JSON.stringify({
            ops: [
              {
                op: "add",
                section: "Active Projects & Work Context",
                text: "- Token cost optimization active",
              },
            ],
          })
        : url.includes("generateContent") &&
            JSON.stringify(body).includes("verbatim")
          ? "테스트 음성 인식 결과"
          : JSON.stringify({
              summary: "토큰 비용 최적화 테스트",
              facts: ["비용 절감 테스트 중"],
              emotion: null,
              preferences: [],
              keywords: ["토큰", "최적화"],
              category: "work_project",
              importance: 6,
              memory_tier: "standard",
            });

      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text }] } }],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 0,
            totalTokenCount: 120,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const config = loadConfigFromEnv({
        dataDir,
        llmProvider: "gemini",
        llmApiKey: "test-key",
        llmModel: "gemini-3.8-flash",
        shortTermModel: "gemini-3.5-flash-lite",
        sttModel: "gemini-3.5-flash-lite",
        consolidationModel: "gemini-4-hydrogen",
        embeddingModel: "gemini-embedding-2",
      });
      const gateway = new LlmGateway(config);
      expect(gateway.getShortTermModel()).toBe("gemini-3.5-flash-lite");
      expect(gateway.getSttModel()).toBe("gemini-3.5-flash-lite");
      expect(gateway.getConsolidationModel()).toBe("gemini-4-hydrogen");

      const { handler } = createApp(config);

      // 1. STT must use sttModel (gemini-3.5-flash-lite) + minimal thinking, NOT gemini-4-hydrogen
      const toneWav = Buffer.alloc(44 + 3200, 0);
      for (let i = 44; i + 1 < toneWav.length; i += 2) {
        toneWav.writeInt16LE(1500, i);
      }
      const sttRes = await handler(
        new Request("http://localhost/api/v1/transcribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audio_base64: toneWav.toString("base64"),
            mime_type: "audio/wav",
          }),
        }),
      );
      expect(sttRes.status).toBe(200);
      const sttJson = (await sttRes.json()) as { model: string; text: string };
      expect(sttJson.model).toBe("gemini-3.5-flash-lite");
      expect(sttJson.text).toBe("테스트 음성 인식 결과");

      const sttCall = calls[0];
      expect(sttCall.url).toContain("gemini-3.5-flash-lite");
      expect(
        (
          sttCall.body.generationConfig as {
            thinkingConfig?: { thinkingLevel?: string };
          }
        ).thinkingConfig,
      ).toEqual({
        thinkingLevel: "minimal",
      });

      // 2. Synthesis consolidation must use consolidationModel (gemini-4-hydrogen) + minimal thinking + JSON patch
      await handler(
        new Request("http://localhost/api/v1/logs/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            logs: [
              {
                event_uuid: "opt-1",
                device_id: "mac",
                platform: "macos",
                raw_text: "토큰 비용 최적화 테스트 로그입니다.",
              },
            ],
          }),
        }),
      );
      const synthRes = await handler(
        new Request("http://localhost/api/v1/synthesize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
      );
      expect(synthRes.status).toBe(200);
      const synthJson = (await synthRes.json()) as SynthesizeResult;
      expect(synthJson.persona_markdown).toContain(
        "Token cost optimization active",
      );
      expect(synthJson.synthesis?.model_name).toBe("gemini-4-hydrogen");

      const hydrogenCall = calls.find((c) =>
        c.url.includes("gemini-4-hydrogen"),
      );
      expect(hydrogenCall).toBeTruthy();
      expect(
        (
          hydrogenCall!.body.generationConfig as {
            thinkingConfig?: { thinkingLevel?: string };
          }
        ).thinkingConfig,
      ).toEqual({ thinkingLevel: "minimal" });

      // 3. Recall mode must route to shortTermModel + minimal thinking
      calls.length = 0;
      const askRes = await handler(
        new Request("http://localhost/api/v1/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: "최적화 테스트가 뭐였지?",
            mode: "recall",
          }),
        }),
      );
      expect(askRes.status).toBe(200);
      const askJson = (await askRes.json()) as AskResult;
      expect(askJson.model).toBe("gemini-3.5-flash-lite");
      expect(calls.some((c) => c.url.includes("gemini-4-hydrogen"))).toBe(
        false,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("manages voice triggers, deduplicates inbox appends, and runs post-process", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "digital-self-inbox-test-"));
    tempDirs.push(dataDir);
    const inboxFile = join(dataDir, "01_Inbox.md");
    writeFileSync(inboxFile, "# Inbox\n", "utf8");

    const config = loadConfigFromEnv({
      dataDir,
      obsidianInboxPath: inboxFile,
      llmProvider: "none",
    });
    const { handler } = createApp(config);

    // 1. Default voice triggers & snapshot exposure
    const vtRes = await handler(
      new Request("http://localhost/api/v1/voice-triggers"),
    );
    expect(vtRes.status).toBe(200);
    const vtJson = (await vtRes.json()) as {
      enabled: boolean;
      wake_words: string[];
      rules: Array<{ id: string }>;
    };
    expect(vtJson.enabled).toBe(true);
    expect(vtJson.wake_words).toContain("자비스");
    expect(vtJson.rules.some((r) => r.id === "default_inbox_capture")).toBe(
      true,
    );

    const putRes = await handler(
      new Request("http://localhost/api/v1/voice-triggers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wake_words: ["자비스", "자비스야", "Jarvis"],
        }),
      }),
    );
    expect(putRes.status).toBe(200);

    // 2. Inbox append with event_uuid idempotency
    const payload = {
      event_uuid: "inbox-evt-1",
      device_id: "galaxy-s24",
      platform: "android",
      timestamp: 1797556000,
      text: "주말에 홈서버 백업 점검",
      raw_text: "자비스 인박스, 주말에 홈서버 백업 점검",
    };

    const firstInbox = await handler(
      new Request("http://localhost/api/v1/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    expect(firstInbox.status).toBe(200);
    const firstJson = (await firstInbox.json()) as {
      ok: boolean;
      duplicate: boolean;
      appended: boolean;
      file_name: string;
    };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.duplicate).toBe(false);
    expect(firstJson.appended).toBe(true);
    expect(firstJson.file_name).toBe("01_Inbox.md");

    const dupInbox = await handler(
      new Request("http://localhost/api/v1/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    expect(dupInbox.status).toBe(200);
    const dupJson = (await dupInbox.json()) as {
      duplicate: boolean;
      appended: boolean;
    };
    expect(dupJson.duplicate).toBe(true);
    expect(dupJson.appended).toBe(false);

    const content = readFileSync(inboxFile, "utf8");
    const lines = content.trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[1]).toContain("주말에 홈서버 백업 점검");

    // 3. Post-process passthrough when LLM is none
    const ppRes = await handler(
      new Request("http://localhost/api/v1/post-process", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "오늘 회의 내일로 미룹시다",
          rule_id: "default_improve_transcriptions",
        }),
      }),
    );
    expect(ppRes.status).toBe(200);
    const ppJson = (await ppRes.json()) as {
      processed_text: string;
      used_llm: boolean;
    };
    expect(ppJson.processed_text).toBe("오늘 회의 내일로 미룹시다");
    expect(ppJson.used_llm).toBe(false);
  });

  it("supports per-rule relative target_path with date tokens, traversal guard, and app_scheme actions", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "digital-self-multi-output-"));
    tempDirs.push(dataDir);
    const vaultRoot = join(dataDir, "vault");
    mkdirSync(vaultRoot, { recursive: true });
    mkdirSync(join(vaultRoot, ".obsidian"), { recursive: true });
    mkdirSync(join(vaultRoot, "Notes"), { recursive: true });
    const inboxFile = join(vaultRoot, "01_Inbox.md");
    writeFileSync(inboxFile, "# Inbox\n", "utf8");
    writeFileSync(join(vaultRoot, "Notes", "ideas.md"), "# Ideas\n", "utf8");
    writeFileSync(join(vaultRoot, ".obsidian", "app.md"), "hidden", "utf8");

    const config = loadConfigFromEnv({
      dataDir,
      obsidianVaultRoot: vaultRoot,
      obsidianInboxPath: inboxFile,
      llmProvider: "none",
    });
    const { handler } = createApp(config);

    // Vault file picker lists non-hidden .md/.txt relative paths
    const vfRes = await handler(
      new Request("http://localhost/api/v1/vault-files"),
    );
    expect(vfRes.status).toBe(200);
    const vfJson = (await vfRes.json()) as {
      vault_root_configured: boolean;
      files: string[];
    };
    expect(vfJson.vault_root_configured).toBe(true);
    expect(vfJson.files).toEqual(["01_Inbox.md", "Notes/ideas.md"]);

    // Initially unconfigured before any PUT
    const initialVt = (await (
      await handler(new Request("http://localhost/api/v1/voice-triggers"))
    ).json()) as { configured?: boolean };
    expect(initialVt.configured).toBe(false);

    // Save rules with custom target file path + app scheme + webhook
    const putRes = await handler(
      new Request("http://localhost/api/v1/voice-triggers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rules: [
            {
              id: "rule_daily_note",
              name: "Daily Note",
              voice_triggers: ["데일리"],
              use_llm: false,
              output_target: "append_file",
              output_file_path: "Daily/{{YYYY-MM-DD}}.md",
              append_line_template: "- {{HH:mm}} {{text}}",
            },
            {
              id: "rule_things",
              name: "Things Task",
              voice_triggers: ["할일"],
              use_llm: false,
              output_target: "app_scheme",
              app_url_template: "things:///add?title={{text}}",
            },
            {
              id: "rule_webhook",
              name: "Webhook",
              voice_triggers: ["웹훅"],
              use_llm: false,
              output_target: "app_scheme",
              app_url_template: "https://hooks.example.test/voice?q={{text}}",
            },
          ],
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const savedVt = (await putRes.json()) as {
      configured?: boolean;
      rules: Array<{
        id: string;
        output_target: string;
        output_file_path?: string;
        app_url_template?: string;
      }>;
    };
    expect(savedVt.configured).toBe(true);
    expect(savedVt.rules[0].output_file_path).toBe("Daily/{{YYYY-MM-DD}}.md");
    expect(savedVt.rules[1].output_target).toBe("app_scheme");
    expect(savedVt.rules[1].app_url_template).toBe(
      "things:///add?title={{text}}",
    );

    // Append to per-rule relative path with date token expansion
    const appendRes = await handler(
      new Request("http://localhost/api/v1/file-append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_uuid: "daily-evt-1",
          device_id: "macmini",
          platform: "macos",
          timestamp: 1797556000,
          text: "데일리 노트 기록 테스트",
          target_path: "Daily/{{YYYY-MM-DD}}.md",
          line_template: "- {{HH:mm}} {{text}}",
        }),
      }),
    );
    expect(appendRes.status).toBe(200);
    const appendJson = (await appendRes.json()) as {
      appended: boolean;
      file_name: string;
      file_path?: string;
    };
    expect(appendJson.appended).toBe(true);
    expect(appendJson.file_path).toMatch(/^Daily\/\d{4}-\d{2}-\d{2}\.md$/);
    const writtenDaily = readFileSync(
      join(vaultRoot, appendJson.file_path!),
      "utf8",
    );
    expect(writtenDaily).toContain("데일리 노트 기록 테스트");

    // Traversal outside vault root must be blocked
    const escapeRes = await handler(
      new Request("http://localhost/api/v1/file-append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_uuid: "escape-evt-1",
          device_id: "macmini",
          platform: "macos",
          text: "should fail",
          target_path: "../outside.md",
        }),
      }),
    );
    const escapeJson = (await escapeRes.json()) as {
      appended: boolean;
      reason?: string;
    };
    expect(escapeJson.appended).toBe(false);
    expect(escapeJson.reason).toBe("target_path_outside_vault_root");

    // Custom scheme delegates rendering cleanly to client
    const schemeRes = await handler(
      new Request("http://localhost/api/v1/app-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_uuid: "scheme-evt-1",
          device_id: "galaxy",
          platform: "android",
          text: "우유 사기",
          rule_id: "rule_things",
        }),
      }),
    );
    const schemeJson = (await schemeRes.json()) as {
      ok: boolean;
      executed_by: string;
      rendered_url: string;
    };
    expect(schemeJson.ok).toBe(true);
    expect(schemeJson.executed_by).toBe("client");
    expect(schemeJson.rendered_url).toBe(
      `things:///add?title=${encodeURIComponent("우유 사기")}`,
    );

    // Blocked dangerous schemes
    const badSchemeRes = await handler(
      new Request("http://localhost/api/v1/app-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_uuid: "bad-scheme-1",
          text: "test",
          url_template: "file:///etc/passwd?x={{text}}",
        }),
      }),
    );
    const badSchemeJson = (await badSchemeRes.json()) as {
      ok: boolean;
      reason?: string;
    };
    expect(badSchemeJson.ok).toBe(false);
    expect(badSchemeJson.reason).toBe("blocked_url_scheme:file");

    // HTTP webhook executes server-side
    const origFetch = globalThis.fetch;
    const webhookCalls: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      webhookCalls.push({
        url: String(input),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response('{"accepted":true}', { status: 202 });
    }) as typeof fetch;
    try {
      const hookRes = await handler(
        new Request("http://localhost/api/v1/app-action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            event_uuid: "hook-evt-1",
            device_id: "macmini",
            platform: "macos",
            text: "알림 전송",
            rule_id: "rule_webhook",
          }),
        }),
      );
      const hookJson = (await hookRes.json()) as {
        ok: boolean;
        executed_by: string;
        status_code?: number;
      };
      expect(hookJson.ok).toBe(true);
      expect(hookJson.executed_by).toBe("server_webhook");
      expect(hookJson.status_code).toBe(202);
      expect(webhookCalls.length).toBe(1);
      expect(webhookCalls[0].url).toBe(
        `https://hooks.example.test/voice?q=${encodeURIComponent("알림 전송")}`,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
