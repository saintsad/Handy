import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, loadConfigFromEnv } from "../src/server";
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
    expect(await uiRes.text()).toContain("Sovereign Digital Self");

    const healthRes = await handler(new Request("http://localhost/health"));
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; llm_provider: string };
    expect(health.ok).toBe(true);
    expect(health.llm_provider).toBe("none");
  });

  it("enforces bearer token auth when API_TOKEN is set", async () => {
    const { handler } = createTestHandler("secret-token-123");

    const unauth = await handler(new Request("http://localhost/api/v1/snapshot"));
    expect(unauth.status).toBe(401);

    const wrong = await handler(
      new Request("http://localhost/api/v1/snapshot", {
        headers: { Authorization: "Bearer wrong" },
      })
    );
    expect(wrong.status).toBe(401);

    const ok = await handler(
      new Request("http://localhost/api/v1/snapshot", {
        headers: { Authorization: "Bearer secret-token-123" },
      })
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
          raw_text: "나는 대기업 포털에 종속되지 않는 독립적인 개인 디지털 자아 서버를 만들고 싶다.",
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
          raw_text: "오늘 밤에는 조금 피곤하지만 안드로이드 음성 키보드 프로토타입 구조를 잡아야 한다.",
          active_app: "KakaoTalk",
        },
      ],
    };

    const ingestRes = await handler(
      new Request("http://localhost/api/v1/logs/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batchPayload),
      })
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
      })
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
      })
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
      })
    );
    expect(chatRes.status).toBe(200);
    const chat = (await chatRes.json()) as ChatResult;
    expect(chat.session_id).toBe("s-1");
    expect(chat.saved_to_memory).toBe(true);

    const snapRes = await handler(new Request("http://localhost/api/v1/snapshot"));
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as DigitalSelfSnapshot;
    expect(snap.stats.total_logs).toBe(3);
    expect(snap.stats.pending_logs).toBe(1);
    expect(snap.stats.total_memories).toBe(2);
  });
});
