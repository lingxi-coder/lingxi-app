package com.lingxi.code.inbox

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import com.lingxi.code.MainActivity

internal object NotificationLaunch {
    const val action = "com.lingxi.code.action.OPEN_NOTIFICATION"
    const val preferencesName = "notification_center_v2"
    private const val extra = "notificationId"
    private const val recipient = "notificationRecipient"
    private const val ownerPreference = "deliveryOwner"

    enum class Decision { Open, WaitForAccount, Discard }

    data class Request(val id: String, val recipientUid: String?) {
        fun decision(currentUid: String?): Decision = when {
            recipientUid == currentUid -> Decision.Open
            currentUid == null -> Decision.WaitForAccount
            else -> Decision.Discard
        }
        fun save(state: Bundle) {
            state.putString(extra, id)
            state.putString(recipient, recipientUid.orEmpty())
        }
    }

    fun intent(context: Context, id: String, recipientUid: String?) =
        Intent(context, MainActivity::class.java).setAction(action)
            .setData(Uri.fromParts("lingxi-notification", id, null))
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP).putExtra(extra, id).putExtra(recipient, recipientUid.orEmpty())

    fun request(context: Context, intent: Intent): Request? {
        val id = intent.getStringExtra(extra)?.takeIf(NotificationEntry.idPattern::matches) ?: return null
        val owner = intent.getStringExtra(recipient)
            ?: context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE).getString(ownerPreference, null)
        return Request(id, owner?.takeIf(String::isNotEmpty))
    }

    fun restore(saved: Bundle): Request? = saved.getString(extra)?.takeIf(NotificationEntry.idPattern::matches)?.let {
        Request(it, saved.getString(recipient)?.takeIf(String::isNotEmpty))
    }

    fun changeDeliveryOwner(context: Context, owner: String?): Boolean {
        val prefs = context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE)
        val uid = owner.orEmpty()
        val previous = prefs.getString(ownerPreference, null)
        if (previous != uid) prefs.edit().putString(ownerPreference, uid).commit()
        return previous != null && previous != uid
    }

    @Synchronized
    fun cleanLegacyData(context: Context) {
        val state = context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE)
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!state.getBoolean("legacyConversationResultsRemoved", false)) {
            manager.activeNotifications.filter { it.notification.channelId == "conversation_result" }
                .forEach { manager.cancel(it.tag, it.id) }
            manager.deleteNotificationChannel("conversation_result")
            state.edit().putBoolean("legacyConversationResultsRemoved", true).commit()
        }
        if (state.getBoolean("legacyRemoved", false)) return
        if (!context.deleteSharedPreferences("notification_center") ||
            !context.deleteSharedPreferences("notification_settings")) return
        manager.activeNotifications.filter { it.notification.channelId == "lingxi_inbox" }
            .forEach { manager.cancel(it.tag, it.id) }
        manager.deleteNotificationChannel("lingxi_inbox")
        state.edit().putBoolean("legacyRemoved", true).commit()
    }
}
