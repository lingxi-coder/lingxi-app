package com.lingxi.code.inbox

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.lingxi.code.R
import com.lingxi.code.settings.NotificationPrefsStore
import com.lingxi.code.settings.allowsInboxKind
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal enum class InboxAlertDisposition { Inline, Banner, System }

internal data class InboxAlert(
    val ref: InboxRef, val event: String, val kind: String, val through: Long,
    val title: String, val body: String, val expiresAt: Long, val pendingActionRevision: Long? = null, val deliverAfter: Long = 0,
    val failureRevision: Long? = null,
    val messageId: String? = null,
    val taskId: String? = null,
)

internal data class InboxAlertPresentation(
    val uid: String, val alert: InboxAlert, val disposition: InboxAlertDisposition,
    val displayed: CompletableDeferred<Unit>? = null,
)

/** Delivery of private Assistant notifications on their source device. */
internal object AssistantInboxAlerts {
    private const val CHANNEL = "lingxi_notifications_local"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private data class Scheduled(val alert: InboxAlert, val job: Job)
    private val scheduled = mutableMapOf<String, Scheduled>()
    private val delivering = mutableSetOf<Pair<String, String>>()

    fun local(context: Context, uid: String, alert: InboxAlert) {
        val slot = if (alert.kind == "completion") "completion:${alert.ref.key}" else alert.event
        scheduled.remove(slot)?.job?.cancel()
        val job = scope.launch {
            delay((alert.deliverAfter - System.currentTimeMillis()).coerceAtLeast(1))
            scheduled.remove(slot)
            deliver(context, uid, alert)
        }
        scheduled[slot] = Scheduled(alert, job)
    }

    fun cancelRead(ref: InboxRef, through: Long, observedActionRevision: Long?, observedFailureRevision: Long?) {
        for ((key, event) in scheduled.toMap()) {
            val action = event.alert.kind in setOf("input", "approval")
            val observedAction = event.alert.pendingActionRevision?.let { observedActionRevision != null && observedActionRevision >= it } == true
            val observedFailure = event.alert.failureRevision?.let { observedFailureRevision == it } ?: true
            if (event.alert.ref == ref && event.alert.through <= through && (!action || observedAction) && observedFailure) {
                event.job.cancel()
                scheduled.remove(key)
            }
        }
    }

    fun cancelPending(ref: InboxRef, activeIds: Set<String>) {
        for ((key, event) in scheduled.toMap()) {
            if (event.alert.ref == ref && event.alert.kind in setOf("input", "approval") && event.alert.event !in activeIds) {
                event.job.cancel()
                scheduled.remove(key)
            }
        }
    }

    fun clear(context: Context) {
        scope.launch {
            scheduled.values.forEach { it.job.cancel() }
            scheduled.clear()
        }
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.activeNotifications.filter { it.tag == CHANNEL }.forEach { manager.cancel(it.tag, it.id) }
    }

    private suspend fun deliver(context: Context, uid: String, alert: InboxAlert) {
        val now = System.currentTimeMillis()
        val inbox = InboxController.get(context)
        val prefs = NotificationPrefsStore(context).load()
        if (!inbox.isNotificationOwner(uid) || alert.expiresAt <= now || !prefs.allowsInboxKind(alert.kind)) return
        if (alert.kind !in setOf("input", "approval") && alert.failureRevision == null && inbox.isRead(alert.ref, alert.through)) return
        val key = uid to alert.event
        if (!delivering.add(key)) return
        try {
            val delivered = runCatching { withContext(Dispatchers.IO) { inbox.store.delivered(uid, alert.event, now) } }
            if (delivered.getOrNull() != false || !inbox.isNotificationOwner(uid) || alert.expiresAt <= System.currentTimeMillis()) return
            if (inbox.notifications.awaitSeen(alert.event) || !inbox.isNotificationOwner(uid) ||
                !NotificationPrefsStore(context).load().allowsInboxKind(alert.kind)) return
            if (inbox.alert.value?.let { it.uid == uid && it.alert.event == alert.event } == true) return
            // Recheck read state and the current surface after the storage lookup.
            if (alert.kind !in setOf("input", "approval") && alert.failureRevision == null && inbox.isRead(alert.ref, alert.through)) return
            val disposition = inbox.alertDisposition(alert.ref)
            val presentation = InboxAlertPresentation(uid, alert, disposition)
            if (disposition == InboxAlertDisposition.System) {
                if (NotificationManagerCompat.from(context).areNotificationsEnabled() && show(context, alert)) {
                    record(inbox, presentation)
                }
            } else inbox.showAlert(presentation)
        } finally {
            delivering.remove(key)
        }
    }

    fun presented(inbox: InboxController, presentation: InboxAlertPresentation) {
        val key = presentation.uid to presentation.alert.event
        if (!delivering.add(key)) return
        scope.launch {
            try { record(inbox, presentation) }
            finally { delivering.remove(key) }
        }
    }

    private suspend fun record(inbox: InboxController, presentation: InboxAlertPresentation) {
        runCatching { withContext(Dispatchers.IO) {
            inbox.store.recordDelivery(presentation.uid, presentation.alert.event, System.currentTimeMillis())
        } }
    }

    private fun show(context: Context, alert: InboxAlert): Boolean {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, context.getString(R.string.inbox_notification_title), NotificationManager.IMPORTANCE_DEFAULT))
        val id = alert.event.hashCode()
        val intent = NotificationLaunch.intent(context, alert.event, com.google.firebase.auth.FirebaseAuth.getInstance().currentUser?.uid)
        val open = PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val title = alert.title.ifBlank { context.getString(R.string.inbox_notification_title) }
        val body = alert.body.ifBlank { context.getString(R.string.inbox_notification_body) }
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title).setContentText(body).setContentIntent(open).setAutoCancel(true)
            .setTimeoutAfter((alert.expiresAt - System.currentTimeMillis()).coerceAtLeast(1)).build()
        return try {
            manager.notify(CHANNEL, id, notification)
            true
        } catch (_: SecurityException) { false }
    }
}
