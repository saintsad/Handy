package com.saintsad.handymobile.ime

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.inputmethodservice.InputMethodService
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.CheckBox
import android.widget.ImageView
import android.widget.TextView
import com.saintsad.handymobile.R
import com.saintsad.handymobile.data.CorrectionDictionary
import com.saintsad.handymobile.data.LocalVoiceDb
import com.saintsad.handymobile.data.PrefsStore
import com.saintsad.handymobile.data.VoiceTriggerParser
import com.saintsad.handymobile.network.DigitalSelfApiClient
import com.saintsad.handymobile.speech.JarvisTtsHelper
import com.saintsad.handymobile.speech.SpeechCaptureHelper
import com.saintsad.handymobile.sync.SyncCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class HandyVoiceImeService : InputMethodService() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val mainHandler = Handler(Looper.getMainLooper())

    private lateinit var prefs: PrefsStore
    private lateinit var db: LocalVoiceDb
    private lateinit var speechHelper: SpeechCaptureHelper
    private lateinit var ttsHelper: JarvisTtsHelper

    private var txtStatus: TextView? = null
    private var txtQueue: TextView? = null
    private var btnSpeak: View? = null
    private var txtSpeakLabel: TextView? = null
    private var imgSpeakMic: ImageView? = null
    private var btnMode: TextView? = null
    private var chkHold: CheckBox? = null

    private var jarvisAskMode = false
    private var holdStartedAtMs = 0L
    private var activeHoldPointer = false
    private var showingPartialText = false
    private var backspaceRepeatRunnable: Runnable? = null
    private var backspaceRepeatCount = 0

    override fun onCreate() {
        super.onCreate()
        prefs = PrefsStore(this)
        db = LocalVoiceDb(this)
        ttsHelper = JarvisTtsHelper(context = this)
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
                    txtSpeakLabel?.text = if (prefs.imeHoldToSpeak) {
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
        txtSpeakLabel = view.findViewById(R.id.txtImeSpeakLabel)
        imgSpeakMic = view.findViewById(R.id.imgImeSpeakMic)
        btnMode = view.findViewById(R.id.btnModeToggle)
        chkHold = view.findViewById(R.id.chkImeHold)

        val btnSwitch = view.findViewById<TextView>(R.id.btnSwitchKeyboard)
        val btnHoldWrap = view.findViewById<View>(R.id.btnImeHoldWrap)
        val btnBackspace = view.findViewById<View>(R.id.btnImeBackspace)
        val btnSpace = view.findViewById<View>(R.id.btnImeSpace)
        val btnEnter = view.findViewById<View>(R.id.btnImeEnter)

        btnMode?.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            jarvisAskMode = !jarvisAskMode
            refreshModeLabel()
        }

        btnSwitch.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            switchBackToPreviousIme()
        }

        btnHoldWrap.setOnClickListener {
            it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            val box = chkHold ?: return@setOnClickListener
            box.isChecked = !box.isChecked
        }

        syncHoldCheckbox()
        applySpeakInteractionMode()
        setupBackspaceRepeat(btnBackspace)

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
        serviceScope.launch {
            runCatching { SyncCoordinator.syncDictionary(applicationContext, force = false) }
            runCatching { SyncCoordinator.syncVoiceTriggers(applicationContext, force = false) }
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

    override fun onFinishInputView(finishingInput: Boolean) {
        stopBackspaceRepeat()
        super.onFinishInputView(finishingInput)
    }

    override fun onDestroy() {
        stopBackspaceRepeat()
        ttsHelper.shutdown()
        speechHelper.destroyRecognizer()
        serviceScope.cancel()
        super.onDestroy()
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setupBackspaceRepeat(btnBackspace: View) {
        btnBackspace.setOnTouchListener { v, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    v.isPressed = true
                    v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                    stopBackspaceRepeat()
                    backspaceRepeatCount = 0
                    performSingleBackspace()
                    val repeat = object : Runnable {
                        override fun run() {
                            if (!v.isPressed) {
                                stopBackspaceRepeat()
                                return
                            }
                            backspaceRepeatCount++
                            performSingleBackspace()
                            v.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
                            val nextDelay = when {
                                backspaceRepeatCount < 8 -> 85L
                                backspaceRepeatCount < 20 -> 45L
                                else -> 26L
                            }
                            mainHandler.postDelayed(this, nextDelay)
                        }
                    }
                    backspaceRepeatRunnable = repeat
                    mainHandler.postDelayed(repeat, 380L)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    v.isPressed = false
                    stopBackspaceRepeat()
                    true
                }
                else -> false
            }
        }
    }

    private fun stopBackspaceRepeat() {
        backspaceRepeatRunnable?.let { mainHandler.removeCallbacks(it) }
        backspaceRepeatRunnable = null
        backspaceRepeatCount = 0
    }

    private fun performSingleBackspace() {
        val ic = currentInputConnection ?: return
        val selected = runCatching { ic.getSelectedText(0) }.getOrNull()
        if (!selected.isNullOrEmpty()) {
            ic.commitText("", 1)
            return
        }
        val before = runCatching { ic.getTextBeforeCursor(2, 0) }.getOrNull()
        val deleteLen = if (before != null && before.length == 2 &&
            Character.isSurrogatePair(before[0], before[1])
        ) {
            2
        } else {
            1
        }
        ic.deleteSurroundingText(deleteLen, 0)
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
                        if (prefs.autoSpeakJarvis) {
                            ttsHelper.speak(answer)
                        }
                    } else {
                        txtStatus?.text = "자비스 응답이 비어 있습니다."
                    }
                }.onFailure { err ->
                    txtStatus?.text = "자비스 연결 실패: ${err.message}"
                }
            }
            return
        }

        val correctedText = CorrectionDictionary.applyFromPrefs(prefs, text)

        if (isPassword) {
            currentInputConnection?.commitText("$correctedText ", 1)
            txtStatus?.text = "입력 완료 (보안 필드로 기록 제외됨)"
            return
        }

        val activePkg = info?.packageName
        val selectedText = runCatching {
            currentInputConnection?.getSelectedText(0)?.toString()
        }.getOrNull()?.takeIf { it.isNotBlank() }

        val triggerMatch = VoiceTriggerParser.parseFromPrefs(
            prefs,
            correctedText,
            allowEmptyBody = selectedText != null
        )

        if (triggerMatch != null) {
            val usedSelection = triggerMatch.cleanedText.isBlank() && selectedText != null
            val targetText = if (usedSelection) {
                CorrectionDictionary.applyFromPrefs(prefs, selectedText!!)
            } else {
                triggerMatch.cleanedText
            }
            val rule = triggerMatch.rule

            if (rule.outputTarget == "append_file") {
                txtStatus?.text = "인박스에 저장 중..."
                serviceScope.launch {
                    val finalText = if (rule.useLlm) {
                        runCatching {
                            DigitalSelfApiClient.postProcessText(
                                serverUrl = prefs.serverUrl,
                                token = prefs.apiToken,
                                text = targetText,
                                ruleId = rule.id,
                                prompt = rule.prompt,
                                activeApp = activePkg
                            ).processedText
                        }.getOrDefault(targetText)
                    } else {
                        targetText
                    }

                    db.insertInboxPending(
                        deviceId = prefs.deviceId,
                        rawText = correctedText,
                        cleanedText = finalText,
                        activeApp = activePkg,
                        audioDurationMs = durationMs,
                        lineTemplate = rule.appendLineTemplate,
                        targetPath = rule.outputFilePath.takeIf { it.isNotBlank() }
                    )
                    refreshQueueLabel()

                    val syncedNow = if (prefs.autoSyncAfterCapture) {
                        runCatching { SyncCoordinator.syncPendingLogs(applicationContext) }
                            .onSuccess { refreshQueueLabel() }
                            .isSuccess
                    } else {
                        false
                    }

                    btnSpeak?.performHapticFeedback(
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            HapticFeedbackConstants.CONFIRM
                        } else {
                            HapticFeedbackConstants.KEYBOARD_TAP
                        }
                    )
                    val targetLabel = rule.outputFilePath.ifBlank { "인박스" }
                    txtStatus?.text = if (syncedNow) {
                        "✓ 파일 저장됨 ($targetLabel): $finalText"
                    } else {
                        "⏳ 오프라인 파일 대기열 ($targetLabel): $finalText"
                    }
                }
                return
            }

            if (rule.outputTarget == "app_scheme") {
                txtStatus?.text = "앱 실행 중 (${rule.name})..."
                serviceScope.launch {
                    val finalText = if (rule.useLlm) {
                        runCatching {
                            DigitalSelfApiClient.postProcessText(
                                serverUrl = prefs.serverUrl,
                                token = prefs.apiToken,
                                text = targetText,
                                ruleId = rule.id,
                                prompt = rule.prompt,
                                activeApp = activePkg
                            ).processedText
                        }.getOrDefault(targetText)
                    } else {
                        targetText
                    }

                    val actionRes = runCatching {
                        DigitalSelfApiClient.executeAppAction(
                            serverUrl = prefs.serverUrl,
                            token = prefs.apiToken,
                            deviceId = prefs.deviceId,
                            text = finalText,
                            rawText = correctedText,
                            ruleId = rule.id,
                            urlTemplate = rule.appUrlTemplate,
                            activeApp = activePkg,
                            audioDurationMs = durationMs
                        )
                    }.getOrNull()

                    if (actionRes == null) {
                        db.insertLog(
                            deviceId = prefs.deviceId,
                            mode = "post_process",
                            rawText = correctedText,
                            activeApp = activePkg,
                            audioDurationMs = durationMs,
                            editedText = if (finalText != correctedText) finalText else null
                        )
                        refreshQueueLabel()
                    }

                    val renderedUrl = actionRes?.renderedUrl?.takeIf { it.isNotBlank() }
                        ?: renderAppUrlLocally(rule.appUrlTemplate, finalText, correctedText)

                    if (actionRes != null && (actionRes.executedBy == "server_webhook" || actionRes.executedBy == "host_bridge")) {
                        btnSpeak?.performHapticFeedback(
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                                HapticFeedbackConstants.CONFIRM
                            } else {
                                HapticFeedbackConstants.KEYBOARD_TAP
                            }
                        )
                        txtStatus?.text = if (actionRes.ok) {
                            "✓ 서버 앱/웹훅 실행 (${rule.name}): $finalText"
                        } else {
                            "⚠ 웹훅 오류 (${actionRes.reason ?: actionRes.statusCode}): $finalText"
                        }
                        return@launch
                    }

                    val launched = renderedUrl?.let { openAppSchemeSafely(it) } ?: false
                    if (launched) {
                        btnSpeak?.performHapticFeedback(
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                                HapticFeedbackConstants.CONFIRM
                            } else {
                                HapticFeedbackConstants.KEYBOARD_TAP
                            }
                        )
                        txtStatus?.text = "✓ 앱 실행 (${rule.name}): $finalText"
                    } else {
                        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText("Handy", finalText))
                        txtStatus?.text = "⚠ 앱 실행 불가 — 클립보드에 복사됨: $finalText"
                    }
                }
                return
            }

            txtStatus?.text = "후처리 중 (${rule.name})..."
            serviceScope.launch {
                var llmFailed = false
                val finalText = if (rule.useLlm) {
                    runCatching {
                        DigitalSelfApiClient.postProcessText(
                            serverUrl = prefs.serverUrl,
                            token = prefs.apiToken,
                            text = targetText,
                            ruleId = rule.id,
                            prompt = rule.prompt,
                            activeApp = activePkg
                        ).processedText
                    }.getOrElse {
                        llmFailed = true
                        targetText
                    }
                } else {
                    targetText
                }

                currentInputConnection?.commitText(
                    if (usedSelection) finalText else "$finalText ",
                    1
                )
                db.insertLog(
                    deviceId = prefs.deviceId,
                    mode = "post_process",
                    rawText = targetText,
                    activeApp = activePkg,
                    audioDurationMs = durationMs,
                    editedText = if (finalText != targetText) finalText else null
                )
                refreshQueueLabel()
                txtStatus?.text = when {
                    llmFailed -> "후처리 실패(원문 입력): $finalText"
                    usedSelection -> "✓ 선택 영역 변환 (${rule.name})"
                    else -> "✓ 후처리 입력 (${rule.name}): $finalText"
                }

                if (prefs.autoSyncAfterCapture) {
                    runCatching { SyncCoordinator.syncPendingLogs(applicationContext) }
                        .onSuccess { refreshQueueLabel() }
                }
            }
            return
        }

        currentInputConnection?.commitText("$correctedText ", 1)

        db.insertLog(
            deviceId = prefs.deviceId,
            mode = "dictation",
            rawText = text,
            activeApp = activePkg,
            audioDurationMs = durationMs,
            editedText = if (correctedText != text) correctedText else null
        )
        refreshQueueLabel()
        txtStatus?.text = if (correctedText != text) {
            "교정 입력: $correctedText"
        } else {
            "입력 및 저장: $correctedText"
        }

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

    private fun renderAppUrlLocally(template: String, text: String, rawText: String): String? {
        val cleanTemplate = template.trim()
        if (cleanTemplate.isEmpty()) return null
        val scheme = cleanTemplate.substringBefore(':', "").lowercase()
        if (scheme.isEmpty() || scheme in setOf("file", "javascript", "data", "vbscript")) {
            return null
        }
        val enc = { v: String -> Uri.encode(v.trim()) }
        var out = cleanTemplate
            .replace("{{text}}", enc(text))
            .replace("\${output}", enc(text))
            .replace("{{raw_text}}", enc(rawText))
        if (!cleanTemplate.contains("{{text}}") && !cleanTemplate.contains("\${output}") &&
            !cleanTemplate.startsWith("http://") && !cleanTemplate.startsWith("https://") &&
            text.isNotBlank()
        ) {
            val sep = if (out.contains("?")) "&text=" else "?text="
            out = "$out$sep${enc(text)}"
        }
        return out
    }

    private fun openAppSchemeSafely(url: String): Boolean {
        val scheme = Uri.parse(url).scheme?.lowercase() ?: return false
        if (scheme in setOf("file", "javascript", "data", "vbscript")) return false
        return runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
            true
        }.getOrDefault(false)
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
                            ttsHelper.stop()
                            speechHelper.start(keepListeningUntilStopped = true)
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
                    ttsHelper.stop()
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
        txtSpeakLabel?.text = when {
            listening && holdMode -> "듣는 중 (떼면 입력)"
            listening -> "듣기 중지"
            holdMode -> "누르고 말하기"
            else -> "눌러서 말하기"
        }
        btnSpeak?.setBackgroundResource(
            if (listening) R.drawable.ime_key_speak_active else R.drawable.ime_key_speak_idle
        )
        val fgColor = Color.parseColor(if (listening) "#FFFFFF" else "#E5E7EB")
        txtSpeakLabel?.setTextColor(fgColor)
        imgSpeakMic?.setColorFilter(fgColor)
    }
}
