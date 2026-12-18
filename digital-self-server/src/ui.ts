export function renderWebConsoleHtml(
  hasAuthToken: boolean,
  lanUrls: string[] = [],
  hasApk = false,
): string {
  const primaryLanUrl = lanUrls[0] || "";
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sovereign Digital Self · Jarvis Home Server</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --panel: #131a26;
      --panel-2: #192232;
      --border: #253147;
      --text: #e6edf7;
      --muted: #93a4bd;
      --accent: #6ea8fe;
      --accent-2: #4ade80;
      --warn: #fbbf24;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap {
      max-width: 1180px;
      margin: 0 auto;
      padding: 20px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 18px;
    }
    h1 { font-size: 20px; margin: 0; }
    .sub { font-size: 13px; color: var(--muted); }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 10px;
      margin-bottom: 18px;
    }
    .stat {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .stat .label { font-size: 12px; color: var(--muted); }
    .stat .val { font-size: 22px; font-weight: 700; margin-top: 2px; }
    .grid {
      display: grid;
      grid-template-columns: 1.05fr 1fr;
      gap: 16px;
    }
    @media (max-width: 900px) {
      .grid { grid-template-columns: 1fr; }
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card h2 {
      margin: 0;
      font-size: 15px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    textarea, input, select {
      width: 100%;
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font: inherit;
      font-size: 13px;
    }
    textarea { resize: vertical; min-height: 84px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    button {
      background: var(--accent);
      color: #07111f;
      border: 0;
      border-radius: 8px;
      padding: 9px 14px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    button.secondary {
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
    }
    button.green {
      background: var(--accent-2);
      color: #052010;
    }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .chat-box {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      height: 300px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .msg {
      padding: 9px 12px;
      border-radius: 10px;
      font-size: 13px;
      white-space: pre-wrap;
      max-width: 90%;
    }
    .msg.user { align-self: flex-end; background: #233859; }
    .msg.assistant { align-self: flex-start; background: #142620; border: 1px solid #26483b; }
    .log-list {
      max-height: 210px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .log-item {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 10px;
      font-size: 12.5px;
    }
    .meta { font-size: 11px; color: var(--muted); margin-bottom: 3px; }
    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 11px;
      background: #233048;
      color: var(--accent);
    }
    .badge.done { color: var(--accent-2); background: #132d21; }
    .badge.pending { color: var(--warn); background: #332710; }
    .badge.danger { color: #fca5a5; background: #3b181c; }
    .cand-card {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .cand-inputs {
      display: grid;
      grid-template-columns: 1fr auto 1fr 120px auto auto;
      gap: 6px;
      align-items: center;
    }
    @media (max-width: 780px) {
      .cand-inputs { grid-template-columns: 1fr; }
    }
    .scroll-box {
      max-height: 420px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .tab-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 14px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .tab-btn {
      background: var(--panel);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 8px 14px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .tab-btn:hover { color: var(--text); border-color: var(--accent); }
    .tab-btn.active {
      background: var(--accent);
      color: #07111f;
      border-color: var(--accent);
    }
    .tab-panel { display: none; }
    .tab-panel.active { display: block; }
    .status { font-size: 12px; color: var(--muted); min-height: 18px; }
    code { background: var(--panel-2); padding: 2px 6px; border-radius: 5px; font-size: 12px; }
    .progress-panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 16px;
      margin-bottom: 18px;
      display: none;
      flex-direction: column;
      gap: 8px;
    }
    .progress-panel.visible { display: flex; }
    .progress-top {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      font-size: 13px;
    }
    .progress-track {
      width: 100%;
      height: 10px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 999px;
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, var(--accent), var(--accent-2));
      transition: width 0.2s ease;
    }
    .progress-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      font-size: 12px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Sovereign Digital Self · Home Server</h1>
        <div class="sub">내 서버에 저장되는 독립형 디지털 자아 + 자비스 테스트 콘솔</div>
      </div>
      <div class="row">
        ${
          hasAuthToken
            ? `<input id="tokenInput" type="password" placeholder="API Token (Bearer)" style="width: 190px;" />`
            : `<span class="badge done">Dev Auth Off</span>`
        }
        <button class="secondary" onclick="refreshAll()">새로고침</button>
        <button class="secondary" id="synthBatchBtn" onclick="runSynthesize(false)">1배치 학습 (40건)</button>
        <button class="green" id="synthAllBtn" onclick="runSynthesize(true)">전체 대기열 연속 학습</button>
      </div>
    </header>

    <div class="stats">
      <div class="stat"><div class="label">전체 음성 로그</div><div class="val" id="stLogs">-</div></div>
      <div class="stat"><div class="label">학습 대기 (Pending)</div><div class="val" id="stPending">-</div></div>
      <div class="stat"><div class="label">기억 파편</div><div class="val" id="stMem">-</div></div>
      <div class="stat"><div class="label">코어 기억 (Core)</div><div class="val" id="stCore">-</div></div>
      <div class="stat"><div class="label">통합 횟수</div><div class="val" id="stSynth">-</div></div>
      <div class="stat"><div class="label">검수 대기 오탈자</div><div class="val" id="stPendingCandidates">-</div></div>
      <div class="stat"><div class="label">교정 사전 규칙</div><div class="val" id="stDictCount">-</div></div>
    </div>

    <div class="progress-panel" id="progressPanel">
      <div class="progress-top">
        <div>
          <span class="badge" id="progPhaseBadge">대기</span>
          <strong id="progMsg" style="margin-left: 6px;">-</strong>
        </div>
        <div id="progPct" style="font-weight: 700; color: var(--accent-2);">0%</div>
      </div>
      <div class="progress-track">
        <div class="progress-fill" id="progFill"></div>
      </div>
      <div class="progress-meta">
        <span id="progOverall">전체: 0 / 0</span>
        <span id="progBatch">배치: 0 / 0 (현재 0 / 0)</span>
        <span id="progCounts">추출: 0 · 임베딩: 0 · 재사용: 0</span>
      </div>
    </div>

    <nav class="tab-bar" role="tablist">
      <button type="button" class="tab-btn active" data-tab="capture" onclick="switchTab('capture')">🎙️ 수집 · 자비스</button>
      <button type="button" class="tab-btn" data-tab="triggers" onclick="switchTab('triggers')">⚡ 음성 트리거 · 인박스</button>
      <button type="button" class="tab-btn" data-tab="dictionary" onclick="switchTab('dictionary')">📖 교정 사전 · 검수</button>
      <button type="button" class="tab-btn" data-tab="persona" onclick="switchTab('persona')">🧠 페르소나 · 연동</button>
    </nav>

    <div class="tab-panel active" id="panel-capture">
      <div class="grid">
      <div class="card">
        <h2>
          <span>1. 생각 / 음성 입력 수집 (Capture)</span>
          <span class="sub" id="llmBadge">-</span>
        </h2>
        <div class="row">
          <select id="logMode" style="width: 160px;">
            <option value="thought_capture">thought_capture</option>
            <option value="dictation">dictation</option>
            <option value="post_process">post_process</option>
          </select>
          <select id="logPlatform" style="width: 120px;">
            <option value="web">web</option>
            <option value="android">android</option>
            <option value="macos">macos</option>
          </select>
          <input id="logApp" placeholder="앱 이름 (예: KakaoTalk, Obsidian)" style="flex: 1;" />
        </div>
        <textarea id="logText" placeholder="지금 떠오른 생각이나 일상을 입력하거나 마이크로 말해보세요..."></textarea>
        <div class="row">
          <button onclick="submitLog()">로그 저장 (/logs/batch)</button>
          <button class="secondary" id="micBtn" onclick="toggleVoiceInput()">🎙️ 브라우저 음성 입력</button>
          <span class="status" id="captureStatus"></span>
        </div>

        <div class="row" style="justify-content: space-between; margin-top: 6px;">
          <h2 style="margin: 0;">최근 수집 로그</h2>
          <div class="row">
            <button class="secondary" style="padding: 5px 10px; font-size: 12px;" onclick="analyzeSelectedLogs()">선택 로그 AI 오탈자 분석</button>
            <button class="secondary" style="padding: 5px 10px; font-size: 12px;" onclick="analyzeUnanalyzedLogs()">미분석 일괄 분석</button>
          </div>
        </div>
        <div class="log-list" id="logList"></div>
      </div>

      <div class="card">
        <h2>
          <span>2. 자비스 호출 (Ask & Care)</span>
          <select id="jarvisMode" style="width: 150px;">
            <option value="care">care (케어/대화)</option>
            <option value="recall">recall (기억 회상)</option>
            <option value="copilot">copilot (초안/보조)</option>
          </select>
        </h2>
        <div class="chat-box" id="chatBox"></div>
        <div class="row">
          <input id="chatInput" placeholder="자비스에게 내 기억이나 오늘 컨디션에 대해 물어보세요..." style="flex: 1;"
            onkeydown="if(event.key==='Enter'){sendChat();}" />
          <button onclick="sendChat()">전송</button>
        </div>
        <label class="row" style="font-size: 12px; color: var(--muted);">
          <input type="checkbox" id="saveChatMem" style="width: auto;" checked />
          내 질문도 디지털 자아 기록에 함께 저장 (Closed Loop)
        </label>
      </div>
      </div>
    </div>

    <div class="tab-panel" id="panel-dictionary">
      <div class="card">
      <h2>
        <span>3. 오탈자 AI 검수 대기열 & 통합 교정 사전 (Safe Human-in-the-Loop)</span>
        <span class="status" id="dictStatus"></span>
      </h2>
      <div class="row" style="justify-content: space-between;">
        <div class="sub">
          Gemini가 로그에서 추출한 오탈자/고유명사 후보를 여기서 빠르게 승인·수정·무시하세요. 승인된 규칙은 연결된 모든 Handy2 앱으로 동기화됩니다.
        </div>
        <div class="row" style="font-size: 12px;">
          <label class="row" style="gap: 5px; cursor: pointer;">
            <input type="checkbox" id="autoCollectCheck" style="width: auto;" onchange="saveSpellcheckSettings()" />
            <span>자동 후보 수집</span>
          </label>
          <select id="autoCollectEvery" style="width: 96px; padding: 4px 8px; font-size: 12px;" onchange="saveSpellcheckSettings()">
            <option value="5">5건마다</option>
            <option value="10">10건마다</option>
            <option value="20">20건마다</option>
          </select>
          <span class="badge" id="unanalyzedBadge">미분석 -건</span>
        </div>
      </div>
      <div class="grid">
        <div style="display: flex; flex-direction: column; gap: 10px;">
          <div class="row" style="justify-content: space-between;">
            <strong>검수 대기열 (Pending)</strong>
            <div class="row">
              <button class="green" style="padding: 5px 10px; font-size: 12px;" onclick="bulkResolveCandidates('approve')">선택 일괄 승인</button>
              <button class="secondary" style="padding: 5px 10px; font-size: 12px;" onclick="bulkResolveCandidates('ignore')">선택 무시</button>
            </div>
          </div>
          <div class="scroll-box" id="candidateList"></div>
        </div>
        <div style="display: flex; flex-direction: column; gap: 10px;">
          <div class="row" style="justify-content: space-between;">
            <strong>통합 교정 사전 (Active Rules)</strong>
            <input id="dictSearch" placeholder="사전 검색..." oninput="renderDictionary()" style="width: 170px; padding: 5px 9px; font-size: 12px;" />
          </div>
          <div class="row">
            <input id="newDictWrong" placeholder="오인식 (예: 우타)" oninput="inferServerDictMode(this.value)" style="flex: 1; padding: 6px 9px;" />
            <span>→</span>
            <input id="newDictCorrect" placeholder="정답 (예: 오타)" style="flex: 1; padding: 6px 9px;" />
            <select id="newDictMode" style="width: 120px; padding: 6px 8px;">
              <option value="exact">정확 일치</option>
              <option value="jamo_fuzzy">자모 유사도</option>
              <option value="regex">정규식</option>
            </select>
            <button style="padding: 6px 12px;" onclick="addServerDictEntry()">추가</button>
          </div>
          <div class="scroll-box" id="dictList"></div>
        </div>
      </div>
      </div>
    </div>

    <div class="tab-panel" id="panel-persona">
      <div class="card">
        <h2>
          <span>4. Living Persona (persona.md)</span>
          <div class="row">
            <span class="status" id="personaStatus"></span>
            <button class="secondary" onclick="savePersona()">Persona 직접 저장</button>
          </div>
        </h2>
        <textarea id="personaEditor" style="min-height: 300px; font-family: ui-monospace, monospace;"></textarea>
        <div class="row" style="justify-content: space-between;">
          <div class="sub">
            안드로이드 연동 엔드포인트:
            <code>${primaryLanUrl || "http://<맥IP>:8790"}</code>
            · <code>POST /api/v1/logs/batch</code> · <code>POST /api/v1/chat</code>
          </div>
          ${
            hasApk
              ? `<a href="/download/android.apk" download="handy-digital-self.apk" style="text-decoration:none;"><button class="green" type="button">📱 Android APK 바로 다운로드</button></a>`
              : `<span class="sub">Android APK 미빌드</span>`
          }
        </div>
      </div>
    </div>

    <div class="tab-panel" id="panel-triggers">
      <div class="card">
      <h2>
        <span>5. 통합 음성 트리거 &amp; 옵시디언 인박스 (PC + Android 공통)</span>
        <span class="badge" id="inboxBadge">인박스 미설정</span>
      </h2>
      <div class="sub">
        여기서 설정한 호출어와 음성 트리거 규칙은 연결된 Mac(<code>handy2</code>)과 Android 음성 키보드가 자동으로 내려받아 동일하게 사용합니다.
      </div>
      <div class="row">
        <label class="row" style="font-size: 12.5px; cursor: pointer;">
          <input type="checkbox" id="vtEnabled" style="width: auto;" />
          <span>음성 트리거 활성화</span>
        </label>
        <input id="vtWakeWords" placeholder="호출어 (예: 자비스, Jarvis)" style="flex: 1;" />
        <button type="button" onclick="saveVoiceTriggerConfig()">전체 설정 저장</button>
        <span class="status" id="vtStatus"></span>
      </div>
      <div id="vtEditBanner" class="sub" style="display: none; color: #93c5fd; font-weight: 600;"></div>
      <div class="row">
        <input id="vtRuleName" placeholder="규칙 이름 (예: 회의록 저장)" style="width: 150px;" />
        <input id="vtRuleTriggers" placeholder="트리거 키워드 (쉼표 구분: 회의록, 회의 메모)" style="flex: 1;" />
        <select id="vtRuleTarget" style="width: 170px;" onchange="updateVtRuleTargetFields()">
          <option value="paste">글자 출력 (커서 입력)</option>
          <option value="append_file">파일 출력 (지정 파일)</option>
          <option value="app_scheme">앱 출력 (스킴 / 웹훅)</option>
        </select>
        <label class="row" style="font-size: 12px; cursor: pointer;">
          <input type="checkbox" id="vtRuleUseLlm" style="width: auto;" checked onchange="updateVtRuleTargetFields()" />
          <span>LLM 사용</span>
        </label>
        <button type="button" id="vtSubmitRuleBtn" class="secondary" onclick="submitVoiceTriggerRule()">규칙 추가</button>
        <button type="button" id="vtCancelEditBtn" class="secondary" style="display: none;" onclick="cancelEditVoiceTriggerRule()">취소</button>
      </div>
      <div class="row" id="vtRuleFileRow" style="display: none;">
        <select id="vtVaultFileSelect" style="width: 240px;" onchange="applyVaultFileSelection()">
          <option value="">기존 Vault 파일 선택...</option>
        </select>
        <input id="vtRuleFilePath" list="vtVaultFileOptions" placeholder="상대 경로 (예: 01_Inbox.md, Daily/{{YYYY-MM-DD}}.md)" style="flex: 1;" />
        <datalist id="vtVaultFileOptions"></datalist>
        <button type="button" class="secondary" onclick="refreshVaultFiles()" style="padding: 8px 10px; font-size: 12px;">목록 갱신</button>
      </div>
      <div class="row" id="vtRuleLineRow" style="display: none;">
        <input id="vtRuleLineTemplate" placeholder="줄 서식 (기본: - {{YYYY-MM-DD HH:mm}} {{text}})" style="flex: 1;" />
      </div>
      <div class="row" id="vtRuleAppRow" style="display: none;">
        <input id="vtRuleAppUrl" placeholder="URL 스킴 또는 웹훅 (예: things:///add?title={{text}}, https://...)" style="flex: 1;" />
      </div>
      <textarea id="vtRulePrompt" placeholder="LLM 프롬프트 (LLM 사용 시, \${output} 변수 사용 가능)" style="min-height: 84px;"></textarea>
      <div class="scroll-box" id="vtRuleList"></div>
      </div>
    </div>
  </div>

  <script>
    const sessionId = "web-console-" + Math.random().toString(36).slice(2, 10);
    let recognition = null;

    function authHeaders() {
      const tokenEl = document.getElementById("tokenInput");
      const token = tokenEl ? tokenEl.value.trim() : "";
      const headers = { "Content-Type": "application/json" };
      if (token) headers["Authorization"] = "Bearer " + token;
      return headers;
    }

    async function api(path, options = {}) {
      const res = await fetch(path, {
        ...options,
        headers: { ...authHeaders(), ...(options.headers || {}) },
      });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(res.status + ": " + msg);
      }
      return res.json();
    }

    let cachedDictEntries = [];
    let cachedCandidates = [];
    let cachedVaultFiles = [];
    let cachedVoiceTriggerConfig = { enabled: true, wake_words: ["자비스", "Jarvis"], rules: [] };
    let editingVoiceRuleIndex = -1;

    async function refreshVaultFiles() {
      try {
        const res = await api("/api/v1/vault-files");
        cachedVaultFiles = Array.isArray(res.files) ? res.files : [];
        renderVaultFileOptions();
      } catch {
        // Ignore if vault files endpoint is unavailable
      }
    }

    function renderVaultFileOptions() {
      const sel = document.getElementById("vtVaultFileSelect");
      const dl = document.getElementById("vtVaultFileOptions");
      const curPath = (document.getElementById("vtRuleFilePath")?.value || "").trim();
      if (sel) {
        sel.innerHTML = '<option value="">기존 Vault 파일 선택 (' + cachedVaultFiles.length + '개)...</option>';
        cachedVaultFiles.forEach((f) => {
          const opt = document.createElement("option");
          opt.value = f;
          opt.textContent = f;
          sel.appendChild(opt);
        });
        if (curPath && cachedVaultFiles.includes(curPath)) {
          sel.value = curPath;
        }
      }
      if (dl) {
        dl.innerHTML = "";
        cachedVaultFiles.forEach((f) => {
          const opt = document.createElement("option");
          opt.value = f;
          dl.appendChild(opt);
        });
      }
    }

    function applyVaultFileSelection() {
      const sel = document.getElementById("vtVaultFileSelect");
      const inp = document.getElementById("vtRuleFilePath");
      if (sel && inp && sel.value) {
        inp.value = sel.value;
      }
    }

    async function refreshAll() {
      try {
        const [health, snapshot, logs, candRes, dictRes, spellCfg, vtCfg, vaultRes] = await Promise.all([
          api("/health"),
          api("/api/v1/snapshot"),
          api("/api/v1/logs?limit=25"),
          api("/api/v1/correction-candidates?status=pending&limit=100"),
          api("/api/v1/dictionary"),
          api("/api/v1/spellcheck-settings"),
          api("/api/v1/voice-triggers"),
          api("/api/v1/vault-files").catch(() => ({ files: [] })),
        ]);
        document.getElementById("llmBadge").textContent =
          "LLM: " + health.llm_provider + (health.llm_configured ? " (ready)" : " (offline fallback)");
        const inboxBadge = document.getElementById("inboxBadge");
        if (inboxBadge) {
          if (health.inbox_configured) {
            inboxBadge.className = "badge done";
            inboxBadge.textContent = "연결됨: " + (health.inbox_file_name || "Inbox");
          } else {
            inboxBadge.className = "badge pending";
            inboxBadge.textContent = "OBSIDIAN_INBOX_PATH 미설정";
          }
        }
        applyStats(snapshot.stats);
        document.getElementById("personaEditor").value = snapshot.persona_markdown;
        document.getElementById("autoCollectCheck").checked = Boolean(spellCfg.auto_collect_enabled);
        document.getElementById("autoCollectEvery").value = String(spellCfg.auto_collect_every || 10);
        document.getElementById("unanalyzedBadge").textContent = "미분석 " + spellCfg.unanalyzed_logs + "건";

        const listEl = document.getElementById("logList");
        listEl.innerHTML = "";
        for (const item of logs.entries) {
          const div = document.createElement("div");
          div.className = "log-item";
          const badgeClass = item.synthesized ? "badge done" : "badge pending";
          const badgeText = item.synthesized ? "학습됨" : "대기중";
          div.innerHTML =
            '<div class="meta" style="display:flex;align-items:center;justify-content:space-between;gap:6px;">' +
            '<span style="display:flex;align-items:center;gap:6px;min-width:0;">' +
            '<input type="checkbox" class="log-check" value="' + item.id + '" style="width:auto;" />' +
            "<span>" +
            item.local_date + " " + item.local_time +
            " · " + item.platform + "/" + item.mode +
            (item.active_app ? " · " + escapeHtml(item.active_app) : "") +
            ' <span class="' + badgeClass + '">' + badgeText + "</span></span></span>" +
            '<button type="button" class="secondary log-del-btn" style="padding:2px 7px;font-size:11px;">삭제</button>' +
            "</div>" +
            "<div>" + escapeHtml(item.edited_text || item.processed_text || item.raw_text) + "</div>";
          div.querySelector(".log-del-btn").onclick = () => deleteServerLog(item.id);
          listEl.appendChild(div);
        }

        cachedCandidates = candRes.candidates || [];
        cachedDictEntries = dictRes.entries || [];
        cachedVoiceTriggerConfig = vtCfg || cachedVoiceTriggerConfig;
        cachedVaultFiles = Array.isArray(vaultRes?.files) ? vaultRes.files : [];
        renderCandidates();
        renderDictionary();
        renderVaultFileOptions();
        renderVoiceTriggers();
      } catch (err) {
        document.getElementById("captureStatus").textContent = "오류: " + err.message;
      }
    }

    function renderVoiceTriggers() {
      document.getElementById("vtEnabled").checked = Boolean(cachedVoiceTriggerConfig.enabled);
      document.getElementById("vtWakeWords").value = (cachedVoiceTriggerConfig.wake_words || []).join(", ");
      const box = document.getElementById("vtRuleList");
      box.innerHTML = "";
      const rules = cachedVoiceTriggerConfig.rules || [];
      if (!rules.length) {
        box.innerHTML = '<div class="sub">등록된 트리거 규칙이 없습니다.</div>';
        return;
      }
      rules.forEach((r, idx) => {
        const div = document.createElement("div");
        div.className = "log-item";
        div.style.display = "flex";
        div.style.justifyContent = "space-between";
        div.style.alignItems = "center";
        div.style.gap = "8px";
        const targetLabel =
          r.output_target === "append_file"
            ? "파일 출력"
            : r.output_target === "app_scheme"
              ? "앱 출력"
              : "글자 출력";
        const targetDetail =
          r.output_target === "append_file"
            ? " · 파일: " + escapeHtml(r.output_file_path || "01_Inbox.md (기본 인박스)")
            : r.output_target === "app_scheme"
              ? " · URL: " + escapeHtml(r.app_url_template || "-")
              : "";
        const promptPreview = r.use_llm && r.prompt
          ? '<div class="sub" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">프롬프트: ' +
            escapeHtml(r.prompt.replace(/\s+/g, " ").slice(0, 120)) +
            "</div>"
          : "";
        const llmLabel = r.use_llm ? "LLM 사용" : "원문 통과";
        div.innerHTML =
          '<div style="min-width:0;flex:1;">' +
          "<div><strong>" + escapeHtml(r.name) + "</strong> " +
          '<span class="badge done">' + targetLabel + "</span> " +
          '<span class="badge">' + llmLabel + "</span></div>" +
          '<div class="sub" style="font-size:11.5px;">트리거: ' +
          escapeHtml((r.voice_triggers || []).join(", ") || "-") +
          targetDetail +
          "</div>" +
          promptPreview +
          "</div>" +
          '<div style="display:flex;gap:4px;flex-shrink:0;">' +
          '<button type="button" class="secondary vt-up-btn" style="padding:4px 7px;font-size:11.5px;" title="위로">↑</button>' +
          '<button type="button" class="secondary vt-edit-btn" style="padding:4px 8px;font-size:11.5px;">수정</button>' +
          '<button type="button" class="secondary vt-del-btn" style="padding:4px 8px;font-size:11.5px;">삭제</button>' +
          "</div>";
        const upBtn = div.querySelector(".vt-up-btn");
        upBtn.disabled = idx === 0;
        upBtn.onclick = async () => {
          if (idx === 0) return;
          const next = [...rules];
          const tmp = next[idx - 1];
          next[idx - 1] = next[idx];
          next[idx] = tmp;
          cachedVoiceTriggerConfig.rules = next;
          if (editingVoiceRuleIndex === idx) editingVoiceRuleIndex = idx - 1;
          else if (editingVoiceRuleIndex === idx - 1) editingVoiceRuleIndex = idx;
          await saveVoiceTriggerConfig();
        };
        div.querySelector(".vt-edit-btn").onclick = () => startEditVoiceTriggerRule(idx);
        div.querySelector(".vt-del-btn").onclick = async () => {
          if (editingVoiceRuleIndex === idx) cancelEditVoiceTriggerRule();
          else if (editingVoiceRuleIndex > idx) editingVoiceRuleIndex -= 1;
          cachedVoiceTriggerConfig.rules = rules.filter((_, i) => i !== idx);
          await saveVoiceTriggerConfig();
        };
        box.appendChild(div);
      });
    }

    function startEditVoiceTriggerRule(idx) {
      const rules = cachedVoiceTriggerConfig.rules || [];
      const r = rules[idx];
      if (!r) return;
      editingVoiceRuleIndex = idx;
      document.getElementById("vtRuleName").value = r.name || "";
      document.getElementById("vtRuleTriggers").value = (r.voice_triggers || []).join(", ");
      document.getElementById("vtRuleTarget").value = r.output_target || "paste";
      document.getElementById("vtRuleUseLlm").checked = r.use_llm !== false;
      document.getElementById("vtRuleFilePath").value = r.output_file_path || "";
      document.getElementById("vtRuleLineTemplate").value = r.append_line_template || "- {{YYYY-MM-DD HH:mm}} {{text}}";
      document.getElementById("vtRuleAppUrl").value = r.app_url_template || "";
      document.getElementById("vtRulePrompt").value = r.prompt || "";
      document.getElementById("vtSubmitRuleBtn").textContent = "규칙 수정 저장";
      document.getElementById("vtCancelEditBtn").style.display = "inline-block";
      const banner = document.getElementById("vtEditBanner");
      banner.textContent = "편집 중: " + (r.name || r.id) + " (수정 후 '규칙 수정 저장'을 누르세요)";
      banner.style.display = "block";
      updateVtRuleTargetFields();
      document.getElementById("vtRuleName").focus();
    }

    function cancelEditVoiceTriggerRule() {
      editingVoiceRuleIndex = -1;
      document.getElementById("vtRuleName").value = "";
      document.getElementById("vtRuleTriggers").value = "";
      document.getElementById("vtRuleTarget").value = "paste";
      document.getElementById("vtRuleUseLlm").checked = true;
      document.getElementById("vtRuleFilePath").value = "";
      document.getElementById("vtRuleLineTemplate").value = "";
      document.getElementById("vtRuleAppUrl").value = "";
      document.getElementById("vtRulePrompt").value = "";
      document.getElementById("vtSubmitRuleBtn").textContent = "규칙 추가";
      document.getElementById("vtCancelEditBtn").style.display = "none";
      document.getElementById("vtEditBanner").style.display = "none";
      updateVtRuleTargetFields();
    }

    async function saveVoiceTriggerConfig() {
      const enabled = document.getElementById("vtEnabled").checked;
      const wakeWords = document.getElementById("vtWakeWords").value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        cachedVoiceTriggerConfig = await api("/api/v1/voice-triggers", {
          method: "PUT",
          body: JSON.stringify({
            enabled,
            wake_words: wakeWords,
            rules: cachedVoiceTriggerConfig.rules || [],
          }),
        });
        renderVoiceTriggers();
        document.getElementById("vtStatus").textContent = "저장 완료";
      } catch (err) {
        document.getElementById("vtStatus").textContent = "저장 실패: " + err.message;
      }
    }

    function updateVtRuleTargetFields() {
      const target = document.getElementById("vtRuleTarget").value;
      const useLlm = document.getElementById("vtRuleUseLlm").checked;
      document.getElementById("vtRuleFileRow").style.display = target === "append_file" ? "flex" : "none";
      document.getElementById("vtRuleLineRow").style.display = target === "append_file" ? "flex" : "none";
      document.getElementById("vtRuleAppRow").style.display = target === "app_scheme" ? "flex" : "none";
      document.getElementById("vtRulePrompt").style.opacity = useLlm ? "1" : "0.55";
      renderVaultFileOptions();
    }

    async function submitVoiceTriggerRule() {
      const name = document.getElementById("vtRuleName").value.trim();
      const triggers = document.getElementById("vtRuleTriggers").value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const output_target = document.getElementById("vtRuleTarget").value;
      const use_llm = document.getElementById("vtRuleUseLlm").checked;
      const prompt = document.getElementById("vtRulePrompt").value.trim();
      const output_file_path = document.getElementById("vtRuleFilePath").value.trim();
      const append_line_template = document.getElementById("vtRuleLineTemplate").value.trim() || "- {{YYYY-MM-DD HH:mm}} {{text}}";
      const app_url_template = document.getElementById("vtRuleAppUrl").value.trim();
      if (!name || !triggers.length) {
        document.getElementById("vtStatus").textContent = "규칙 이름과 트리거를 입력하세요.";
        return;
      }
      if (use_llm && !prompt) {
        document.getElementById("vtStatus").textContent = "LLM 사용 시 프롬프트를 입력하세요.";
        return;
      }
      if (output_target === "app_scheme" && !app_url_template) {
        document.getElementById("vtStatus").textContent = "앱 출력 URL 스킴 또는 웹훅 주소를 입력하세요.";
        return;
      }
      const rules = [...(cachedVoiceTriggerConfig.rules || [])];
      if (editingVoiceRuleIndex >= 0 && editingVoiceRuleIndex < rules.length) {
        rules[editingVoiceRuleIndex] = {
          ...rules[editingVoiceRuleIndex],
          name,
          voice_triggers: triggers,
          use_llm,
          prompt,
          output_target,
          output_file_path,
          append_line_template,
          app_url_template,
        };
      } else {
        rules.push({
          id: "rule_" + Date.now(),
          name,
          voice_triggers: triggers,
          use_llm,
          prompt,
          output_target,
          output_file_path,
          append_line_template,
          app_url_template,
        });
      }
      cachedVoiceTriggerConfig.rules = rules;
      cancelEditVoiceTriggerRule();
      await saveVoiceTriggerConfig();
    }

    async function deleteServerLog(id) {
      try {
        await api("/api/v1/logs/" + id, { method: "DELETE" });
        await refreshAll();
      } catch (err) {
        document.getElementById("captureStatus").textContent = "삭제 실패: " + err.message;
      }
    }

    async function saveSpellcheckSettings() {
      const enabled = document.getElementById("autoCollectCheck").checked;
      const every = Number(document.getElementById("autoCollectEvery").value);
      try {
        const res = await api("/api/v1/spellcheck-settings", {
          method: "PUT",
          body: JSON.stringify({ auto_collect_enabled: enabled, auto_collect_every: every }),
        });
        document.getElementById("unanalyzedBadge").textContent = "미분석 " + res.unanalyzed_logs + "건";
        document.getElementById("dictStatus").textContent = enabled
          ? "신규 로그 " + res.auto_collect_every + "건마다 자동 후보 수집 켜짐"
          : "자동 후보 수집 꺼짐 (수동 분석만 사용)";
      } catch (err) {
        document.getElementById("dictStatus").textContent = "설정 저장 실패: " + err.message;
      }
    }

    function confidenceBadge(conf) {
      if (conf === "high") return '<span class="badge done">확신 높음</span>';
      if (conf === "low") return '<span class="badge danger">확인 필요</span>';
      return '<span class="badge pending">긴가민가</span>';
    }

    function categoryBadge(cat) {
      if (cat === "proper_noun") return '<span class="badge">고유명사</span>';
      if (cat === "spacing_grammar") return '<span class="badge">문법/띄어쓰기</span>';
      return '<span class="badge">오탈자</span>';
    }

    function renderCandidates() {
      const box = document.getElementById("candidateList");
      box.innerHTML = "";
      if (!cachedCandidates.length) {
        box.innerHTML = '<div class="sub">검수 대기 중인 오탈자 후보가 없습니다. 로그를 선택해 AI 분석을 실행해보세요.</div>';
        return;
      }
      for (const c of cachedCandidates) {
        const card = document.createElement("div");
        card.className = "cand-card";
        card.innerHTML =
          '<div class="row" style="justify-content:space-between;">' +
          '<label class="row" style="font-size:12px;">' +
          '<input type="checkbox" class="cand-check" value="' + c.id + '" style="width:auto;" />' +
          confidenceBadge(c.confidence) +
          categoryBadge(c.category) +
          '<span class="badge">' + c.occurrence_count + "회</span>" +
          "</label>" +
          '<span class="sub">' + (c.reason ? escapeHtml(c.reason) : "") + "</span>" +
          "</div>" +
          '<div class="cand-inputs">' +
          '<input id="cw-' + c.id + '" value="' + escapeHtml(c.wrong) + '" />' +
          "<span>→</span>" +
          '<input id="cc-' + c.id + '" value="' + escapeHtml(c.correct) + '" />' +
          '<select id="cm-' + c.id + '">' +
          '<option value="jamo_fuzzy"' + (c.suggested_mode === "jamo_fuzzy" ? " selected" : "") + ">자모 유사도</option>" +
          '<option value="exact"' + (c.suggested_mode === "exact" ? " selected" : "") + ">정확 일치</option>" +
          '<option value="regex"' + (c.suggested_mode === "regex" ? " selected" : "") + ">정규식</option>" +
          "</select>" +
          '<button type="button" class="green cand-approve-btn" style="padding:7px 10px;">승인</button>' +
          '<button type="button" class="secondary cand-ignore-btn" style="padding:7px 10px;">무시</button>' +
          "</div>" +
          (c.sample_before
            ? '<div class="sub" style="font-size:11.5px;">예문: ' + escapeHtml(c.sample_before) +
              (c.sample_after && c.sample_after !== c.sample_before ? " → " + escapeHtml(c.sample_after) : "") +
              "</div>"
            : "");
        card.querySelector(".cand-approve-btn").onclick = () => resolveCandidate(c.id, "approve");
        card.querySelector(".cand-ignore-btn").onclick = () => resolveCandidate(c.id, "ignore");
        box.appendChild(card);
      }
    }

    function renderDictionary() {
      const box = document.getElementById("dictList");
      const q = (document.getElementById("dictSearch")?.value || "").trim().toLowerCase();
      const rows = q
        ? cachedDictEntries.filter((e) =>
            e.wrong.toLowerCase().includes(q) ||
            e.correct.toLowerCase().includes(q) ||
            (e.notes || "").toLowerCase().includes(q)
          )
        : cachedDictEntries;
      box.innerHTML = "";
      if (!rows.length) {
        box.innerHTML = '<div class="sub">등록된 교정 규칙이 없습니다.</div>';
        return;
      }
      for (const e of rows) {
        const div = document.createElement("div");
        div.className = "log-item";
        div.style.display = "flex";
        div.style.justifyContent = "space-between";
        div.style.alignItems = "center";
        div.style.gap = "8px";
        div.style.opacity = e.enabled ? "1" : "0.55";
        div.innerHTML =
          '<div style="min-width:0;flex:1;">' +
          "<div><strong>" + escapeHtml(e.wrong) + "</strong> → <strong>" + escapeHtml(e.correct) + "</strong> " +
          '<span class="badge">' + escapeHtml(e.match_mode) + "</span> " +
          '<span class="badge">' + escapeHtml(e.source) + "</span>" +
          (e.hit_count > 0 ? ' <span class="badge done">' + e.hit_count + "회 적용</span>" : "") +
          "</div>" +
          (e.notes ? '<div class="sub" style="font-size:11.5px;">' + escapeHtml(e.notes) + "</div>" : "") +
          "</div>" +
          '<div class="row">' +
          '<button type="button" class="secondary dict-toggle-btn" style="padding:4px 8px;font-size:11.5px;">' + (e.enabled ? "끄기" : "켜기") + "</button>" +
          '<button type="button" class="secondary dict-del-btn" style="padding:4px 8px;font-size:11.5px;">삭제</button>' +
          "</div>";
        div.querySelector(".dict-toggle-btn").onclick = () => toggleServerDict(e.id, !e.enabled);
        div.querySelector(".dict-del-btn").onclick = () => deleteServerDict(e.id);
        box.appendChild(div);
      }
    }

    async function analyzeSelectedLogs() {
      const ids = Array.from(document.querySelectorAll(".log-check:checked")).map((el) => Number(el.value));
      if (!ids.length) {
        document.getElementById("dictStatus").textContent = "먼저 로그를 체크해 주세요.";
        return;
      }
      await runSpellcheckAnalyze({ log_ids: ids });
    }

    async function analyzeUnanalyzedLogs() {
      await runSpellcheckAnalyze({ limit: 15 });
    }

    async function runSpellcheckAnalyze(payload) {
      const status = document.getElementById("dictStatus");
      status.textContent = "Gemini로 오탈자 분석 중...";
      try {
        const res = await api("/api/v1/correction-candidates/analyze", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        status.textContent = "분석 완료 (" + res.analyzed_logs + "건, 신규 후보 " + res.queued_candidates + "개 · " + res.model + ")";
        await refreshAll();
      } catch (err) {
        status.textContent = "분석 실패: " + err.message;
      }
    }

    async function resolveCandidate(id, action) {
      const status = document.getElementById("dictStatus");
      try {
        const payload = { action };
        if (action === "approve") {
          payload.wrong = document.getElementById("cw-" + id).value;
          payload.correct = document.getElementById("cc-" + id).value;
          payload.match_mode = document.getElementById("cm-" + id).value;
        }
        await api("/api/v1/correction-candidates/" + id + "/resolve", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        status.textContent = action === "approve" ? "교정 사전에 반영했습니다." : "후보를 무시 처리했습니다.";
        await refreshAll();
      } catch (err) {
        status.textContent = "처리 실패: " + err.message;
      }
    }

    async function bulkResolveCandidates(action) {
      const ids = Array.from(document.querySelectorAll(".cand-check:checked")).map((el) => Number(el.value));
      if (!ids.length) return;
      const status = document.getElementById("dictStatus");
      try {
        const res = await api("/api/v1/correction-candidates/bulk-resolve", {
          method: "POST",
          body: JSON.stringify({ ids, action }),
        });
        status.textContent = res.resolved + "건 일괄 " + (action === "approve" ? "승인" : "무시") + " 완료";
        await refreshAll();
      } catch (err) {
        status.textContent = "일괄 처리 실패: " + err.message;
      }
    }

    function inferServerDictMode(wrong) {
      const trimmed = (wrong || "").trim();
      const hasHangul = /[\\uac00-\\ud7a3]/.test(trimmed);
      document.getElementById("newDictMode").value =
        hasHangul && [...trimmed].length >= 3 ? "jamo_fuzzy" : "exact";
    }

    async function addServerDictEntry() {
      const wrong = document.getElementById("newDictWrong").value.trim();
      const correct = document.getElementById("newDictCorrect").value.trim();
      const match_mode = document.getElementById("newDictMode").value;
      if (!wrong || !correct) return;
      if (wrong === correct) {
        document.getElementById("dictStatus").textContent = "오인식과 정답이 같을 수 없습니다.";
        return;
      }
      try {
        await api("/api/v1/dictionary", {
          method: "POST",
          body: JSON.stringify({ wrong, correct, match_mode, source: "manual" }),
        });
        document.getElementById("newDictWrong").value = "";
        document.getElementById("newDictCorrect").value = "";
        document.getElementById("newDictMode").value = "exact";
        document.getElementById("dictStatus").textContent = "사전 규칙 추가됨";
        await refreshAll();
      } catch (err) {
        document.getElementById("dictStatus").textContent = "추가 실패: " + err.message;
      }
    }

    async function toggleServerDict(id, enabled) {
      await api("/api/v1/dictionary/" + encodeURIComponent(id), {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      });
      await refreshAll();
    }

    async function deleteServerDict(id) {
      await api("/api/v1/dictionary/" + encodeURIComponent(id), { method: "DELETE" });
      await refreshAll();
    }

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
      }[c]));
    }

    async function submitLog() {
      const textEl = document.getElementById("logText");
      const text = textEl.value.trim();
      if (!text) return;
      const status = document.getElementById("captureStatus");
      status.textContent = "저장 중...";
      try {
        const res = await api("/api/v1/logs/batch", {
          method: "POST",
          body: JSON.stringify({
            logs: [{
              event_uuid: crypto.randomUUID(),
              device_id: "web-console",
              platform: document.getElementById("logPlatform").value,
              mode: document.getElementById("logMode").value,
              raw_text: text,
              active_app: document.getElementById("logApp").value.trim() || "WebConsole",
            }],
          }),
        });
        textEl.value = "";
        status.textContent = "저장 완료 (신규 " + res.inserted + "건)";
        await refreshAll();
      } catch (err) {
        status.textContent = "저장 실패: " + err.message;
      }
    }

    let wasRunning = false;
    let eventSource = null;

    function applyStats(stats) {
      if (!stats) return;
      document.getElementById("stLogs").textContent = stats.total_logs;
      document.getElementById("stPending").textContent = stats.pending_logs;
      document.getElementById("stMem").textContent = stats.total_memories;
      document.getElementById("stCore").textContent = stats.core_memories;
      document.getElementById("stSynth").textContent = stats.synthesis_count;
      if (typeof stats.pending_candidates === "number") {
        document.getElementById("stPendingCandidates").textContent = stats.pending_candidates;
      }
      if (typeof stats.dictionary_count === "number") {
        document.getElementById("stDictCount").textContent = stats.dictionary_count;
      }
    }

    function applyProgress(p) {
      if (!p) return;
      const panel = document.getElementById("progressPanel");
      const batchBtn = document.getElementById("synthBatchBtn");
      const allBtn = document.getElementById("synthAllBtn");
      batchBtn.disabled = Boolean(p.running);
      allBtn.disabled = Boolean(p.running);

      if (p.running || p.phase === "done" || p.phase === "error") {
        panel.classList.add("visible");
      }

      const pct = p.overall_target > 0
        ? Math.min(100, Math.round((p.overall_completed / p.overall_target) * 100))
        : (p.phase === "done" ? 100 : 0);

      document.getElementById("progFill").style.width = pct + "%";
      document.getElementById("progPct").textContent = pct + "%";
      document.getElementById("progMsg").textContent = p.last_message || "-";
      document.getElementById("progOverall").textContent =
        "전체 진행: " + p.overall_completed + " / " + p.overall_target + " (남은 대기: " + p.remaining_pending + ")";
      document.getElementById("progBatch").textContent =
        "배치: " + p.batch_index + " / " + p.total_batches + " (현재 " + p.batch_completed + " / " + p.batch_total + ")";
      document.getElementById("progCounts").textContent =
        "신규 추출: " + p.extracted_count + " · 임베딩: " + p.embedded_count + " · 재사용: " + p.reused_count;

      const badge = document.getElementById("progPhaseBadge");
      badge.className = "badge " + (p.running ? "pending" : p.phase === "done" ? "done" : "");
      badge.textContent = p.phase === "extracting"
        ? "파편 추출 중"
        : p.phase === "merging_persona"
          ? "Persona 통합 중"
          : p.phase === "done"
            ? "완료"
            : p.phase === "error"
              ? "오류"
              : "대기";

      if (wasRunning && !p.running) {
        void refreshAll();
      }
      wasRunning = Boolean(p.running);
    }

    function connectEvents() {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      const tokenEl = document.getElementById("tokenInput");
      const token = tokenEl ? tokenEl.value.trim() : "";
      const url = token ? "/api/v1/events?token=" + encodeURIComponent(token) : "/api/v1/events";
      eventSource = new EventSource(url);
      eventSource.addEventListener("progress", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          applyStats(data.stats);
          applyProgress(data.progress);
        } catch {}
      });
    }

    async function runSynthesize(drainAll) {
      try {
        const res = await api("/api/v1/synthesize/start", {
          method: "POST",
          body: JSON.stringify({ drain_all: Boolean(drainAll), batch_limit: 40 }),
        });
        applyStats(res.stats);
        applyProgress(res.progress);
        document.getElementById("captureStatus").textContent = res.started
          ? (drainAll ? "전체 대기열 연속 학습을 시작했습니다." : "1배치 학습을 시작했습니다.")
          : "이미 학습 통합이 진행 중입니다.";
      } catch (err) {
        document.getElementById("captureStatus").textContent = "통합 시작 실패: " + err.message;
      }
    }

    async function sendChat() {
      const input = document.getElementById("chatInput");
      const msg = input.value.trim();
      if (!msg) return;
      input.value = "";
      appendChat("user", msg);
      try {
        const res = await api("/api/v1/chat", {
          method: "POST",
          body: JSON.stringify({
            session_id: sessionId,
            message: msg,
            mode: document.getElementById("jarvisMode").value,
            save_to_memory: document.getElementById("saveChatMem").checked,
            platform: "web",
          }),
        });
        appendChat("assistant", res.answer + "\\n\\n(" + res.provider + " / 참고 기억 " + res.used_memories.length + "건)");
        if (res.saved_to_memory) await refreshAll();
      } catch (err) {
        appendChat("assistant", "오류: " + err.message);
      }
    }

    function appendChat(role, text) {
      const box = document.getElementById("chatBox");
      const div = document.createElement("div");
      div.className = "msg " + role;
      div.textContent = text;
      box.appendChild(div);
      box.scrollTop = box.scrollHeight;
    }

    async function savePersona() {
      const md = document.getElementById("personaEditor").value;
      const st = document.getElementById("personaStatus");
      if (st) st.textContent = "저장 중...";
      await api("/api/v1/profile", {
        method: "PUT",
        body: JSON.stringify({ persona_markdown: md }),
      });
      if (st) st.textContent = "persona.md 저장 완료";
      const capSt = document.getElementById("captureStatus");
      if (capSt) capSt.textContent = "persona.md 저장 완료";
    }

    function switchTab(tabId) {
      const valid = ["capture", "triggers", "dictionary", "persona"];
      const target = valid.includes(tabId) ? tabId : "capture";
      document.querySelectorAll(".tab-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-tab") === target);
      });
      document.querySelectorAll(".tab-panel").forEach((panel) => {
        panel.classList.toggle("active", panel.id === "panel-" + target);
      });
      try {
        localStorage.setItem("ds_console_tab", target);
      } catch {}
    }

    function initConsoleTab() {
      let initial = "capture";
      const hash = (window.location.hash || "").replace(/^#/, "");
      if (["capture", "triggers", "dictionary", "persona"].includes(hash)) {
        initial = hash;
      } else {
        try {
          const saved = localStorage.getItem("ds_console_tab");
          if (saved && ["capture", "triggers", "dictionary", "persona"].includes(saved)) {
            initial = saved;
          }
        } catch {}
      }
      switchTab(initial);
    }

    function toggleVoiceInput() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        alert("이 브라우저는 Web Speech API를 지원하지 않습니다. Chrome에서 사용해 주세요.");
        return;
      }
      const btn = document.getElementById("micBtn");
      if (recognition) {
        recognition.stop();
        recognition = null;
        btn.textContent = "🎙️ 브라우저 음성 입력";
        return;
      }
      recognition = new SR();
      recognition.lang = "ko-KR";
      recognition.interimResults = false;
      recognition.onresult = (ev) => {
        const transcript = Array.from(ev.results).map((r) => r[0].transcript).join(" ");
        const el = document.getElementById("logText");
        el.value = (el.value ? el.value + " " : "") + transcript;
      };
      recognition.onend = () => {
        recognition = null;
        btn.textContent = "🎙️ 브라우저 음성 입력";
      };
      recognition.start();
      btn.textContent = "⏹️ 녹음 중지";
    }

    initConsoleTab();
    refreshAll();
    connectEvents();
    const tokenEl = document.getElementById("tokenInput");
    if (tokenEl) {
      tokenEl.addEventListener("change", connectEvents);
    }
  </script>
</body>
</html>`;
}
