package com.lingxi.code.settings

import android.content.Context
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R

internal object PendingMessages {
    private const val KEY = "pendingMessagePriority"
    private fun preferences(context: Context) = context.getSharedPreferences("conversation", Context.MODE_PRIVATE)
    fun read(context: Context): String = when (preferences(context).getString(KEY, null)) {
        "now" -> "now"
        "next" -> "next"
        else -> "later"
    }
    fun save(context: Context, priority: String) {
        preferences(context).edit().putString(KEY, priority).apply()
    }
}

@Composable
internal fun PendingMessagesSection() {
    val context = LocalContext.current.applicationContext
    var priority by remember(context) { mutableStateOf(PendingMessages.read(context)) }
    SettingsSection(label = stringResource(R.string.settings_pending_messages),
        footer = stringResource(R.string.settings_pending_hint)) {
        RadioList(
            options = listOf(
                RadioOption("now", "Now", stringResource(R.string.settings_pending_now)),
                RadioOption("next", "Next", stringResource(R.string.settings_pending_next)),
                RadioOption("later", "Later", stringResource(R.string.settings_pending_later)),
            ),
            selected = priority,
            onSelect = { PendingMessages.save(context, it); priority = it },
        )
    }
}
