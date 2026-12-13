# Sovereign Digital Self & Jarvis Companion Plan

> **Core Philosophy**
> 1. **Data Sovereignty (데이터 주권):** 모든 음성 기록, 기억 파편(`memory_fragments`), 정체성 문서(`persona.md`)는 빅테크나 포털이 아닌 **사용자 본인의 서버(개발 서버 → 24시간 홈서버)** 에만 저장됩니다. LLM 또한 클라우드 API(OpenAI/Gemini 등)와 완전 로컬 모델(Ollama/LM Studio)을 자유롭게 전환할 수 있습니다.
> 2. **Frictionless Daily Capture (일상 수집의 용이성):** 비개발자도 일상에서 틈틈이 말하기만 하면 자동으로 쌓이도록, PC(`handy2`)와 모바일(Android 음성 키보드 + 생각 기록 위젯)이 동일한 중앙 허브로 모입니다.
> 3. **Bidirectional Jarvis Loop (수집 + 호출/케어):** 단순 받아쓰기(Write)에서 끝나지 않고, 축적된 디지털 자아를 기반으로 언제든 질문하고 케어받는 **자비스(Jarvis) 호출 루프(Read & Care)** 까지 하나로 연결합니다.

---

## System Architecture

```text
┌─────────────────────────────┐         ┌─────────────────────────────┐
│  Android App (Kotlin)       │         │  Desktop App (handy2 / Mac) │
│  - Voice Keyboard (IME)     │         │  - Global Hotkey Dictation  │
│  - Thought Capture Widget   │         │  - Local STT (Whisper/etc.) │
│  - Local Room DB Queue      │         │  - Personal Dictionary      │
│  - Jarvis Voice/Chat UI     │         │  - Local DigitalSelfManager │
└──────────────┬──────────────┘         └──────────────┬──────────────┘
               │  HTTPS / Tailscale / LAN              │
               │  1. Batch Sync (Offline Queue)        │
               │  2. Ask / Jarvis Chat / Care Briefing │
               │  3. Pull Snapshot (persona + dict)    │
               └───────────────────┬───────────────────┘
                                   ▼
               ┌───────────────────────────────────────┐
               │  digital-self-server (Bun + SQLite)   │
               │  - 24/7 Home Server / Docker Ready    │
               │  - Single Source of Truth             │
               │  - Voice Log Ingest (UUID Dedup)      │
               │  - Memory Extraction & Embeddings     │
               │  - Persona Synthesis (persona.md)     │
               │  - Jarvis Recall & Care Engine        │
               │  - Built-in Web Console (Browser UI)  │
               └───────────────────┬───────────────────┘
                                   │
                    ┌──────────────┴──────────────┐
                    ▼                             ▼
       ┌─────────────────────────┐   ┌─────────────────────────┐
       │ Local LLM / Embedding   │   │ BYO Cloud LLM API       │
       │ (Ollama / LM Studio)    │   │ (Gemini / OpenAI-compat)│
       └─────────────────────────┘   └─────────────────────────┘
```

---

## Phased Roadmap

### Phase 1: Central Digital Self & Jarvis Server (`digital-self-server/`)
- **Why start here?** 웹 개발 경험이 풍부한 사용자에게 가장 익숙한 TypeScript(Bun) + SQLite 스택으로 중앙 두뇌와 API 계약을 먼저 완성하면, 브라우저에서 바로 테스트하고 이후 안드로이드와 `handy2` PC 앱을 이 API에 꽂기만 하면 됩니다.
- **Core Capabilities:**
  - `POST /api/v1/logs/batch`: 모바일/PC에서 올라온 로컬 히스토리 일괄 적재 (`event_uuid` 기반 멱등성 보장 → 재전송해도 중복 저장 없음)
  - `GET /api/v1/logs`: 수집된 음성 로그 조회 및 검색
  - `POST /api/v1/synthesize`: 미처리 로그들을 묶어 구조화된 메모리 추출(`core` / `standard` / `volatile` 티어) + `persona.md` 통합 업데이트 (LLM 미설정 시에도 로컬 규칙 기반 기본 요약 제공)
  - `POST /api/v1/ask`: 단발성 기억 회상 질의 (`handy2`의 `ask_digital_self`와 동일한 하이브리드 랭킹 컨텍스트)
  - `POST /api/v1/chat`: **자비스(Jarvis) 멀티턴 대화 및 케어 모드** — 대화 내용/결정사항을 선택적으로 `voice_logs` + `memory_fragments`에 재학습(Closed Loop)
  - `GET /api/v1/snapshot`: 오프라인 폴백용 압축 `persona.md` + 핵심 기억 + 교정 사전(`dictionary`) 스냅샷 반환
  - **Built-in Web Console (`/`):** 서버 실행 즉시 브라우저에서 로그 입력, 통합 학습, 자비스 채팅, Android 연결 설정/QR 정보를 테스트할 수 있는 UI 제공
  - **Docker Deployment:** `Dockerfile` 및 `docker-compose.yml` 포함 (24시간 홈서버 이전용)

### Phase 2: Android App (`mobile-android/` — Kotlin + Jetpack Compose)
- **Target UX (비개발자도 쓸 수 있는 수준):**
  1. **Handy Voice Keyboard (`InputMethodService`):** 어느 앱(카카오톡, 메모, 브라우저 등)에서나 지구본 버튼으로 전환해 음성 입력 → 자동 문장 삽입 → 원할 때 이전 키보드(삼성/Gboard)로 원클릭 복귀. 비밀번호 필드(`TYPE_TEXT_VARIATION_PASSWORD` 등)는 자동 제외.
  2. **Thought Capture + Offline Queue (`Room DB`):** 이동 중 네트워크가 끊겨도 폰 로컬 SQLite에 즉시 저장 (`synced = false`), Wi-Fi/Tailscale 연결 시 또는 “지금 동기화 & 학습” 버튼으로 일괄 업로드.
  3. **Jarvis Companion + TTS:** 음성 또는 텍스트로 내 디지털 자아에게 질문/케어 요청 → 서버 응답을 화면 표시 + 안드로이드 TTS로 바로 들려주기. (서버 미연결 시 로컬 스냅샷 캐시 안내/폴백)
- **STT Strategy:**
  - 1차(MVP): 안드로이드/삼성 내장 `SpeechRecognizer`로 가볍고 빠르게 검증
  - 2차(확장): 온디바이스 `sherpa-onnx` (Silero VAD + SenseVoice/Whisper) 옵션 추가

### Phase 3: Desktop Integration (`handy2` Tauri Sync)
- `handy2`의 `DigitalSelfManager` (`src-tauri/src/managers/digital_self.rs`)에 홈서버 Sync 옵션 추가:
  - PC에서 받아쓰기한 `voice_logs` → 중앙 서버 `/api/v1/logs/batch`로 업로드
  - 중앙 서버의 통합 `persona.md` 및 `dictionary.json` 스냅샷 → `handy2` 로컬로 동기화

---

## Shared Voice Log Schema (`v1`)

PC(`handy2`)와 모바일(Android)이 동일한 포맷으로 로그를 주고받기 위한 최소 표준 계약:

```json
{
  "event_uuid": "550e8400-e29b-41d4-a716-446655440000",
  "device_id": "galaxy-s24-ultra",
  "device_name": "Galaxy S24",
  "platform": "android",
  "timestamp": 1765671600,
  "mode": "thought_capture",
  "raw_text": "오늘 산책하면서 생각했는데 홈서버는 도커로 띄우는 게 편할 듯",
  "processed_text": null,
  "edited_text": null,
  "language": "ko",
  "active_app": "com.example.handymobile",
  "audio_duration_ms": 4200
}
```
