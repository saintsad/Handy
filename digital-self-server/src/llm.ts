import type { LlmProviderKind, ServerConfig } from "./types";

export interface LlmChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmResult {
  provider: LlmProviderKind;
  model: string;
  text: string;
}

export class LlmGateway {
  constructor(private readonly config: ServerConfig) {}

  public isConfigured(): boolean {
    if (this.config.llmProvider === "none") return false;
    if (this.config.llmProvider === "ollama") return true;
    return Boolean(this.config.llmApiKey);
  }

  public async complete(messages: LlmChatMessage[], temperature = 0.3): Promise<LlmResult | null> {
    if (!this.isConfigured()) {
      return null;
    }

    switch (this.config.llmProvider) {
      case "ollama":
        return this.completeOllama(messages, temperature);
      case "openai":
        return this.completeOpenAi(messages, temperature);
      case "gemini":
        return this.completeGemini(messages, temperature);
      default:
        return null;
    }
  }

  public async embed(text: string): Promise<{ model: string; vector: number[] } | null> {
    const trimmed = text.trim();
    if (!trimmed || !this.isConfigured()) {
      return null;
    }

    if (this.config.llmProvider === "ollama") {
      const base = (this.config.llmBaseUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
      const model = this.config.embeddingModel || "nomic-embed-text";
      const res = await fetch(`${base}/api/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt: trimmed }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { embedding?: number[] };
      return Array.isArray(json.embedding) ? { model, vector: json.embedding } : null;
    }

    if (this.config.llmProvider === "openai") {
      const base = (this.config.llmBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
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
      const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
      const vec = json.data?.[0]?.embedding;
      return Array.isArray(vec) ? { model, vector: vec } : null;
    }

    if (this.config.llmProvider === "gemini") {
      const model = this.config.embeddingModel || "text-embedding-004";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${encodeURIComponent(
        this.config.llmApiKey
      )}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: { parts: [{ text: trimmed }] } }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { embedding?: { values?: number[] } };
      const vec = json.embedding?.values;
      return Array.isArray(vec) ? { model, vector: vec } : null;
    }

    return null;
  }

  private async completeOllama(messages: LlmChatMessage[], temperature: number): Promise<LlmResult> {
    const base = (this.config.llmBaseUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
    const model = this.config.llmModel || "qwen2.5:7b";
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        options: { temperature },
      }),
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

  private async completeOpenAi(messages: LlmChatMessage[], temperature: number): Promise<LlmResult> {
    const base = (this.config.llmBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const model = this.config.llmModel || "gpt-4o-mini";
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
    });
    if (!res.ok) {
      throw new Error(`OpenAI-compatible error ${res.status}: ${await res.text()}`);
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

  private async completeGemini(messages: LlmChatMessage[], temperature: number): Promise<LlmResult> {
    const model = this.config.llmModel || "gemini-2.5-flash";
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

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
      this.config.llmApiKey
    )}`;
    const body: Record<string, unknown> = {
      contents,
      generationConfig: { temperature },
    };
    if (systemMsg) {
      body.systemInstruction = { parts: [{ text: systemMsg }] };
    }
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Gemini error ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    return {
      provider: "gemini",
      model,
      text: text.trim(),
    };
  }
}
