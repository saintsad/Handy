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
**Status:** Completed (2026-12-14)
- **Why start here?** 웹 개발 경험이 풍부한 사용자에게 가장 익숙한 TypeScript(Bun) + SQLite 스택으로 중앙 두뇌와 API 계약을 먼저 완성하면, 브라우저에서 바로 테스트하고 이후 안드로이드와 `handy2` PC 앱을 이 API에 꽂기만 하면 됩니다.
- **Core Capabilities:**
  - `POST /api/v1/logs/batch`: 모바일/PC에서 올라온 로컬 히스토리 일괄 적재 (`event_uuid` 기반 멱등성 보장 → 재전송해도 중복 저장 없음)
  - `GET /api/v1/logs`, `DELETE /api/v1/logs/:id`, `GET /api/v1/overview`, `GET /api/v1/memories/search`: 통합 음성 로그·개요·기억 검색 및 삭제
  - `POST /api/v1/synthesize`, `POST /api/v1/synthesize/start`: 8-way 병렬 파편 추출(`SHORT_TERM_MODEL`) + 임베딩 + `persona.md` 통합 업데이트 (이미 추출된 파편 재사용/이어하기 지원)
  - `GET /api/v1/events`, `GET /api/v1/synthesize/progress`: SSE 실시간 진행률 스트리밍 및 카운팅
  - `POST /api/v1/ask`, `POST /api/v1/chat`: 단발성 기억 회상 및 **자비스(Jarvis) 멀티턴 대화/케어 모드** (`save_to_memory` Closed Loop 포함)
  - `GET /api/v1/snapshot`: 오프라인 폴백용 압축 `persona.md` + 핵심 기억 스냅샷 반환
  - **Built-in Web Console (`/`):** 실시간 진행률 게이지, 로그 수집, 연속 학습, 자비스 채팅, `persona.md` 편집 UI 제공
  - **Docker Deployment:** `Dockerfile` 및 `docker-compose.yml` 포함 (24시간 홈서버 이전용)

### Phase 2 (Prioritized ahead of Android): Desktop Integration (`handy2` Tauri Optional Server Sync)
**Status:** Completed (2026-12-14)
- `handy2`가 단독 로컬 모드를 기본으로 유지하면서도, 설정에서 **홈서버 통합 연동**을 켜면 PC(`handy2`)와 모바일이 하나의 통합 디지털 자아로 동작하도록 구현:
  - `src-tauri/src/settings.rs`: `digital_self_server_enabled`, `digital_self_server_url`, `digital_self_server_token`, `digital_self_device_id` 추가
  - `src-tauri/src/managers/digital_self_server.rs` & `digital_self.rs`: `event_uuid` + `server_synced` 로컬 추적, 기존 로컬 로그 일괄 업로드, 백그라운드 자동 업로드, 서버 기반 `overview`/`synthesize`/`ask`/`search_memories` 위임 및 `persona.md` 로컬 캐시
  - `src/components/settings/digital-self/DigitalSelfSettings.tsx`: 연결 테스트, 서버 모드 토글, 로컬 미동기화 로그 업로드 UI 추가

### Phase 3 (Next): Android App (`mobile-android/` — Kotlin + Jetpack Compose)
**Status:** Planned
- **Target UX (비개발자도 쓸 수 있는 수준):**
  1. **Handy Voice Keyboard (`InputMethodService`):** 어느 앱(카카오톡, 메모, 브라우저 등)에서나 지구본 버튼으로 전환해 음성 입력 → 자동 문장 삽입 → 원할 때 이전 키보드(삼성/Gboard)로 원클릭 복귀. 비밀번호 필드(`TYPE_TEXT_VARIATION_PASSWORD` 등)는 자동 제외.
  2. **Thought Capture + Offline Queue (`Room DB`):** 이동 중 네트워크가 끊겨도 폰 로컬 SQLite에 즉시 저장 (`synced = false`), Wi-Fi/Tailscale 연결 시 또는 “지금 동기화 & 학습” 버튼으로 일괄 업로드.
  3. **Jarvis Companion + TTS:** 음성 또는 텍스트로 내 디지털 자아에게 질문/케어 요청 → 서버 응답을 화면 표시 + 안드로이드 TTS로 바로 들려주기. (서버 미연결 시 로컬 스냅샷 캐시 안내/폴백)
- **STT Strategy:**
  - 1차(MVP): 안드로이드/삼성 내장 `SpeechRecognizer`로 가볍고 빠르게 검증
  - 2차(확장): 온디바이스 `sherpa-onnx` (Silero VAD + SenseVoice/Whisper) 옵션 추가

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

---

## Commercialization, Token Economics & Cost Optimization Backlog (예정 업무)

> 유료 서비스(SaaS) 확장 시 원가 역전을 방지하고 건강한 마진을 유지하기 위해 반드시 구현해야 할 요금 정책 및 원가 절감 태스크입니다.

### 1. 실측 기준 토큰 원가 구조 (참고 기준)
- **실측 데이터 기준:** 음성 로그 221건 평균 약 37자, 성숙한 `persona.md` 약 7,700자 기준
- **학습/통합 1배치 (40건 기준, 총 ~2.7만 토큰):**
  - ① 단기 파편 추출 (`gemini-3.5-flash-lite` × 40회): 약 `$0.016` (입력 ~7,200 / 출력 ~5,600 토큰)
  - ② 벡터 임베딩 (`gemini-embedding-2` × 40회): 약 `$0.001` (입력 ~4,800 토큰)
  - ③ `persona.md` 전체 통합 (`gemini-4-hydrogen` × 1회): 약 `$0.038 ~ $0.042` (**전체 통합 비용의 70%+ 차지**)
  - **배치 합계:** 약 **$0.055 ~ $0.060 (약 80원 / 40건, 건당 ~2원)**
  - **주의:** 통합 주기를 5건마다 자주 돌리면 ③번 전체 재작성이 8배 증가해 40건당 약 450원까지 급증하므로 **배치 크기/주기 제어가 필수**
- **자비스 호출 (`Ask / Chat`) 1회:** 약 `$0.015 ~ $0.017` (입력 ~8,000 / 출력 ~500 토큰)
- **유저 유형별 월 API 원가 추정:**
  - 라이트 (월 300건 기록 + 90회 자비스): 약 `$1.9 ~ $2.2`
  - 일반 (월 600건 기록 + 210회 자비스): 약 `$4.2 ~ $4.6`
  - 헤비 (월 1,800건 기록 + 600회 자비스): 약 `$12.5 ~ $13.5`

### 2. 목표 요금제 설계안 (고정 월정액 + 티어별 상한 하이브리드)
- **Free / Self-Host (무료):** 본인 홈서버 + 본인 API 키(또는 로컬 Ollama) 연결 시 무료 — 데이터 주권 철학 유지 및 팬덤/바이럴 기반
- **Standard — 월 $9.9 (약 13,900원):** 월 음성 기록 1,000건 + 자비스 대화 250회 포함 (원가 약 $5 내외, 마진 45~50% 확보)
- **Pro — 월 $19.9 ~ $24.9 (약 27,900 ~ 34,900원):** 월 음성 기록 3,000건 + 자비스 대화 800회 포함; 초과 시 경량 모델(`flash-lite`) 자동 전환 또는 추가 크레딧 팩 구매

### 3. 원가를 절반 이하로 줄이는 핵심 개발 과제 (TODO)
- [ ] **Task A — Gemini Context Caching 적용:** `Ask / Chat` 및 `Synthesize`에서 반복 전송되는 시스템 프롬프트 + `persona.md` + 코어 메모리에 Gemini Context Caching을 적용해 입력 토큰 단가를 최대 90% 절감
- [ ] **Task B — 통합 주기 제어 & 부분 패치(Incremental Merge):** `persona.md` 전체를 5~10건마다 재작성하지 않도록 최소 20~40건 단위 또는 하루 1회 야간 배치로 통합하고, 변경된 섹션만 JSON Patch/섹션 단위로 부분 갱신해 통합 출력 토큰을 70% 이상 절감
- [ ] **Task C — 자비스 모델 라우팅:** 단순 기억 회상(`recall`)과 일상 경량 질의는 `gemini-3.5-flash-lite`로 처리하고, 깊은 조언·케어(`care`) 및 최종 페르소나 통합에만 상위 모델(`gemini-4-hydrogen`) 사용
- [ ] **Task D — 실제 토큰 사용량(`usageMetadata`) DB 로깅:** `digital-self-server`의 `syntheses` 및 `chat_messages` / `usage_logs` 테이블에 Gemini API 응답의 `promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`를 저장하고 웹 콘솔에서 월간 실측 원가 대시보드 제공
- [ ] **Task E — 티어별 월간 사용량 쿼터/미터링:** 사용자별 월간 기록 건수·자비스 호출 수·토큰 사용량 집계 및 상한 초과 시 모델 다운그레이드/충전 안내 처리

---

## Progress Log
- **2026-12-14 (Phase 1):** `digital-self-server/` 구축 (Bun + `bun:sqlite` + Gemini/Ollama/OpenAI 연동, Docker 지원, 내장 웹 콘솔, 8-way 병렬 파편 추출, `SHORT_TERM_MODEL` 분리, SSE 실시간 진행률 스트림 및 전체 대기열 연속 학습 구현).
- **2026-12-14 (Phase 2 - Handy2 연동):** `handy2` 맥앱에 선택적 홈서버 통합 연동 추가 (`settings.rs`, `digital_self_server.rs`, `digital_self.rs`, `actions.rs`, `DigitalSelfSettings.tsx`, 28개 로케일 i18n, 릴리스 빌드 `/Applications/Voice Input History.app` 설치).
- **2026-12-14 (Backlog 기록):** 토큰 원가 실측 기반 3단 요금제 설계안 및 원가 50%+ 절감 과제(Task A~E) 문서화.

