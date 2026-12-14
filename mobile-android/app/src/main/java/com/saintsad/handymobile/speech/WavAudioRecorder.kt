package com.saintsad.handymobile.speech

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread
import kotlin.math.log10
import kotlin.math.sqrt

class WavAudioRecorder(private val context: Context) {
    private var audioRecord: AudioRecord? = null
    private var recordingThread: Thread? = null

    @Volatile
    private var recording = false
    private var pcmBuffer = ByteArrayOutputStream()
    private var startedAtMs: Long = 0L
    @Volatile
    private var maxPeak: Int = 0

    fun isRecording(): Boolean = recording

    fun hasPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission")
    fun start(onRms: (Float) -> Unit, onError: (String) -> Unit): Boolean {
        if (recording) return false
        if (!hasPermission()) {
            onError("마이크 권한이 필요합니다.")
            return false
        }

        val sampleRate = 44100
        val minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        if (minBuf <= 0) {
            onError("오디오 녹음 버퍼를 초기화할 수 없습니다.")
            return false
        }
        val bufSize = (minBuf * 4).coerceAtLeast(16384)

        val rec = runCatching {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufSize
            )
        }.getOrNull() ?: runCatching {
            AudioRecord(
                MediaRecorder.AudioSource.MIC,
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufSize
            )
        }.getOrNull()

        if (rec == null || rec.state != AudioRecord.STATE_INITIALIZED) {
            rec?.release()
            onError("마이크 장치를 열 수 없습니다.")
            return false
        }

        pcmBuffer = ByteArrayOutputStream()
        maxPeak = 0
        audioRecord = rec
        startedAtMs = System.currentTimeMillis()
        recording = true
        rec.startRecording()

        recordingThread = thread(start = true, name = "HandyWavRecorder") {
            val shortBuf = ShortArray(bufSize / 2)
            while (recording) {
                val read = rec.read(shortBuf, 0, shortBuf.size)
                if (read > 0) {
                    var sumSq = 0.0
                    val bytes = ByteArray(read * 2)
                    for (i in 0 until read) {
                        val s = shortBuf[i]
                        val abs = kotlin.math.abs(s.toInt())
                        if (abs > maxPeak) maxPeak = abs
                        sumSq += s * s.toDouble()
                        bytes[i * 2] = (s.toInt() and 0xFF).toByte()
                        bytes[i * 2 + 1] = ((s.toInt() shr 8) and 0xFF).toByte()
                    }
                    synchronized(pcmBuffer) {
                        pcmBuffer.write(bytes)
                    }
                    val rms = sqrt(sumSq / read).coerceAtLeast(1.0)
                    val db = (20.0 * log10(rms / 32768.0)).toFloat()
                    // Normalize to roughly -2..10 scale matching SpeechRecognizer onRmsChanged
                    val scaled = ((db + 50f) / 4f).coerceIn(-2f, 10f)
                    onRms(scaled)
                }
            }
        }

        return true
    }

    fun lastMaxPeak(): Int = maxPeak

    fun stop(): Pair<ByteArray, Long> {
        recording = false
        runCatching { audioRecord?.stop() }
        runCatching { recordingThread?.join(500) }
        runCatching { audioRecord?.release() }
        audioRecord = null
        recordingThread = null

        val durationMs = (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0L)
        val pcm = synchronized(pcmBuffer) { pcmBuffer.toByteArray() }
        return buildWav(pcm, 44100, 1, 16) to durationMs
    }

    fun cancel() {
        recording = false
        runCatching { audioRecord?.stop() }
        runCatching { recordingThread?.join(300) }
        runCatching { audioRecord?.release() }
        audioRecord = null
        recordingThread = null
    }

    private fun buildWav(pcm: ByteArray, sampleRate: Int, channels: Int, bitsPerSample: Int): ByteArray {
        val byteRate = sampleRate * channels * bitsPerSample / 8
        val blockAlign = channels * bitsPerSample / 8
        val dataSize = pcm.size
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray())
            putInt(36 + dataSize)
            put("WAVE".toByteArray())
            put("fmt ".toByteArray())
            putInt(16)
            putShort(1.toShort())
            putShort(channels.toShort())
            putInt(sampleRate)
            putInt(byteRate)
            putShort(blockAlign.toShort())
            putShort(bitsPerSample.toShort())
            put("data".toByteArray())
            putInt(dataSize)
        }.array()

        return ByteArray(44 + dataSize).apply {
            System.arraycopy(header, 0, this, 0, 44)
            System.arraycopy(pcm, 0, this, 44, dataSize)
        }
    }
}
