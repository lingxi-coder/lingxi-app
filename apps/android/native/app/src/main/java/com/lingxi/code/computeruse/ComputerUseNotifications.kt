package com.lingxi.code.computeruse

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat

internal const val COMPUTER_USE_CHANNEL_ID = "computer_use_session"

// A missing channel is expected before the first start. A muted channel cannot
// carry the user's emergency stop, even if the app can post other notifications.
internal fun computerUseNotificationsEnabled(context: Context): Boolean {
    if (
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
        PackageManager.PERMISSION_GRANTED
    ) return false
    val manager = context.getSystemService(NotificationManager::class.java) ?: return false
    return manager.areNotificationsEnabled() &&
        manager.getNotificationChannel(COMPUTER_USE_CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE
}
