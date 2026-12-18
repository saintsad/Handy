import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { DigitalSelfStore } from "./db";
import { DigitalSelfEngine } from "./engine";
import { DEFAULT_APPEND_TEMPLATE, listVaultFiles } from "./inbox";
import { LlmGateway } from "./llm";
import type {
  AppActionInput,
  CandidateCategory,
  CandidateConfidence,
  CandidateStatus,
  EntrySource,
  InboxCaptureInput,
  JarvisMode,
  LlmProviderKind,
  MatchMode,
  PostProcessRequest,
  ServerConfig,
  VoiceLogInput,
  VoiceTriggerConfig,
} from "./types";
import { renderWebConsoleHtml } from "./ui";

export function loadConfigFromEnv(
  overrides?: Partial<ServerConfig>,
): ServerConfig {
  const providerRaw = (process.env.LLM_PROVIDER || "none").toLowerCase();
  const llmProvider: LlmProviderKind =
    providerRaw === "ollama" ||
    providerRaw === "openai" ||
    providerRaw === "gemini"
      ? providerRaw
      : "none";

  const obsidianInboxPath =
    overrides?.obsidianInboxPath ??
    (process.env.OBSIDIAN_INBOX_PATH || "").trim();
  const obsidianVaultRoot =
    overrides?.obsidianVaultRoot ??
    ((process.env.OBSIDIAN_VAULT_ROOT || "").trim() ||
      (obsidianInboxPath ? dirname(obsidianInboxPath) : ""));

  return {
    port: overrides?.port ?? Number(process.env.PORT || 8790),
    host: overrides?.host ?? (process.env.HOST || "0.0.0.0"),
    dataDir: overrides?.dataDir ?? resolve(process.env.DATA_DIR || "./data"),
    apiToken: overrides?.apiToken ?? (process.env.API_TOKEN || "").trim(),
    obsidianVaultRoot,
    obsidianInboxPath,
    obsidianInboxTemplate:
      overrides?.obsidianInboxTemplate ??
      ((process.env.OBSIDIAN_INBOX_TEMPLATE || "").trim() ||
        DEFAULT_APPEND_TEMPLATE),
    hostAppBridgeUrl:
      overrides?.hostAppBridgeUrl ??
      (process.env.HOST_APP_BRIDGE_URL || "").trim(),
    llmProvider: overrides?.llmProvider ?? llmProvider,
    llmBaseUrl:
      overrides?.llmBaseUrl ?? (process.env.LLM_BASE_URL || "").trim(),
    llmApiKey: overrides?.llmApiKey ?? (process.env.LLM_API_KEY || "").trim(),
    llmModel: overrides?.llmModel ?? (process.env.LLM_MODEL || "").trim(),
    shortTermModel:
      overrides?.shortTermModel ?? (process.env.SHORT_TERM_MODEL || "").trim(),
    consolidationModel:
      overrides?.consolidationModel ??
      (process.env.CONSOLIDATION_MODEL || "").trim(),
    sttModel: overrides?.sttModel ?? (process.env.STT_MODEL || "").trim(),
    embeddingModel:
      overrides?.embeddingModel ?? (process.env.EMBEDDING_MODEL || "").trim(),
  };
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(),
    },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

function isAuthorized(req: Request, apiToken: string, url?: URL): boolean {
  if (!apiToken) return true;
  const auth = req.headers.get("authorization") || "";
  if (auth === `Bearer ${apiToken}`) return true;
  if (url && url.pathname === "/api/v1/events") {
    return url.searchParams.get("token") === apiToken;
  }
  return false;
}

async function readJsonBody<T>(req: Request): Promise<T> {
  const text = await req.text();
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}

function getLanUrls(port: number): string[] {
  const urls: string[] = [];
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries ?? []) {
      if (info.family === "IPv4" && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

export function createApp(config: ServerConfig) {
  const store = new DigitalSelfStore(config.dataDir);
  const llm = new LlmGateway(config);
  const engine = new DigitalSelfEngine(store, llm);
  const apkPath = resolve(
    import.meta.dir,
    "../../mobile-android/app/build/outputs/apk/debug/app-debug.apk",
  );

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (req.method === "GET" && path === "/") {
      const lanUrls = getLanUrls(config.port);
      const hasApk = existsSync(apkPath);
      return new Response(
        renderWebConsoleHtml(Boolean(config.apiToken), lanUrls, hasApk),
        {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        },
      );
    }

    if (req.method === "GET" && path === "/download/android.apk") {
      if (!existsSync(apkPath)) {
        return errorResponse(
          "Android APK not built yet at mobile-android/app/build/outputs/apk/debug/app-debug.apk",
          404,
        );
      }
      return new Response(Bun.file(apkPath), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition":
            'attachment; filename="handy-digital-self.apk"',
          ...corsHeaders(),
        },
      });
    }

    if (req.method === "GET" && path === "/health") {
      return jsonResponse({
        ok: true,
        service: "digital-self-server",
        llm_provider: config.llmProvider,
        llm_configured: llm.isConfigured(),
        models: {
          llm: config.llmModel || null,
          short_term: llm.getShortTermModel() || null,
          consolidation: llm.getConsolidationModel() || null,
          stt: llm.getSttModel() || null,
          embedding: config.embeddingModel || null,
        },
        lan_urls: getLanUrls(config.port),
        apk_available: existsSync(apkPath),
        inbox_configured: Boolean(config.obsidianInboxPath.trim()),
        inbox_file_name: config.obsidianInboxPath.trim()
          ? basename(config.obsidianInboxPath.trim())
          : null,
        stats: store.getStats(),
      });
    }

    if (path.startsWith("/api/") && !isAuthorized(req, config.apiToken, url)) {
      return errorResponse(
        "Unauthorized: invalid or missing Bearer token.",
        401,
      );
    }

    if (req.method === "GET" && path === "/api/v1/events") {
      const encoder = new TextEncoder();
      let cleanup: (() => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const sendSnapshot = (payload: unknown) => {
            try {
              controller.enqueue(
                encoder.encode(
                  `event: progress\ndata: ${JSON.stringify(payload)}\n\n`,
                ),
              );
            } catch {
              // Stream closed
            }
          };
          sendSnapshot(engine.getProgressSnapshot());
          const unsub = engine.subscribeProgress((snap) => sendSnapshot(snap));
          const timer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              // Stream closed
            }
          }, 8000);
          cleanup = () => {
            clearInterval(timer);
            unsub();
          };
        },
        cancel() {
          cleanup?.();
          cleanup = null;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          ...corsHeaders(),
        },
      });
    }

    try {
      if (req.method === "POST" && path === "/api/v1/logs/batch") {
        const body = await readJsonBody<{ logs?: VoiceLogInput[] }>(req);
        if (!Array.isArray(body.logs)) {
          return errorResponse("Request body must include a 'logs' array.");
        }
        return jsonResponse(engine.ingestLogsBatch(body.logs));
      }

      if (req.method === "GET" && path === "/api/v1/logs") {
        const limit = Number(url.searchParams.get("limit") || 50);
        const offset = Number(url.searchParams.get("offset") || 0);
        const query = url.searchParams.get("q") || undefined;
        const mode = url.searchParams.get("mode") || undefined;
        const onlyPending = url.searchParams.get("only_pending") === "true";
        return jsonResponse(
          store.listVoiceLogs(limit, offset, query, mode, onlyPending),
        );
      }

      if (req.method === "DELETE" && path.startsWith("/api/v1/logs/")) {
        const idStr = path.slice("/api/v1/logs/".length);
        const id = Number(idStr);
        if (!Number.isInteger(id) || id <= 0) {
          return errorResponse("Invalid voice log id.", 400);
        }
        const deleted = store.deleteVoiceLog(id);
        if (!deleted) {
          return errorResponse(`Voice log ${id} not found.`, 404);
        }
        return jsonResponse({ ok: true, id });
      }

      if (req.method === "GET" && path === "/api/v1/overview") {
        return jsonResponse(engine.getOverview());
      }

      if (req.method === "GET" && path === "/api/v1/memories/search") {
        const query = url.searchParams.get("q") || "";
        const limit = Number(url.searchParams.get("limit") || 16);
        return jsonResponse(await engine.searchMemories(query, limit));
      }

      if (req.method === "GET" && path === "/api/v1/synthesize/progress") {
        return jsonResponse(engine.getProgressSnapshot());
      }

      if (req.method === "POST" && path === "/api/v1/synthesize/start") {
        const body = await readJsonBody<{
          batch_limit?: number;
          drain_all?: boolean;
        }>(req);
        const limit =
          typeof body.batch_limit === "number" ? body.batch_limit : 40;
        const drainAll =
          body.drain_all !== undefined ? Boolean(body.drain_all) : true;
        return jsonResponse(engine.startBackgroundSynthesis(limit, drainAll));
      }

      if (req.method === "POST" && path === "/api/v1/synthesize") {
        const body = await readJsonBody<{
          batch_limit?: number;
          drain_all?: boolean;
        }>(req);
        const limit =
          typeof body.batch_limit === "number" ? body.batch_limit : 40;
        return jsonResponse(
          await engine.synthesizePending(limit, {
            drainAll: Boolean(body.drain_all),
          }),
        );
      }

      if (req.method === "POST" && path === "/api/v1/transcribe") {
        const body = await readJsonBody<{
          audio_base64?: string;
          mime_type?: string;
          language?: string;
        }>(req);
        if (!body.audio_base64?.trim()) {
          return errorResponse("'audio_base64' is required.");
        }
        return jsonResponse(
          await engine.transcribeAudio({
            audioBase64: body.audio_base64,
            mimeType: body.mime_type,
            language: body.language,
          }),
        );
      }

      if (req.method === "POST" && path === "/api/v1/ask") {
        const body = await readJsonBody<{
          question?: string;
          mode?: JarvisMode;
        }>(req);
        if (!body.question?.trim()) {
          return errorResponse("'question' is required.");
        }
        return jsonResponse(
          await engine.ask(body.question, body.mode ?? "recall"),
        );
      }

      if (req.method === "POST" && path === "/api/v1/chat") {
        const body = await readJsonBody<{
          session_id?: string;
          message?: string;
          mode?: JarvisMode;
          save_to_memory?: boolean;
          device_id?: string;
          platform?: "android" | "ios" | "macos" | "windows" | "linux" | "web";
        }>(req);
        if (!body.message?.trim()) {
          return errorResponse("'message' is required.");
        }
        return jsonResponse(
          await engine.chat({
            sessionId: body.session_id,
            message: body.message,
            mode: body.mode ?? "care",
            saveToMemory: Boolean(body.save_to_memory),
            deviceId: body.device_id,
            platform: body.platform,
          }),
        );
      }

      if (req.method === "GET" && path === "/api/v1/snapshot") {
        return jsonResponse(engine.getSnapshot());
      }

      if (req.method === "GET" && path === "/api/v1/vault-files") {
        const files = listVaultFiles(
          config.obsidianVaultRoot,
          config.obsidianInboxPath,
        );
        return jsonResponse({
          vault_root_configured: Boolean(
            config.obsidianVaultRoot.trim() || config.obsidianInboxPath.trim(),
          ),
          files,
        });
      }

      if (req.method === "GET" && path === "/api/v1/voice-triggers") {
        return jsonResponse(store.getVoiceTriggerConfig());
      }

      if (req.method === "PUT" && path === "/api/v1/voice-triggers") {
        const body = await readJsonBody<Partial<VoiceTriggerConfig>>(req);
        return jsonResponse(store.setVoiceTriggerConfig(body));
      }

      if (
        req.method === "POST" &&
        (path === "/api/v1/inbox" || path === "/api/v1/file-append")
      ) {
        const body = await readJsonBody<Partial<InboxCaptureInput>>(req);
        if (!body.text?.trim()) {
          return errorResponse("'text' string is required.", 400);
        }
        const res = await engine.captureInbox(
          {
            event_uuid: body.event_uuid || "",
            device_id: body.device_id || "unknown-device",
            device_name: body.device_name ?? null,
            platform: body.platform ?? "web",
            timestamp: body.timestamp,
            text: body.text,
            raw_text: body.raw_text ?? null,
            language: body.language ?? "ko",
            active_app: body.active_app ?? null,
            audio_duration_ms: body.audio_duration_ms ?? 0,
            target_path: body.target_path ?? null,
            line_template: body.line_template ?? null,
          },
          config,
        );
        return jsonResponse(res);
      }

      if (req.method === "POST" && path === "/api/v1/app-action") {
        const body = await readJsonBody<Partial<AppActionInput>>(req);
        if (!body.text?.trim()) {
          return errorResponse("'text' string is required.", 400);
        }
        const res = await engine.executeAppAction(
          {
            event_uuid: body.event_uuid || "",
            device_id: body.device_id || "unknown-device",
            device_name: body.device_name ?? null,
            platform: body.platform ?? "web",
            timestamp: body.timestamp,
            text: body.text,
            raw_text: body.raw_text ?? null,
            language: body.language ?? "ko",
            active_app: body.active_app ?? null,
            audio_duration_ms: body.audio_duration_ms ?? 0,
            rule_id: body.rule_id ?? null,
            url_template: body.url_template ?? null,
          },
          config,
        );
        return jsonResponse(res);
      }

      if (req.method === "POST" && path === "/api/v1/post-process") {
        const body = await readJsonBody<Partial<PostProcessRequest>>(req);
        if (!body.text?.trim()) {
          return errorResponse("'text' string is required.", 400);
        }
        const res = await engine.postProcessText({
          text: body.text,
          rule_id: body.rule_id ?? null,
          prompt: body.prompt ?? null,
          inject_dictionary: body.inject_dictionary,
          inject_digital_self: body.inject_digital_self,
          active_app: body.active_app ?? null,
        });
        return jsonResponse(res);
      }

      if (req.method === "PUT" && path === "/api/v1/profile") {
        const body = await readJsonBody<{ persona_markdown?: string }>(req);
        if (typeof body.persona_markdown !== "string") {
          return errorResponse("'persona_markdown' string is required.");
        }
        store.writePersonaMarkdown(body.persona_markdown);
        return jsonResponse({
          ok: true,
          persona_markdown: store.readPersonaMarkdown(),
        });
      }

      if (req.method === "GET" && path === "/api/v1/dictionary") {
        return jsonResponse({
          entries: store.listCorrectionEntries(),
          updated_at: Math.floor(Date.now() / 1000),
        });
      }

      if (req.method === "POST" && path === "/api/v1/dictionary") {
        const body = await readJsonBody<{
          id?: string;
          wrong?: string;
          correct?: string;
          match_mode?: MatchMode;
          case_sensitive?: boolean;
          enabled?: boolean;
          source?: EntrySource;
          notes?: string | null;
        }>(req);
        if (!body.wrong?.trim() || !body.correct?.trim()) {
          return errorResponse("'wrong' and 'correct' are required.");
        }
        const entry = store.upsertCorrectionEntry({
          id: body.id,
          wrong: body.wrong,
          correct: body.correct,
          match_mode: body.match_mode,
          case_sensitive: body.case_sensitive,
          enabled: body.enabled,
          source: body.source ?? "manual",
          notes: body.notes ?? null,
        });
        return jsonResponse({ entry });
      }

      if (req.method === "POST" && path === "/api/v1/dictionary/import") {
        const body = await readJsonBody<{
          entries?: Array<{
            id?: string;
            wrong: string;
            correct: string;
            match_mode?: MatchMode;
            case_sensitive?: boolean;
            enabled?: boolean;
            source?: EntrySource;
            notes?: string | null;
            hit_count?: number;
          }>;
        }>(req);
        if (!Array.isArray(body.entries)) {
          return errorResponse("'entries' array is required.");
        }
        return jsonResponse(store.importCorrectionEntries(body.entries));
      }

      if (req.method === "PUT" && path.startsWith("/api/v1/dictionary/")) {
        const id = decodeURIComponent(path.slice("/api/v1/dictionary/".length));
        if (!id) return errorResponse("Missing dictionary entry id.", 400);
        const body = await readJsonBody<{
          wrong?: string;
          correct?: string;
          match_mode?: MatchMode;
          case_sensitive?: boolean;
          enabled?: boolean;
          notes?: string | null;
        }>(req);
        const entry = store.updateCorrectionEntry(id, body);
        if (!entry)
          return errorResponse(`Dictionary entry '${id}' not found.`, 404);
        return jsonResponse({ entry });
      }

      if (req.method === "DELETE" && path.startsWith("/api/v1/dictionary/")) {
        const id = decodeURIComponent(path.slice("/api/v1/dictionary/".length));
        if (!id) return errorResponse("Missing dictionary entry id.", 400);
        const deleted = store.deleteCorrectionEntry(id);
        if (!deleted)
          return errorResponse(`Dictionary entry '${id}' not found.`, 404);
        return jsonResponse({ ok: true, id });
      }

      if (req.method === "GET" && path === "/api/v1/spellcheck-settings") {
        return jsonResponse(store.getSpellcheckSettings());
      }

      if (req.method === "PUT" && path === "/api/v1/spellcheck-settings") {
        const body = await readJsonBody<{
          auto_collect_enabled?: boolean;
          auto_collect_every?: number;
        }>(req);
        return jsonResponse(
          store.setSpellcheckSettings({
            auto_collect_enabled: body.auto_collect_enabled,
            auto_collect_every: body.auto_collect_every,
          }),
        );
      }

      if (req.method === "GET" && path === "/api/v1/correction-candidates") {
        const statusParam = (url.searchParams.get("status") || "pending") as
          | CandidateStatus
          | "all";
        const limit = Number(url.searchParams.get("limit") || 100);
        return jsonResponse({
          candidates: store.listCorrectionCandidates(statusParam, limit),
          stats: store.getStats(),
        });
      }

      if (req.method === "POST" && path === "/api/v1/correction-candidates") {
        const body = await readJsonBody<{
          candidates?: Array<{
            wrong: string;
            correct: string;
            suggested_mode?: MatchMode;
            confidence?: CandidateConfidence;
            category?: CandidateCategory;
            reason?: string | null;
            sample_before?: string | null;
            sample_after?: string | null;
            voice_log_id?: number | null;
          }>;
        }>(req);
        if (!Array.isArray(body.candidates)) {
          return errorResponse("'candidates' array is required.");
        }
        let queued = 0;
        let skipped = 0;
        for (const item of body.candidates) {
          const res = store.enqueueCorrectionCandidate(item);
          if (res.queued) queued++;
          else skipped++;
        }
        return jsonResponse({
          queued,
          skipped,
          candidates: store.listCorrectionCandidates("pending", 100),
        });
      }

      if (
        req.method === "POST" &&
        path === "/api/v1/correction-candidates/analyze"
      ) {
        const body = await readJsonBody<{
          log_ids?: number[];
          limit?: number;
          texts?: Array<{
            id?: number;
            raw_text: string;
            processed_text?: string | null;
            edited_text?: string | null;
          }>;
        }>(req);
        const result = await engine.analyzeLogsForCorrections({
          logIds: body.log_ids,
          limit: body.limit,
          texts: body.texts,
        });
        return jsonResponse(result);
      }

      if (
        req.method === "POST" &&
        path === "/api/v1/correction-candidates/bulk-resolve"
      ) {
        const body = await readJsonBody<{
          ids?: number[];
          action?: "approve" | "ignore";
        }>(req);
        if (
          !Array.isArray(body.ids) ||
          (body.action !== "approve" && body.action !== "ignore")
        ) {
          return errorResponse(
            "'ids' array and valid 'action' ('approve' | 'ignore') are required.",
          );
        }
        let resolved = 0;
        for (const id of body.ids) {
          try {
            store.resolveCorrectionCandidate(Number(id), {
              action: body.action,
            });
            resolved++;
          } catch {
            // Skip missing id
          }
        }
        return jsonResponse({
          resolved,
          candidates: store.listCorrectionCandidates("pending", 100),
          entries: store.listCorrectionEntries(),
        });
      }

      if (
        req.method === "POST" &&
        path.startsWith("/api/v1/correction-candidates/") &&
        path.endsWith("/resolve")
      ) {
        const inner = path.slice(
          "/api/v1/correction-candidates/".length,
          path.length - "/resolve".length,
        );
        const id = Number(inner);
        if (!Number.isInteger(id) || id <= 0) {
          return errorResponse("Invalid candidate id.", 400);
        }
        const body = await readJsonBody<{
          action?: "approve" | "ignore";
          wrong?: string;
          correct?: string;
          match_mode?: MatchMode;
          notes?: string | null;
        }>(req);
        if (body.action !== "approve" && body.action !== "ignore") {
          return errorResponse("'action' must be 'approve' or 'ignore'.");
        }
        const res = store.resolveCorrectionCandidate(id, {
          action: body.action,
          wrong: body.wrong,
          correct: body.correct,
          match_mode: body.match_mode,
          notes: body.notes,
        });
        return jsonResponse(res);
      }

      return errorResponse(`Route not found: ${req.method} ${path}`, 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResponse(msg, 500);
    }
  };

  return { config, store, llm, engine, handler };
}

if (import.meta.main) {
  const config = loadConfigFromEnv();
  const { handler } = createApp(config);
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 120,
    fetch: handler,
  });
  console.log(
    `[digital-self-server] listening on http://${server.hostname}:${server.port} (dataDir=${config.dataDir}, llm=${config.llmProvider})`,
  );
}
