package com.saintsad.handymobile.speech

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat

class SpeechCaptureHelper(
    private val context: Context,
    private val onReady: () -> Unit,
    private val onRms: (Float) -> Unit = {},
    private val onPartial: (String) -> Unit,
    private val onResult: (String, Long) -> Unit,
    private val onError: (String) -> Unit
) {
    private var recognizer: SpeechRecognizer? = null
    private var startedAtMs: Long = 0L
    private var active = false

    fun isListening(): Boolean = active

    fun hasAudioPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    fun start() {
        if (active) return
        if (!hasAudioPermission()) {
            onError("마이크 권한이 필요합니다. 앱 설정에서 마이크 권한을 허용해 주세요.")
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(context)) {
            onError("이 기기에서 음성 인식 서비스(Google/Samsung)를 사용할 수 없습니다.")
            return
        }

        destroyRecognizer()
        val sr = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer = sr
        startedAtMs = System.currentTimeMillis()
        active = true

        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {
                onReady()
            }

            override fun onBeginningOfSpeech() = Unit
            override fun onRmsChanged(rmsdB: Float) {
                onRms(rmsdB)
            }
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit

            override fun onError(error: Int) {
                active = false
                val msg = when (error) {
                    SpeechRecognizer.ERROR_AUDIO -> "오디오 녹음 오류가 발생했습니다."
                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "마이크 권한이 없습니다."
                    SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
                        "음성 인식 네트워크 연결을 확인해 주세요."
                    SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT ->
                        "음성이 감지되지 않았습니다. 다시 말씀해 주세요."
                    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "음성 인식기가 바쁩니다. 잠시 후 다시 시도하세요."
                    else -> "음성 인식 오류 (코드 $error)"
                }
                onError(msg)
            }

            override fun onResults(results: Bundle?) {
                active = false
                val duration = (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0L)
                val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                val text = matches?.firstOrNull()?.trim().orEmpty()
                if (text.isEmpty()) {
                    onError("인식된 문장이 없습니다.")
                } else {
                    onResult(text, duration)
                }
            }

            override fun onPartialResults(partialResults: Bundle?) {
                val matches =
                    partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                val text = matches?.firstOrNull()?.trim().orEmpty()
                if (text.isNotEmpty()) {
                    onPartial(text)
                }
            }

            override fun onEvent(eventType: Int, params: Bundle?) = Unit
        })

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ko-KR")
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "ko-KR")
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        sr.startListening(intent)
    }

    fun stop() {
        if (!active) return
        recognizer?.stopListening()
    }

    fun destroyRecognizer() {
        active = false
        runCatching { recognizer?.destroy() }
        recognizer = null
    }
}
