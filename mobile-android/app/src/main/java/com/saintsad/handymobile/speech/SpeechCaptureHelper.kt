package com.saintsad.handymobile.speech

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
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
    private val audioManager by lazy {
        context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    }

    private var recognizer: SpeechRecognizer? = null
    private var startedAtMs: Long = 0L
    private var active = false
    private var speechReady = false
    private var stopRequested = false
    private var keepAliveUntilStop = false
    private var initialReadySent = false
    private var lastPartialText = ""
    private val committedChunks = mutableListOf<String>()
    private val mutedStreams = mutableSetOf<Int>()
    private var pendingStopRunnable: Runnable? = null
    private var pendingRestartRunnable: Runnable? = null
    private var pendingUnmuteRunnable: Runnable? = null

    fun isListening(): Boolean = active

    fun hasAudioPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    fun start(keepListeningUntilStopped: Boolean = false) {
        if (active) return
        if (!hasAudioPermission()) {
            onError("마이크 권한이 필요합니다. 앱 설정에서 마이크 권한을 허용해 주세요.")
            return
        }

        clearPendingStop()
        clearPendingRestart()
        speechReady = false
        stopRequested = false
        keepAliveUntilStop = keepListeningUntilStopped && !prefs.useServerStt
        initialReadySent = false
        lastPartialText = ""
        committedChunks.clear()
        startedAtMs = System.currentTimeMillis()

        if (prefs.useServerStt) {
            if (useForegroundService) {
                active = true
                MicForegroundService.startRecording(
                    context = context,
                    onReady = {
                        speechReady = true
                        if (active) onReady()
                    },
                    onRms = { rms -> if (active) onRms(rms) },
                    onStopped = { wavBytes, durationMs, peak ->
                        active = false
                        speechReady = false
                        handleRecordedWav(wavBytes, durationMs, peak)
                    },
                    onError = { err ->
                        active = false
                        speechReady = false
                        onError(err)
                    }
                )
            } else {
                val started = wavRecorder.start(
                    onRms = { rms -> mainHandler.post { if (active) onRms(rms) } },
                    onError = { err -> mainHandler.post { active = false; speechReady = false; onError(err) } }
                )
                if (started) {
                    active = true
                    speechReady = true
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
        active = true
        if (keepAliveUntilStop) {
            muteRecognitionChimes()
        }
        startRecognizerSession()
    }

    private fun startRecognizerSession() {
        if (!active || stopRequested) return
        destroyRecognizerOnly()
        speechReady = false
        val sr = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer = sr

        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {
                speechReady = true
                if (!active) return
                if (stopRequested) {
                    sr.stopListening()
                } else if (!initialReadySent) {
                    initialReadySent = true
                    onReady()
                }
            }

            override fun onBeginningOfSpeech() = Unit
            override fun onRmsChanged(rmsdB: Float) {
                if (active && !stopRequested) {
                    onRms(rmsdB)
                }
            }
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit

            override fun onError(error: Int) {
                clearPendingStop()
                speechReady = false

                // While the user is still holding the button, silently recover from silence timeouts
                // or recognizer busy states so long pauses / stuttering don't cut off dictation.
                val recoverableWhileHolding = error == SpeechRecognizer.ERROR_NO_MATCH ||
                    error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT ||
                    error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY ||
                    error == SpeechRecognizer.ERROR_CLIENT
                if (active && keepAliveUntilStop && !stopRequested && recoverableWhileHolding) {
                    if (lastPartialText.isNotBlank()) {
                        committedChunks.add(lastPartialText.trim())
                        lastPartialText = ""
                        onPartial(combinedChunksText())
                    }
                    val delay = if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) 220L else 70L
                    scheduleRecognizerRestart(delay)
                    return
                }

                val wasStopRequested = stopRequested
                val partialSnap = lastPartialText
                lastPartialText = ""
                if (wasStopRequested || committedChunks.isNotEmpty()) {
                    val combined = combinedChunksText(partialSnap)
                    if (combined.isNotBlank() &&
                        (wasStopRequested || recoverableWhileHolding)
                    ) {
                        finishWithText(combined)
                        return
                    }
                }

                active = false
                stopRequested = false
                keepAliveUntilStop = false
                committedChunks.clear()
                scheduleRestoreMutedStreams()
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
                clearPendingStop()
                speechReady = false
                val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                val chunk = matches?.firstOrNull()?.trim().orEmpty().ifBlank { lastPartialText }
                lastPartialText = ""
                if (chunk.isNotBlank()) {
                    committedChunks.add(chunk)
                }

                if (active && keepAliveUntilStop && !stopRequested) {
                    val preview = combinedChunksText()
                    if (preview.isNotEmpty()) {
                        onPartial(preview)
                    }
                    scheduleRecognizerRestart(60L)
                    return
                }

                val finalText = combinedChunksText()
                if (finalText.isEmpty()) {
                    active = false
                    stopRequested = false
                    keepAliveUntilStop = false
                    scheduleRestoreMutedStreams()
                    onError("인식된 문장이 없습니다.")
                } else {
                    finishWithText(finalText)
                }
            }

            override fun onPartialResults(partialResults: Bundle?) {
                val matches =
                    partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                val text = matches?.firstOrNull()?.trim().orEmpty()
                if (text.isNotEmpty()) {
                    lastPartialText = text
                    onPartial(combinedChunksText(text))
                }
            }

            override fun onEvent(eventType: Int, params: Bundle?) = Unit
        })

        val completeSilenceMs = if (keepAliveUntilStop) 10_000L else 2_500L
        val possibleSilenceMs = if (keepAliveUntilStop) 8_000L else 2_000L
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ko-KR")
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "ko-KR")
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, completeSilenceMs)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, possibleSilenceMs)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        sr.startListening(intent)
    }

    private fun combinedChunksText(trailing: String = ""): String {
        val parts = committedChunks.toMutableList()
        val cleanedTrailing = trailing.trim()
        if (cleanedTrailing.isNotEmpty()) {
            parts.add(cleanedTrailing)
        }
        return parts.joinToString(" ").trim()
    }

    private fun finishWithText(text: String) {
        clearPendingStop()
        clearPendingRestart()
        val duration = (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0L)
        active = false
        speechReady = false
        stopRequested = false
        keepAliveUntilStop = false
        lastPartialText = ""
        committedChunks.clear()
        scheduleRestoreMutedStreams()
        onResult(text, duration)
    }

    private fun scheduleRecognizerRestart(delayMs: Long) {
        clearPendingRestart()
        destroyRecognizerOnly()
        val runnable = Runnable {
            pendingRestartRunnable = null
            if (active && keepAliveUntilStop && !stopRequested) {
                startRecognizerSession()
            }
        }
        pendingRestartRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    fun stop() {
        if (!active) return
        clearPendingStop()
        stopRequested = true
        if (prefs.useServerStt && useForegroundService) {
            MicForegroundService.stopRecording(context)
            return
        }
        if (wavRecorder.isRecording()) {
            active = false
            speechReady = false
            val (wavBytes, durationMs) = wavRecorder.stop()
            val peak = wavRecorder.lastMaxPeak()
            handleRecordedWav(wavBytes, durationMs, peak)
            return
        }
        if (pendingRestartRunnable != null || (!speechReady && committedChunks.isNotEmpty())) {
            clearPendingRestart()
            val finalText = combinedChunksText(lastPartialText)
            if (finalText.isNotBlank()) {
                finishWithText(finalText)
            } else {
                cancel("음성이 감지되지 않았습니다. 다시 말씀해 주세요.")
            }
            return
        }
        if (speechReady) {
            recognizer?.stopListening()
        } else if (recognizer == null) {
            cancel("음성이 감지되지 않았습니다. 다시 말씀해 주세요.")
        }
    }

    /**
     * Stops recording after a brief tail window so the final syllable isn't clipped
     * when the user releases the push-to-talk button.
     */
    fun stopAfterTail(delayMs: Long = 180L) {
        if (!active || pendingStopRunnable != null) return
        stopRequested = true
        onTranscribing()
        val runnable = Runnable {
            pendingStopRunnable = null
            if (active) {
                stop()
            }
        }
        pendingStopRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    fun cancel(reason: String? = null) {
        clearPendingStop()
        clearPendingRestart()
        active = false
        speechReady = false
        stopRequested = false
        keepAliveUntilStop = false
        lastPartialText = ""
        committedChunks.clear()
        if (useForegroundService) {
            MicForegroundService.cancelRecording(context)
        }
        wavRecorder.cancel()
        destroyRecognizerOnly()
        scheduleRestoreMutedStreams()
        if (!reason.isNullOrBlank()) {
            onError(reason)
        }
    }

    private fun muteRecognitionChimes() {
        clearPendingUnmute()
        val am = audioManager ?: return
        val targets = listOf(AudioManager.STREAM_MUSIC, AudioManager.STREAM_SYSTEM)
        for (stream in targets) {
            if (mutedStreams.contains(stream)) continue
            val alreadyMuted = runCatching { am.isStreamMute(stream) }.getOrDefault(true)
            if (!alreadyMuted) {
                val muted = runCatching {
                    am.adjustStreamVolume(stream, AudioManager.ADJUST_MUTE, 0)
                }.isSuccess
                if (muted) {
                    mutedStreams.add(stream)
                }
            }
        }
    }

    private fun scheduleRestoreMutedStreams(delayMs: Long = 260L) {
        if (mutedStreams.isEmpty()) return
        clearPendingUnmute()
        val runnable = Runnable {
            pendingUnmuteRunnable = null
            restoreMutedStreamsNow()
        }
        pendingUnmuteRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun restoreMutedStreamsNow() {
        clearPendingUnmute()
        if (mutedStreams.isEmpty()) return
        val am = audioManager
        if (am != null) {
            for (stream in mutedStreams) {
                runCatching { am.adjustStreamVolume(stream, AudioManager.ADJUST_UNMUTE, 0) }
            }
        }
        mutedStreams.clear()
    }

    private fun clearPendingStop() {
        pendingStopRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingStopRunnable = null
    }

    private fun clearPendingRestart() {
        pendingRestartRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingRestartRunnable = null
    }

    private fun clearPendingUnmute() {
        pendingUnmuteRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingUnmuteRunnable = null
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
        clearPendingStop()
        clearPendingRestart()
        restoreMutedStreamsNow()
        active = false
        speechReady = false
        stopRequested = false
        keepAliveUntilStop = false
        lastPartialText = ""
        committedChunks.clear()
        if (useForegroundService) {
            MicForegroundService.cancelRecording(context)
        }
        wavRecorder.cancel()
        destroyRecognizerOnly()
        scope.cancel()
    }
}
