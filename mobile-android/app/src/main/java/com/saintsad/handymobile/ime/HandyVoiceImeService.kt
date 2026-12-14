package com.saintsad.handymobile.ime

import android.annotation.SuppressLint
import android.graphics.Color
import android.inputmethodservice.InputMethodService
import android.os.Build
import android.text.InputType
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.CheckBox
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
    private var btnSpeak: TextView? = null
    private var btnMode: TextView? = null
    private var chkHold: CheckBox? = null

    private var jarvisAskMode = false
    private var holdStartedAtMs = 0L
    private var activeHoldPointer = false
    private var showingPartialText = false

    override fun onCreate() {
        super.onCreate()
        prefs = PrefsStore(this)
        db = LocalVoiceDb(this)
        speechHelper = SpeechCaptureHelper(
            context = this,
            useForegroundService = true,
            onReady = {
                showingPartialText = false
                txtStatus?.text = if (jarvisAskMode) {
                    "자비스에게 물어볼 내용을 말씀하세요..."
                } else {
                    "듣고 있습니다... 말씀하세요"
                }
                updateSpeakButton(listening = true)
            },
            onRms = { rms ->
                if (speechHelper.isListening() && !showingPartialText) {
                    val level = ((rms + 2f) / 3f).toInt().coerceIn(0, 4)
                    val dots = "·".repeat(level).ifEmpty { "·" }
                    btnSpeak?.text = if (prefs.imeHoldToSpeak) {
                        "듣는 중 (떼면 입력) $dots"
                    } else {
                        "듣는 중 (누르면 입력) $dots"
                    }
                }
            },
            onTranscribing = {
                showingPartialText = false
                updateSpeakButton(listening = false)
                txtStatus?.text = if (prefs.useServerStt) {
                    "서버 AI 음성 변환 중..."
                } else {
                    "음성 인식 마무리 중..."
                }
            },
            onPartial = { partial ->
                showingPartialText = true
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
        chkHold = view.findViewById(R.id.chkImeHold)

        val btnSwitch = view.findViewById<TextView>(R.id.btnSwitchKeyboard)
        val btnBackspace = view.findViewById<TextView>(R.id.btnImeBackspace)
        val btnSpace = view.findViewById<TextView>(R.id.btnImeSpace)
        val btnEnter = view.findViewById<TextView>(R.id.btnImeEnter)

        btnMode?.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            jarvisAskMode = !jarvisAskMode
            refreshModeLabel()
        }

        btnSwitch.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            switchBackToPreviousIme()
        }

        syncHoldCheckbox()
        applySpeakInteractionMode()

        btnBackspace.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            currentInputConnection?.deleteSurroundingText(1, 0)
        }

        btnSpace.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            currentInputConnection?.commitText(" ", 1)
        }

        btnEnter.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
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
        syncHoldCheckbox()
        applySpeakInteractionMode()
        if (isPasswordField(info)) {
            txtStatus?.text = "비밀번호 입력창에서는 디지털 자아에 기록되지 않습니다."
        }
    }

    private fun syncHoldCheckbox() {
        val box = chkHold ?: return
        box.setOnCheckedChangeListener(null)
        box.isChecked = prefs.imeHoldToSpeak
        box.setOnCheckedChangeListener { _, isChecked ->
            if (speechHelper.isListening()) {
                speechHelper.cancel()
            }
            activeHoldPointer = false
            prefs.imeHoldToSpeak = isChecked
            applySpeakInteractionMode()
            txtStatus?.text = if (isChecked) {
                "홀드 모드: 누른 채 말하고 손을 떼면 입력됩니다."
            } else {
                "토글 모드: 한 번 눌러 시작하고 다시 눌러 끝냅니다."
            }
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
                txtStatus?.text = "비밀번호 입력창에서는 자비스 호출을 사용할 수 없습니다."
                return
            }
            txtStatus?.text = "자비스가 디지털 자아를 조회 중..."
            serviceScope.launch {
                runCatching {
                    DigitalSelfApiClient.askJarvisQuick(prefs.serverUrl, prefs.apiToken, text)
                }.onSuccess { answer ->
                    if (answer.isNotBlank()) {
                        currentInputConnection?.commitText(answer, 1)
                        txtStatus?.text = "자비스 답변 입력 완료"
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
            txtStatus?.text = "입력 완료 (보안 필드로 기록 제외됨)"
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
        txtStatus?.text = "입력 및 저장: $text"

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
        btnMode?.text = if (jarvisAskMode) "자비스 질문" else "받아쓰기"
        btnMode?.setTextColor(
            Color.parseColor(if (jarvisAskMode) "#86EFAC" else "#93C5FD")
        )
    }

    private fun refreshQueueLabel() {
        val unsynced = runCatching { db.unsyncedCount() }.getOrDefault(0)
        txtQueue?.text = if (unsynced > 0) "미전송 $unsynced 건" else "동기화 완료"
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun applySpeakInteractionMode() {
        val speakBtn = btnSpeak ?: return
        if (prefs.imeHoldToSpeak) {
            speakBtn.setOnClickListener(null)
            speakBtn.setOnTouchListener { v, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        v.isPressed = true
                        v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                        holdStartedAtMs = System.currentTimeMillis()
                        activeHoldPointer = true
                        if (!speechHelper.isListening()) {
                            speechHelper.start()
                        }
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        v.isPressed = false
                        if (activeHoldPointer) {
                            activeHoldPointer = false
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                                v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_RELEASE)
                            }
                            finishHoldGesture(isCancelled = false)
                        }
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> {
                        v.isPressed = false
                        if (activeHoldPointer) {
                            activeHoldPointer = false
                            finishHoldGesture(isCancelled = true)
                        }
                        true
                    }
                    else -> false
                }
            }
        } else {
            speakBtn.setOnTouchListener(null)
            speakBtn.setOnClickListener {
                it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                if (speechHelper.isListening()) {
                    speechHelper.stop()
                } else {
                    speechHelper.start()
                }
            }
        }
        updateSpeakButton(speechHelper.isListening())
    }

    private fun finishHoldGesture(isCancelled: Boolean) {
        if (!speechHelper.isListening()) {
            updateSpeakButton(listening = false)
            return
        }
        val heldMs = System.currentTimeMillis() - holdStartedAtMs
        if (heldMs < 240L) {
            speechHelper.cancel("꾹 누른 상태에서 말씀하고 손을 떼세요.")
            updateSpeakButton(listening = false)
        } else if (isCancelled) {
            speechHelper.stopAfterTail(120L)
        } else {
            speechHelper.stopAfterTail(180L)
        }
    }

    private fun updateSpeakButton(listening: Boolean) {
        val holdMode = prefs.imeHoldToSpeak
        btnSpeak?.text = when {
            listening && holdMode -> "듣는 중 (떼면 입력)"
            listening -> "듣기 중지"
            holdMode -> "누르고 말하기"
            else -> "눌러서 말하기"
        }
        btnSpeak?.setBackgroundResource(
            if (listening) R.drawable.ime_key_speak_active else R.drawable.ime_key_speak_idle
        )
        btnSpeak?.setTextColor(
            Color.parseColor(if (listening) "#FFFFFF" else "#E5E7EB")
        )
    }
}
