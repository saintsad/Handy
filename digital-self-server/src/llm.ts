import type { LlmProviderKind, ServerConfig } from "./types";

export interface LlmChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmTokenUsage {
  promptTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface LlmResult {
  provider: LlmProviderKind;
  model: string;
  text: string;
  usage?: LlmTokenUsage;
}

export interface LlmCompleteOptions {
  modelOverride?: string;
  disableThinking?: boolean;
}

const thinkingRejectedModels = new Set<string>();

export class LlmGateway {
  constructor(private readonly config: ServerConfig) {}

  public isConfigured(): boolean {
    if (this.config.llmProvider === "none") return false;
    if (this.config.llmProvider === "ollama") return true;
    return Boolean(this.config.llmApiKey);
  }

  public getShortTermModel(): string {
    return this.config.shortTermModel || this.config.llmModel;
  }

  public getConsolidationModel(): string {
    return (
      this.config.consolidationModel ||
      this.config.llmModel ||
      this.getShortTermModel()
    );
  }

  public getSttModel(): string {
    return (
      this.config.sttModel || this.getShortTermModel() || "gemini-2.5-flash"
    );
  }

  public async complete(
    messages: LlmChatMessage[],
    temperature = 0.3,
    options?: LlmCompleteOptions,
  ): Promise<LlmResult | null> {
    if (!this.isConfigured()) {
      return null;
    }

    switch (this.config.llmProvider) {
      case "ollama":
        return this.completeOllama(
          messages,
          temperature,
          options?.modelOverride,
        );
      case "openai":
        return this.completeOpenAi(
          messages,
          temperature,
          options?.modelOverride,
        );
      case "gemini":
        return this.completeGemini(messages, temperature, options);
      default:
        return null;
    }
  }

  public async embed(
    text: string,
  ): Promise<{ model: string; vector: number[] } | null> {
    const trimmed = text.trim();
    if (!trimmed || !this.isConfigured()) {
      return null;
    }

    if (this.config.llmProvider === "ollama") {
      const base = (this.config.llmBaseUrl || "http://127.0.0.1:11434").replace(
        /\/$/,
        "",
      );
      const model = this.config.embeddingModel || "nomic-embed-text";
      const res = await fetch(`${base}/api/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt: trimmed }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { embedding?: number[] };
      return Array.isArray(json.embedding)
        ? { model, vector: json.embedding }
        : null;
    }

    if (this.config.llmProvider === "openai") {
      const base = (
        this.config.llmBaseUrl || "https://api.openai.com/v1"
      ).replace(/\/$/, "");
      const model = this.config.embeddingModel || "text-embedding-3-small";
      const res = await fetch(`${base}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.llmApiKey}`,
        },
        body: JSON.stringify({ model, input: trimmed }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const vec = json.data?.[0]?.embedding;
      return Array.isArray(vec) ? { model, vector: vec } : null;
    }

    if (this.config.llmProvider === "gemini") {
      const rawModel = this.config.embeddingModel || "gemini-embedding-2";
      const modelId = rawModel.replace(/^models\//, "");
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        modelId,
      )}:embedContent`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.config.llmApiKey,
        },
        body: JSON.stringify({
          model: `models/${modelId}`,
          content: { parts: [{ text: trimmed }] },
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { embedding?: { values?: number[] } };
      const vec = json.embedding?.values;
      return Array.isArray(vec) ? { model: modelId, vector: vec } : null;
    }

    return null;
  }

  private async completeOllama(
    messages: LlmChatMessage[],
    temperature: number,
    modelOverride?: string,
  ): Promise<LlmResult> {
    const base = (this.config.llmBaseUrl || "http://127.0.0.1:11434").replace(
      /\/$/,
      "",
    );
    const model = modelOverride || this.config.llmModel || "qwen2.5:7b";
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        options: { temperature },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      throw new Error(`Ollama error ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as { message?: { content?: string } };
    return {
      provider: "ollama",
      model,
      text: json.message?.content?.trim() || "",
    };
  }

  private async completeOpenAi(
    messages: LlmChatMessage[],
    temperature: number,
    modelOverride?: string,
  ): Promise<LlmResult> {
    const base = (
      this.config.llmBaseUrl || "https://api.openai.com/v1"
    ).replace(/\/$/, "");
    const model = modelOverride || this.config.llmModel || "gpt-4o-mini";
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.llmApiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      throw new Error(
        `OpenAI-compatible error ${res.status}: ${await res.text()}`,
      );
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return {
      provider: "openai",
      model,
      text: json.choices?.[0]?.message?.content?.trim() || "",
    };
  }

  public async transcribeAudio(
    audioBase64: string,
    mimeType = "audio/wav",
    languageHint = "ko",
  ): Promise<LlmResult | null> {
    if (!this.isConfigured()) {
      return null;
    }
    if (this.config.llmProvider !== "gemini") {
      throw new Error(
        "Server audio transcription currently requires LLM_PROVIDER=gemini.",
      );
    }

    const model = this.getSttModel().replace(/^models\//, "");
    const instruction = [
      `Listen carefully to the attached audio and transcribe ONLY the exact spoken words verbatim (${languageHint || "Korean/English"}).`,
      "NEVER guess, complete, or invent common assistant phrases (such as alarms, weather, or commands) if the audio is cut off, noisy, or unclear.",
      "If there is no clear intelligible speech, return an empty string.",
      "Output ONLY the exact transcript with no quotes or extra commentary.",
    ].join("\n");

    return this.callGeminiGenerateContent(
      model,
      {
        contents: [
          {
            role: "user",
            parts: [
              { text: instruction },
              {
                inlineData: {
                  mimeType,
                  data: audioBase64,
                },
              },
            ],
          },
        ],
      },
      0.0,
      true,
    );
  }

  private async completeGemini(
    messages: LlmChatMessage[],
    temperature: number,
    options?: LlmCompleteOptions,
  ): Promise<LlmResult> {
    const rawModel =
      options?.modelOverride || this.config.llmModel || "gemini-2.5-flash";
    const model = rawModel.replace(/^models\//, "");
    const systemMsg = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const contents = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

    const payload: Record<string, unknown> = { contents };
    if (systemMsg) {
      payload.systemInstruction = { parts: [{ text: systemMsg }] };
    }
    return this.callGeminiGenerateContent(
      model,
      payload,
      temperature,
      Boolean(options?.disableThinking),
    );
  }

  private async callGeminiGenerateContent(
    model: string,
    payload: Record<string, unknown>,
    temperature: number,
    disableThinking: boolean,
  ): Promise<LlmResult> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model,
    )}:generateContent`;

    const buildBody = (withThinkingOff: boolean) => {
      const generationConfig: Record<string, unknown> = { temperature };
      if (withThinkingOff) {
        const lower = model.toLowerCase();
        generationConfig.thinkingConfig =
          lower.includes("gemini-3") || lower.includes("gemini-4")
            ? { thinkingLevel: "minimal" }
            : { thinkingBudget: 0 };
      }
      return { ...payload, generationConfig };
    };

    const tryThinkingOff =
      disableThinking && !thinkingRejectedModels.has(model);
    let res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.config.llmApiKey,
      },
      body: JSON.stringify(buildBody(tryThinkingOff)),
      signal: AbortSignal.timeout(45_000),
    });

    if (res.status === 400 && tryThinkingOff) {
      thinkingRejectedModels.add(model);
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.config.llmApiKey,
        },
        body: JSON.stringify(buildBody(false)),
        signal: AbortSignal.timeout(45_000),
      });
    }

    if (!res.ok) {
      throw new Error(`Gemini error ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    };
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    const usage: LlmTokenUsage | undefined = json.usageMetadata
      ? {
          promptTokens: json.usageMetadata.promptTokenCount,
          outputTokens: json.usageMetadata.candidatesTokenCount,
          thoughtTokens: json.usageMetadata.thoughtsTokenCount,
          totalTokens: json.usageMetadata.totalTokenCount,
        }
      : undefined;
    if (usage) {
      console.log(
        `[gemini:${model}] tokens in=${usage.promptTokens ?? "?"} out=${usage.outputTokens ?? "?"} thoughts=${usage.thoughtTokens ?? 0} total=${usage.totalTokens ?? "?"}`,
      );
    }
    if (!text) {
      console.warn(
        `[gemini:${model}] empty text response:`,
        JSON.stringify(json),
      );
    }
    return {
      provider: "gemini",
      model,
      text,
      usage,
    };
  }
}
