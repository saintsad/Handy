package com.saintsad.handymobile.speech

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

class MicForegroundService : Service() {
    private var recorder: WavAudioRecorder? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> handleStart()
            ACTION_STOP -> handleStop(deliverResult = true)
            ACTION_CANCEL -> handleStop(deliverResult = false)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        recorder?.cancel()
        recorder = null
        super.onDestroy()
    }

    private fun handleStart() {
        ensureNotificationChannel()
        val notification = buildNotification()

        val fgsResult = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    NOTIF_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                )
            } else {
                startForeground(NOTIF_ID, notification)
            }
        }
        if (fgsResult.isFailure) {
            val err = fgsResult.exceptionOrNull()?.message ?: "포그라운드 마이크 시작 실패"
            val cb = activeCallbacks
            activeCallbacks = null
            stopSelf()
            mainHandler.post { cb?.onError?.invoke(err) }
            return
        }

        val rec = recorder ?: WavAudioRecorder(this).also { recorder = it }
        val cb = activeCallbacks
        val started = rec.start(
            onRms = { rms ->
                mainHandler.post { activeCallbacks?.onRms?.invoke(rms) }
            },
            onError = { err ->
                val active = activeCallbacks
                activeCallbacks = null
                stopForegroundCompat()
                stopSelf()
                mainHandler.post { active?.onError?.invoke(err) }
            }
        )
        if (started) {
            mainHandler.post { cb?.onReady?.invoke() }
        }
    }

    private fun handleStop(deliverResult: Boolean) {
        val rec = recorder
        val cb = activeCallbacks
        activeCallbacks = null

        if (rec != null && rec.isRecording()) {
            if (deliverResult) {
                val (wav, duration) = rec.stop()
                val peak = rec.lastMaxPeak()
                stopForegroundCompat()
                stopSelf()
                mainHandler.post { cb?.onStopped?.invoke(wav, duration, peak) }
                return
            } else {
                rec.cancel()
            }
        }
        stopForegroundCompat()
        stopSelf()
    }

    private fun stopForegroundCompat() {
        runCatching {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            if (mgr?.getNotificationChannel(CHANNEL_ID) == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Handy 음성 입력",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "음성 키보드 녹음 중 마이크 상태를 표시합니다."
                }
                mgr?.createNotificationChannel(channel)
            }
        }
    }

    private fun buildNotification(): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Handy 음성 입력")
            .setContentText("음성을 듣고 있습니다...")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()

    data class SessionCallbacks(
        val onReady: () -> Unit,
        val onRms: (Float) -> Unit,
        val onStopped: (ByteArray, Long, Int) -> Unit,
        val onError: (String) -> Unit
    )

    companion object {
        private const val CHANNEL_ID = "handy_mic_recording"
        private const val NOTIF_ID = 4201
        private const val ACTION_START = "com.saintsad.handymobile.MIC_START"
        private const val ACTION_STOP = "com.saintsad.handymobile.MIC_STOP"
        private const val ACTION_CANCEL = "com.saintsad.handymobile.MIC_CANCEL"

        @Volatile
        private var activeCallbacks: SessionCallbacks? = null

        fun startRecording(
            context: Context,
            onReady: () -> Unit,
            onRms: (Float) -> Unit,
            onStopped: (ByteArray, Long, Int) -> Unit,
            onError: (String) -> Unit
        ) {
            activeCallbacks = SessionCallbacks(onReady, onRms, onStopped, onError)
            val intent = Intent(context, MicForegroundService::class.java).setAction(ACTION_START)
            runCatching {
                ContextCompat.startForegroundService(context, intent)
            }.onFailure { err ->
                activeCallbacks = null
                onError("마이크 포그라운드 서비스 실행 실패: ${err.message}")
            }
        }

        fun stopRecording(context: Context) {
            val intent = Intent(context, MicForegroundService::class.java).setAction(ACTION_STOP)
            runCatching { context.startService(intent) }
        }

        fun cancelRecording(context: Context) {
            activeCallbacks = null
            val intent = Intent(context, MicForegroundService::class.java).setAction(ACTION_CANCEL)
            runCatching { context.startService(intent) }
        }
    }
}
