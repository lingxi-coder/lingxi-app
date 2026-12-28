package com.lingxi.code.computeruse

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.lingxi.code.MainActivity
import com.lingxi.code.R

class ComputerUseSessionService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private var projectionCapture: MediaProjectionCapture? = null
    private var owner: ComputerUseServiceStart? = null
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_SCREEN_OFF) {
                owner?.let { ComputerUseFeatureProvider.stopFromService(context, it, "screen-locked") }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        createChannel()
        registerReceiver(screenReceiver, IntentFilter(Intent.ACTION_SCREEN_OFF))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val epoch = intent?.getLongExtra(EXTRA_SESSION_EPOCH, -1L) ?: return ignoreCommand(startId)
        val start = when (intent.action) {
            ACTION_STOP -> {
                val current = owner ?: return ignoreCommand(startId)
                if (current.epoch != epoch || intent.identifier != current.stopIdentifier) return ignoreCommand(startId)
                ComputerUseFeatureProvider.stopFromService(this, current, "notification-stop")
                return START_NOT_STICKY
            }
            ACTION_REFRESH_FOREGROUND_TYPES -> {
                val current = owner ?: return ignoreCommand(startId)
                if (current.epoch != epoch || !ComputerUseFeatureProvider.ownsService(current)) {
                    return ignoreCommand(startId)
                }
                current
            }
            ACTION_START -> {
                val next = ComputerUseServiceStart(epoch, startId)
                if (!ComputerUseFeatureProvider.onServiceStarting(next)) return ignoreCommand(startId)
                handler.removeCallbacksAndMessages(null)
                owner = next
                closeCapture()
                next
            }
            else -> return ignoreCommand(startId)
        }
        if (!refreshForegroundNotification(start)) {
            fail(start, "Computer Use 前台服务无法启用所需的控制或麦克风类型")
            return START_NOT_STICKY
        }
        if (intent.action == ACTION_REFRESH_FOREGROUND_TYPES) {
            return START_NOT_STICKY
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            val resultCode = intent.getIntExtra(EXTRA_PROJECTION_RESULT_CODE, Int.MIN_VALUE)
            @Suppress("DEPRECATION")
            val data = intent.getParcelableExtra<Intent>(EXTRA_PROJECTION_DATA)
            if (resultCode == Int.MIN_VALUE || data == null) {
                fail(start, "缺少屏幕捕获授权")
                return START_NOT_STICKY
            }
            runCatching {
                MediaProjectionCapture(this) {
                    ComputerUseFeatureProvider.stopFromService(this, start, "media-projection-stopped")
                }.also {
                    it.start(resultCode, data)
                    projectionCapture = it
                }
            }.onFailure {
                fail(start, it.message ?: "屏幕捕获启动失败")
                return START_NOT_STICKY
            }
        }
        if (!ComputerUseFeatureProvider.onServiceStarted(start, projectionCapture)) {
            closeCapture()
            return ignoreCommand(startId)
        }
        handler.postDelayed({
            ComputerUseFeatureProvider.stopFromService(this, start, "maximum-duration")
        }, MAX_SESSION_MS)
        handler.postDelayed(object : Runnable {
            override fun run() {
                if (!ComputerUseFeatureProvider.ownsService(start)) return
                val idleFor = System.currentTimeMillis() - ComputerUseFeatureProvider.lastInteractionMs()
                if (idleFor >= IDLE_TIMEOUT_MS) {
                    ComputerUseFeatureProvider.stopFromService(this@ComputerUseSessionService, start, "idle-timeout")
                } else {
                    handler.postDelayed(this, IDLE_TIMEOUT_MS - idleFor)
                }
            }
        }, IDLE_TIMEOUT_MS)
        return START_NOT_STICKY
    }

    private fun ignoreCommand(startId: Int): Int {
        // A delayed command must not stop a newer session on this instance.
        if (owner?.let(ComputerUseFeatureProvider::ownsService) != true) stopSelf(startId)
        return START_NOT_STICKY
    }

    private fun fail(start: ComputerUseServiceStart, message: String) {
        ComputerUseFeatureProvider.stopFromService(this, start, "service-error", message)
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        runCatching { unregisterReceiver(screenReceiver) }
        owner?.let { ComputerUseFeatureProvider.onServiceDestroyed(this, it) }
        owner = null
        closeCapture()
        super.onDestroy()
    }

    private fun closeCapture() {
        runCatching { projectionCapture?.close() }
        projectionCapture = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun refreshForegroundNotification(start: ComputerUseServiceStart): Boolean {
        if (!computerUseNotificationsEnabled(this)) return false
        val microphoneReady = shouldActivateMicrophoneForegroundService(
            listenEnabled = ComputerUseFeatureProvider.isListenConfigured(),
            microphoneGranted =
                ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
                    PackageManager.PERMISSION_GRANTED,
        )
        val foregroundType = when {
            Build.VERSION.SDK_INT < Build.VERSION_CODES.R ->
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE ->
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            else -> 0
        } or if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && microphoneReady) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            0
        }
        return runCatching {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                buildNotification(start, microphoneReady),
                foregroundType,
            )
        }.onSuccess {
            ComputerUseFeatureProvider.onForegroundTypesUpdated(start, microphoneReady)
        }.onFailure {
            ComputerUseFeatureProvider.onForegroundTypesUpdated(start, false)
        }.isSuccess
    }

    private fun buildNotification(start: ComputerUseServiceStart, microphoneReady: Boolean) =
        NotificationCompat.Builder(this, COMPUTER_USE_CHANNEL_ID)
        .setSmallIcon(R.mipmap.ic_launcher_foreground)
        .setContentTitle(getString(R.string.cron_computer_use_notification_title))
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .setContentText(
            if (microphoneReady) {
                getString(R.string.settings_cu_mic_granted)
            } else {
                getString(R.string.settings_cu_live_grants)
            },
        )
        .setOngoing(true)
        .setSilent(true)
        .setCategory(NotificationCompat.CATEGORY_SERVICE)
        .setContentIntent(
            PendingIntent.getActivity(
                this,
                0,
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            ),
        )
        .addAction(
            0,
            getString(R.string.cron_computer_use_notification_stop),
            PendingIntent.getService(
                this,
                1,
                Intent(this, ComputerUseSessionService::class.java)
                    .setAction(ACTION_STOP)
                    .setIdentifier(start.stopIdentifier)
                    .putExtra(EXTRA_SESSION_EPOCH, start.epoch),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            ),
        )
        .build()

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(
                COMPUTER_USE_CHANNEL_ID,
                getString(R.string.settings_title_computer_use),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = getString(R.string.settings_computer_use_sub)
                setShowBadge(false)
            },
        )
    }

    companion object {
        internal const val ACTION_START = "com.lingxi.code.computeruse.START"
        internal const val ACTION_STOP = "com.lingxi.code.computeruse.STOP"
        internal const val ACTION_REFRESH_FOREGROUND_TYPES =
            "com.lingxi.code.computeruse.REFRESH_FOREGROUND_TYPES"
        internal const val EXTRA_PROJECTION_RESULT_CODE = "projection_result_code"
        internal const val EXTRA_PROJECTION_DATA = "projection_data"
        internal const val EXTRA_SESSION_EPOCH = "session_epoch"
        internal const val IDLE_TIMEOUT_MS = 30 * 60 * 1000L
        internal const val MAX_SESSION_MS = 2 * 60 * 60 * 1000L
        private const val NOTIFICATION_ID = 0x4355

        internal fun refreshForegroundTypes(context: Context, epoch: Long) {
            context.startService(
                Intent(context, ComputerUseSessionService::class.java)
                    .setAction(ACTION_REFRESH_FOREGROUND_TYPES)
                    .putExtra(EXTRA_SESSION_EPOCH, epoch),
            )
        }
    }
}
