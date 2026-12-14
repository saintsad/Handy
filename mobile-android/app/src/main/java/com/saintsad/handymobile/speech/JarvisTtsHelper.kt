package com.saintsad.handymobile.speech

import android.content.Context
import android.media.AudioAttributes
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

class JarvisTtsHelper(
    context: Context,
    private val onReadyChanged: (Boolean) -> Unit = {},
    private val onSpeakingChanged: (Boolean) -> Unit = {},
    private val onStatusMessage: (String) -> Unit = {}
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())

    private var tts: TextToSpeech? = null
    private var ready = false
    private var speaking = false
    private var triedGoogleFallback = false
    private var pendingUtterance: String? = null

    init {
        initEngine(enginePackage = null)
    }

    private fun initEngine(enginePackage: String?) {
        runCatching {
            tts?.stop()
            tts?.shutdown()
        }
        ready = false
        var created: TextToSpeech? = null
        val listener = TextToSpeech.OnInitListener { status ->
            if (status == TextToSpeech.SUCCESS) {
                val engine = created ?: return@OnInitListener
                val langRes = engine.setLanguage(Locale.KOREA)
                if (langRes == TextToSpeech.LANG_MISSING_DATA ||
                    langRes == TextToSpeech.LANG_NOT_SUPPORTED
                ) {
                    if (!triedGoogleFallback) {
                        triedGoogleFallback = true
                        mainHandler.post { initEngine("com.google.android.tts") }
                        return@OnInitListener
                    }
                    mainHandler.post {
                        ready = false
                        onReadyChanged(false)
                        onStatusMessage("기기에 한국어 TTS 음성 데이터가 없어 읽어줄 수 없습니다.")
                    }
                    return@OnInitListener
                }

                runCatching {
                    engine.setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANT)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    // Prefer an offline Korean voice when available so responses stay fast & zero-cost.
                    val bestVoice = engine.voices
                        ?.filter { it.locale.language == "ko" && !it.isNetworkConnectionRequired }
                        ?.maxByOrNull { it.quality }
                    if (bestVoice != null) {
                        engine.voice = bestVoice
                    }
                    engine.setPitch(0.94f)
                    engine.setSpeechRate(1.05f)
                }

                engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        mainHandler.post {
                            speaking = true
                            onSpeakingChanged(true)
                        }
                    }

                    override fun onDone(utteranceId: String?) {
                        mainHandler.post {
                            speaking = false
                            onSpeakingChanged(false)
                        }
                    }

                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        mainHandler.post {
                            speaking = false
                            onSpeakingChanged(false)
                        }
                    }

                    override fun onError(utteranceId: String?, errorCode: Int) {
                        mainHandler.post {
                            speaking = false
                            onSpeakingChanged(false)
                        }
                    }
                })

                mainHandler.post {
                    ready = true
                    onReadyChanged(true)
                    val queued = pendingUtterance
                    pendingUtterance = null
                    if (!queued.isNullOrBlank()) {
                        speak(queued)
                    }
                }
            } else if (!triedGoogleFallback) {
                triedGoogleFallback = true
                mainHandler.post { initEngine("com.google.android.tts") }
            } else {
                mainHandler.post {
                    ready = false
                    onReadyChanged(false)
                    onStatusMessage("기기의 음성 합성(TTS) 엔진을 시작할 수 없습니다.")
                }
            }
        }

        created = if (enginePackage.isNullOrBlank()) {
            TextToSpeech(appContext, listener)
        } else {
            TextToSpeech(appContext, listener, enginePackage)
        }
        tts = created
    }

    fun isReady(): Boolean = ready

    fun isSpeaking(): Boolean = speaking

    fun speak(rawText: String) {
        val cleaned = cleanTextForSpeech(rawText)
        if (cleaned.isEmpty()) return
        if (!ready) {
            pendingUtterance = cleaned
            return
        }
        val engine = tts ?: return
        val maxLen = TextToSpeech.getMaxSpeechInputLength().coerceAtLeast(1000)
        val trimmed = if (cleaned.length > maxLen) cleaned.take(maxLen) else cleaned
        val res = engine.speak(
            trimmed,
            TextToSpeech.QUEUE_FLUSH,
            null,
            "jarvis-${System.currentTimeMillis()}"
        )
        if (res == TextToSpeech.ERROR) {
            speaking = false
            onSpeakingChanged(false)
            onStatusMessage("음성 출력에 실패했습니다. 기기 TTS 설정을 확인해 주세요.")
        }
    }

    fun stop() {
        pendingUtterance = null
        runCatching { tts?.stop() }
        if (speaking) {
            speaking = false
            onSpeakingChanged(false)
        }
    }

    fun shutdown() {
        pendingUtterance = null
        speaking = false
        runCatching {
            tts?.stop()
            tts?.shutdown()
        }
        tts = null
        ready = false
    }

    companion object {
        fun cleanTextForSpeech(raw: String): String {
            return raw
                .replace(Regex("```[\\s\\S]*?```"), " 코드 생략. ")
                .replace(Regex("\\[([^\\]]+)]\\([^)]+\\)"), "$1")
                .replace(Regex("https?://\\S+"), "링크")
                .replace(Regex("[*_`~>#]+"), " ")
                .replace(Regex("^\\s*[-•]\\s+", RegexOption.MULTILINE), "")
                .replace(Regex("\\n+"), ". ")
                .replace(Regex("\\s{2,}"), " ")
                .trim()
        }
    }
}
