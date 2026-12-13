# digital-self-server

Sovereign Digital Self & Jarvis Companion backend (Bun + TypeScript + SQLite).

## Quick Start (Development)

```bash
cd digital-self-server
cp .env.example .env
bun run dev
```

Open `http://localhost:8790` in Chrome to use the built-in test console.

## Connect a Local LLM (Ollama) or API Key

Edit `.env`:

- **Local Ollama (100% private, zero cloud):**
  ```env
  LLM_PROVIDER=ollama
  LLM_BASE_URL=http://127.0.0.1:11434
  LLM_MODEL=qwen2.5:7b
  EMBEDDING_MODEL=nomic-embed-text
  ```
- **Google Gemini:**
  ```env
  LLM_PROVIDER=gemini
  LLM_API_KEY=your_key
  LLM_MODEL=gemini-2.5-flash
  ```
- **OpenAI-compatible (OpenAI / LM Studio / vLLM):**
  ```env
  LLM_PROVIDER=openai
  LLM_BASE_URL=https://api.openai.com/v1
  LLM_API_KEY=your_key
  LLM_MODEL=gpt-4o-mini
  ```

## 24/7 Home Server (Docker)

```bash
docker compose up -d --build
```

All data (`digital_self.db` and `persona.md`) is persisted in `./data`.

## Run Tests

```bash
bun test
```
