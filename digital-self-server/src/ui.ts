export function renderWebConsoleHtml(
  hasAuthToken: boolean,
  lanUrls: string[] = [],
  hasApk = false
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

        <h2 style="margin-top: 6px;">최근 수집 로그</h2>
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

    <div class="card" style="margin-top: 16px;">
      <h2>
        <span>3. Living Persona (persona.md)</span>
        <button class="secondary" onclick="savePersona()">Persona 직접 저장</button>
      </h2>
      <textarea id="personaEditor" style="min-height: 220px; font-family: ui-monospace, monospace;"></textarea>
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

    async function refreshAll() {
      try {
        const [health, snapshot, logs] = await Promise.all([
          api("/health"),
          api("/api/v1/snapshot"),
          api("/api/v1/logs?limit=25"),
        ]);
        document.getElementById("llmBadge").textContent =
          "LLM: " + health.llm_provider + (health.llm_configured ? " (ready)" : " (offline fallback)");
        document.getElementById("stLogs").textContent = snapshot.stats.total_logs;
        document.getElementById("stPending").textContent = snapshot.stats.pending_logs;
        document.getElementById("stMem").textContent = snapshot.stats.total_memories;
        document.getElementById("stCore").textContent = snapshot.stats.core_memories;
        document.getElementById("stSynth").textContent = snapshot.stats.synthesis_count;
        document.getElementById("personaEditor").value = snapshot.persona_markdown;

        const listEl = document.getElementById("logList");
        listEl.innerHTML = "";
        for (const item of logs.entries) {
          const div = document.createElement("div");
          div.className = "log-item";
          const badgeClass = item.synthesized ? "badge done" : "badge pending";
          const badgeText = item.synthesized ? "학습됨" : "대기중";
          div.innerHTML =
            '<div class="meta">' +
            item.local_date + " " + item.local_time +
            " · " + item.platform + "/" + item.mode +
            (item.active_app ? " · " + escapeHtml(item.active_app) : "") +
            ' <span class="' + badgeClass + '">' + badgeText + "</span></div>" +
            "<div>" + escapeHtml(item.edited_text || item.processed_text || item.raw_text) + "</div>";
          listEl.appendChild(div);
        }
      } catch (err) {
        document.getElementById("captureStatus").textContent = "오류: " + err.message;
      }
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
      await api("/api/v1/profile", {
        method: "PUT",
        body: JSON.stringify({ persona_markdown: md }),
      });
      document.getElementById("captureStatus").textContent = "persona.md 저장 완료";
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
