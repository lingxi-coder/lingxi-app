package com.lingxi.code.inbox

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.lingxi.code.MainActivity

internal object NotificationLaunch {
    const val action = "com.lingxi.code.action.OPEN_NOTIFICATION"
    const val preferencesName = "notification_center_v2"
    private const val extra = "notificationId"

    fun intent(context: Context, id: String) =
        Intent(context, MainActivity::class.java).setAction(action)
            .setData(Uri.fromParts("lingxi-notification", id, null))
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP).putExtra(extra, id)

    fun id(intent: Intent): String? = intent.getStringExtra(extra)?.takeIf(NotificationEntry.idPattern::matches)

    @Synchronized
    fun cleanLegacyData(context: Context) {
        val state = context.getSharedPreferences(preferencesName, Context.MODE_PRIVATE)
        if (state.getBoolean("legacyRemoved", false)) return
        if (!context.deleteSharedPreferences("notification_center") ||
            !context.deleteSharedPreferences("notification_settings")) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.activeNotifications.filter { it.notification.channelId in setOf("lingxi_inbox", "lingxi_push") }
            .forEach { manager.cancel(it.tag, it.id) }
        manager.deleteNotificationChannel("lingxi_inbox")
        state.edit().putBoolean("legacyRemoved", true).commit()
    }
}
