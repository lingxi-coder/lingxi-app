package com.lingxi.code.push

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.lingxi.code.MainActivity
import com.lingxi.code.BuildConfig
import com.lingxi.code.settings.NotificationPrefsStore
import com.lingxi.code.settings.allowsInboxKind
import com.lingxi.code.inbox.InboxController
import com.lingxi.code.inbox.NotificationEntry
import com.lingxi.code.inbox.NotificationLaunch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

internal object PushMessagePolicy {
    fun allowsRoute(kind: String?, route: String?): Boolean = when (kind) {
        "friend_request", "friend_linked", "friend_accepted" -> route == "friend/requests"
        "permission", "question", "idle", "task" -> route?.startsWith("remote/") == true && PushRoute.link(route) != null
        null -> route == null
        else -> false
    }

    fun accepts(data: Map<String, String>, currentUid: String?, enabled: Boolean, now: Long): Boolean =
        enabled && currentUid != null && data["recipientUid"] == currentUid &&
            (data["expiresAt"]?.toLongOrNull() ?: Long.MIN_VALUE) > now &&
            !data["title"].isNullOrBlank() && !data["body"].isNullOrBlank()
}

class LingxiMessagingService : FirebaseMessagingService() {
    override fun onRegistered(installationId: String) { PushRegistration.registered(this, installationId) }
    override fun onMessageReceived(message: RemoteMessage) {
        val kind = message.data["kind"]
        val eventKind = if (kind == "notification") message.data["eventKind"] else kind
        val auth = FirebaseAuth.getInstance()
        val uid = auth.currentUser?.uid
        val enabled = NotificationPrefsStore(this).load().allowsInboxKind(eventKind)
        val accepted = PushMessagePolicy.accepts(message.data, uid, enabled, System.currentTimeMillis())
        // Correlate opt-in device checks without logging users, content or FIDs.
        if (BuildConfig.DEBUG) {
            message.data["verificationId"]?.takeIf { it.matches(Regex("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")) }?.let {
                Log.d("LingxiPush", "verification=$it result=${if (accepted) "accepted" else "rejected"}")
            }
        }
        if (!accepted || uid == null) return
        if (kind == "notification") {
            val id = message.data["notificationId"] ?: return
            val expiresAt = message.data["expiresAt"]?.toLongOrNull() ?: return
            if (eventKind == null || !NotificationEntry.idPattern.matches(id) || message.data["route"] != "notifications/$id") return
            val consumed = runBlocking {
                withTimeoutOrNull(2_500) {
                    withContext(Dispatchers.Main.immediate) {
                        try {
                            InboxController.cached()?.interceptCloudAlert(uid, id, eventKind, expiresAt) ?: false
                        } catch (cancelled: kotlinx.coroutines.CancellationException) {
                            if (auth.currentUser?.uid != uid) true else throw cancelled
                        }
                    }
                } ?: false
            }
            if (consumed || auth.currentUser?.uid != uid || expiresAt <= System.currentTimeMillis() ||
                !NotificationPrefsStore(this).load().allowsInboxKind(eventKind) ||
                !NotificationManagerCompat.from(this).areNotificationsEnabled()) return
            PushNotifications.show(this, message, id)
            return
        }
        val route = message.data["route"]
        if (!PushMessagePolicy.allowsRoute(kind, route) || auth.currentUser?.uid != uid ||
            !NotificationManagerCompat.from(this).areNotificationsEnabled()) return
        PushNotifications.show(this, message)
    }
}

internal object PushNotifications {
    private const val CHANNEL = "lingxi_push"
    fun clear(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.activeNotifications.filter { it.tag == CHANNEL }.forEach { manager.cancel(it.tag, it.id) }
    }
    fun show(context: Context, message: RemoteMessage, noticeId: String? = null) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "LingXi", NotificationManager.IMPORTANCE_DEFAULT))
        val open = if (noticeId != null) NotificationLaunch.intent(context, noticeId, message.data["recipientUid"]) else
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP).apply {
                PushRoute.link(message.data["route"])?.let { data = android.net.Uri.parse(it) }
            }
        val intent = PendingIntent.getActivity(context, noticeId?.hashCode() ?: 0, open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(message.data["title"]).setContentText(message.data["body"])
            .setStyle(NotificationCompat.BigTextStyle().bigText(message.data["body"]))
            .setContentIntent(intent).setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setTimeoutAfter((message.data.getValue("expiresAt").toLong() - System.currentTimeMillis()).coerceAtLeast(1))
            .build()
        try { manager.notify(CHANNEL, (message.data["notificationId"] ?: message.messageId ?: message.sentTime.toString()).hashCode(), notification) }
        catch (_: SecurityException) { /* Permission can be revoked between the check and notify. */ }
    }
}
