package com.saintsad.handymobile.speech

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import com.saintsad.handymobile.data.PrefsStore
import com.saintsad.handymobile.network.DigitalSelfApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class SpeechCaptureHelper(
    private val context: Context,
    private val useForegroundService: Boolean = false,
    private val onReady: () -> Unit,
    private val onRms: (Float) -> Unit = {},
    private val onTranscribing: () -> Unit = {},
    private val onPartial: (String) -> Unit,
    private val onResult: (String, Long) -> Unit,
    private val onError: (String) -> Unit
) {
    private val prefs = PrefsStore(context)
    private val wavRecorder = WavAudioRecorder(context)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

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

        if (prefs.useServerStt) {
            if (useForegroundService) {
                active = true
                MicForegroundService.startRecording(
                    context = context,
                    onReady = { if (active) onReady() },
                    onRms = { rms -> if (active) onRms(rms) },
                    onStopped = { wavBytes, durationMs, peak ->
                        active = false
                        handleRecordedWav(wavBytes, durationMs, peak)
                    },
                    onError = { err ->
                        active = false
                        onError(err)
                    }
                )
            } else {
                val started = wavRecorder.start(
                    onRms = { rms -> mainHandler.post { if (active) onRms(rms) } },
                    onError = { err -> mainHandler.post { active = false; onError(err) } }
                )
                if (started) {
                    active = true
                    onReady()
                }
            }
            return
        }

        if (!SpeechRecognizer.isRecognitionAvailable(context)) {
            onError("이 기기에서 내장 음성 인식 서비스를 사용할 수 없습니다. 설정에서 서버 AI 음성인식을 켜보세요.")
            return
        }

        destroyRecognizerOnly()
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
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2500L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2000L)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        sr.startListening(intent)
    }

    fun stop() {
        if (!active) return
        if (prefs.useServerStt && useForegroundService) {
            MicForegroundService.stopRecording(context)
            return
        }
        if (wavRecorder.isRecording()) {
            active = false
            val (wavBytes, durationMs) = wavRecorder.stop()
            val peak = wavRecorder.lastMaxPeak()
            handleRecordedWav(wavBytes, durationMs, peak)
            return
        }
        recognizer?.stopListening()
    }

    private fun handleRecordedWav(wavBytes: ByteArray, durationMs: Long, peak: Int) {
        if (wavBytes.size <= 44 + 1600) {
            onError("녹음이 너무 짧습니다. 조금 더 길게 말씀해 주세요.")
            return
        }
        if (peak < 200) {
            onError("마이크 오디오가 무음입니다(peak=$peak). 에뮬레이터/기기 마이크 권한을 확인해 주세요.")
            return
        }
        onTranscribing()
        scope.launch {
            runCatching {
                DigitalSelfApiClient.transcribeAudio(
                    serverUrl = prefs.serverUrl,
                    token = prefs.apiToken,
                    wavBytes = wavBytes
                )
            }.onSuccess { text ->
                if (text.isBlank()) {
                    onError("음성이 감지되지 않았습니다. 다시 말씀해 주세요.")
                } else {
                    onResult(text, durationMs)
                }
            }.onFailure { err ->
                onError("서버 음성 변환 실패: ${err.message}")
            }
        }
    }

    private fun destroyRecognizerOnly() {
        runCatching { recognizer?.destroy() }
        recognizer = null
    }

    fun destroyRecognizer() {
        active = false
        if (useForegroundService) {
            MicForegroundService.cancelRecording(context)
        }
        wavRecorder.cancel()
        destroyRecognizerOnly()
        scope.cancel()
    }
}
