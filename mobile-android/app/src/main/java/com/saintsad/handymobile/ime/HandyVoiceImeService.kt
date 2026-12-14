package com.saintsad.handymobile.ime

import android.content.res.ColorStateList
import android.graphics.Color
import android.inputmethodservice.InputMethodService
import android.os.Build
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.TextView
import com.saintsad.handymobile.R
import com.saintsad.handymobile.data.LocalVoiceDb
import com.saintsad.handymobile.data.PrefsStore
import com.saintsad.handymobile.network.DigitalSelfApiClient
import com.saintsad.handymobile.speech.SpeechCaptureHelper
import com.saintsad.handymobile.sync.SyncCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class HandyVoiceImeService : InputMethodService() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private lateinit var prefs: PrefsStore
    private lateinit var db: LocalVoiceDb
    private lateinit var speechHelper: SpeechCaptureHelper

    private var txtStatus: TextView? = null
    private var txtQueue: TextView? = null
    private var btnSpeak: Button? = null
    private var btnMode: Button? = null

    private var jarvisAskMode = false

    override fun onCreate() {
        super.onCreate()
        prefs = PrefsStore(this)
        db = LocalVoiceDb(this)
        speechHelper = SpeechCaptureHelper(
            context = this,
            useForegroundService = true,
            onReady = {
                txtStatus?.text = if (jarvisAskMode) {
                    "🎙️ 자비스에게 물어볼 내용을 말씀하세요..."
                } else {
                    "🎙️ 듣고 있습니다... 말씀하세요"
                }
                updateSpeakButton(listening = true)
            },
            onRms = { rms ->
                if (speechHelper.isListening() && txtStatus?.text?.startsWith("🎙️") == true) {
                    val bars = ((rms + 2f) / 2f).toInt().coerceIn(0, 6)
                    val meter = "▆".repeat(bars).padEnd(6, '▁')
                    btnSpeak?.text = "⏹️ 말 끝남 (누르면 변환) [$meter]"
                }
            },
            onTranscribing = {
                updateSpeakButton(listening = false)
                txtStatus?.text = "⏳ 서버 AI가 음성을 텍스트로 변환 중..."
            },
            onPartial = { partial ->
                txtStatus?.text = partial
            },
            onResult = { text, durationMs ->
                updateSpeakButton(listening = false)
                handleRecognizedSpeech(text, durationMs)
            },
            onError = { errMsg ->
                updateSpeakButton(listening = false)
                txtStatus?.text = errMsg
            }
        )
    }

    override fun onCreateInputView(): View {
        val view = layoutInflater.inflate(R.layout.ime_keyboard, null)
        txtStatus = view.findViewById(R.id.txtImeStatus)
        txtQueue = view.findViewById(R.id.txtImeQueue)
        btnSpeak = view.findViewById(R.id.btnImeSpeak)
        btnMode = view.findViewById(R.id.btnModeToggle)

        val btnSwitch = view.findViewById<Button>(R.id.btnSwitchKeyboard)
        val btnBackspace = view.findViewById<Button>(R.id.btnImeBackspace)
        val btnSpace = view.findViewById<Button>(R.id.btnImeSpace)
        val btnEnter = view.findViewById<Button>(R.id.btnImeEnter)

        btnMode?.setOnClickListener {
            jarvisAskMode = !jarvisAskMode
            refreshModeLabel()
        }

        btnSwitch.setOnClickListener { switchBackToPreviousIme() }

        btnSpeak?.setOnClickListener {
            if (speechHelper.isListening()) {
                speechHelper.stop()
            } else {
                speechHelper.start()
            }
        }

        btnBackspace.setOnClickListener {
            currentInputConnection?.deleteSurroundingText(1, 0)
        }

        btnSpace.setOnClickListener {
            currentInputConnection?.commitText(" ", 1)
        }

        btnEnter.setOnClickListener {
            val ic = currentInputConnection ?: return@setOnClickListener
            val actionId = currentInputEditorInfo?.imeOptions?.and(EditorInfo.IME_MASK_ACTION) ?: 0
            if (actionId != EditorInfo.IME_ACTION_NONE && actionId != EditorInfo.IME_ACTION_UNSPECIFIED) {
                ic.performEditorAction(actionId)
            } else {
                ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
                ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
            }
        }

        refreshModeLabel()
        refreshQueueLabel()
        return view
    }

    override fun onStartInputView(info: EditorInfo?, restarting: Boolean) {
        super.onStartInputView(info, restarting)
        refreshQueueLabel()
        if (isPasswordField(info)) {
            txtStatus?.text = "🔒 비밀번호 입력창에서는 디지털 자아에 기록되지 않습니다."
        }
    }

    override fun onDestroy() {
        speechHelper.destroyRecognizer()
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun handleRecognizedSpeech(text: String, durationMs: Long) {
        val info = currentInputEditorInfo
        val isPassword = isPasswordField(info)

        if (jarvisAskMode) {
            if (isPassword) {
                txtStatus?.text = "🔒 비밀번호 입력창에서는 자비스 호출을 사용할 수 없습니다."
                return
            }
            txtStatus?.text = "🤖 자비스가 디지털 자아를 조회 중..."
            serviceScope.launch {
                runCatching {
                    DigitalSelfApiClient.askJarvisQuick(prefs.serverUrl, prefs.apiToken, text)
                }.onSuccess { answer ->
                    if (answer.isNotBlank()) {
                        currentInputConnection?.commitText(answer, 1)
                        txtStatus?.text = "✅ 자비스 답변 입력 완료"
                    } else {
                        txtStatus?.text = "자비스 응답이 비어 있습니다."
                    }
                }.onFailure { err ->
                    txtStatus?.text = "자비스 연결 실패: ${err.message}"
                }
            }
            return
        }

        currentInputConnection?.commitText("$text ", 1)

        if (isPassword) {
            txtStatus?.text = "🔒 입력 완료 (보안 필드로 기록 제외됨)"
            return
        }

        val activePkg = info?.packageName
        db.insertLog(
            deviceId = prefs.deviceId,
            mode = "dictation",
            rawText = text,
            activeApp = activePkg,
            audioDurationMs = durationMs
        )
        refreshQueueLabel()
        txtStatus?.text = "✅ 입력 & 로컬 저장: $text"

        if (prefs.autoSyncAfterCapture) {
            serviceScope.launch {
                runCatching { SyncCoordinator.syncPendingLogs(applicationContext) }
                    .onSuccess { refreshQueueLabel() }
            }
        }
    }

    private fun isPasswordField(info: EditorInfo?): Boolean {
        val type = info?.inputType ?: return false
        val variation = type and InputType.TYPE_MASK_VARIATION
        val cls = type and InputType.TYPE_MASK_CLASS
        if (cls == InputType.TYPE_CLASS_TEXT) {
            return variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
        }
        if (cls == InputType.TYPE_CLASS_NUMBER) {
            return variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
        }
        return false
    }

    private fun switchBackToPreviousIme() {
        val switched = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            switchToPreviousInputMethod()
        } else {
            false
        }
        if (!switched) {
            val imm = getSystemService(INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.showInputMethodPicker()
        }
    }

    private fun refreshModeLabel() {
        btnMode?.text = if (jarvisAskMode) "🤖 자비스 질문" else "🎙️ 받아쓰기"
        btnMode?.setTextColor(
            Color.parseColor(if (jarvisAskMode) "#4ADE80" else "#8AB4F8")
        )
    }

    private fun refreshQueueLabel() {
        val unsynced = runCatching { db.unsyncedCount() }.getOrDefault(0)
        txtQueue?.text = if (unsynced > 0) "미전송 $unsynced 건" else "동기화 완료"
    }

    private fun updateSpeakButton(listening: Boolean) {
        btnSpeak?.text = if (listening) "⏹️ 듣기 중지" else "🎙️ 눌러서 말하기"
        btnSpeak?.backgroundTintList = ColorStateList.valueOf(
            Color.parseColor(if (listening) "#4ADE80" else "#6EA8FE")
        )
    }
}
