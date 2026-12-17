package com.lingxi.code.inbox

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.MainDrawerTitle

@Composable
internal fun NotificationsSettingsButton(open: () -> Unit) {
    val label = stringResource(R.string.settings_title_main)
    IconButton(onClick = open, modifier = Modifier.testTag("settings.gear").semantics { contentDescription = label }) {
        LXIcon(LXIconName.Cog, color = LocalContentColor.current)
    }
}

@Composable
internal fun NotificationsScreen(
    notifications: NotificationsModel,
    onOpen: (String) -> Unit,
    onSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by notifications.state.collectAsStateWithLifecycle()
    DisposableEffect(notifications) {
        notifications.show(true)
        onDispose { notifications.show(false) }
    }
    val identities = remember(notifications) { NotificationGroupIdentities() }
    val groups = remember(state.entries) { identities.assign(groupNotifications(state.entries)) }
    var expanded by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val expandedKeys = remember(expanded) { expanded.toSet() }
    Surface(modifier.fillMaxSize().testTag("notifications.root")) {
        Column(Modifier.windowInsetsPadding(WindowInsets.statusBars)) {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                MainDrawerTitle(stringResource(AppTab.Notifications.titleRes), Modifier.weight(1f))
                NotificationsSettingsButton(onSettings)
            }
            if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (state.storageFailed) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.teams_messages_storage_error), Modifier.weight(1f))
                    TextButton(onClick = notifications::retryStorage) { Text(stringResource(R.string.common_retry)) }
                }
            }
            if (state.offline) Text(stringResource(R.string.chat_offline), Modifier.padding(16.dp))
            if (!state.loading && state.entries.isEmpty() && !state.offline && !state.storageFailed)
                Text(stringResource(R.string.notifications_empty), Modifier.padding(16.dp))
            LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(horizontal = 12.dp)) {
                groups.forEach { (key, group) ->
                    if (group.size == 1) item(key = group.first().id) { NotificationRow(group.first(), onOpen) }
                    else {
                        val open = key in expandedKeys
                        item(key = "group:$key") {
                            ListItem(
                                headlineContent = { Text(group.first().title) },
                                supportingContent = { Text(stringResource(R.string.notifications_messages_fmt, group.size)) },
                                trailingContent = { Text(if (open) "−" else "+") },
                                modifier = Modifier.clickable {
                                    expanded = if (open) expanded - key else expanded + key
                                }.testTag("notifications.group"),
                            )
                        }
                        if (open) items(group, key = { it.id }) {
                            NotificationRow(it, onOpen, Modifier.padding(start = 16.dp))
                        }
                    }
                }
                if (state.pendingPage) item {
                    TextButton(onClick = notifications::more, enabled = !state.loading) {
                        Text(stringResource(R.string.notifications_more))
                    }
                }
            }
        }
    }
}

internal fun notificationKindLabel(kind: String): Int = when (kind) {
    "invite" -> R.string.notifications_invite
    "mention" -> R.string.notifications_mention
    "reply" -> R.string.notifications_reply
    "dm" -> R.string.notifications_dm
    "approval" -> R.string.notifications_approval
    "input" -> R.string.notifications_input
    "completion" -> R.string.notifications_completion
    "failure" -> R.string.notifications_failure
    else -> R.string.notifications_message
}

@Composable
private fun NotificationRow(entry: NotificationEntry, onOpen: (String) -> Unit, modifier: Modifier = Modifier) {
    val kind = stringResource(notificationKindLabel(entry.kind))
    val result = when (entry.result) {
        "accepted" -> stringResource(R.string.notifications_accepted)
        "approved" -> stringResource(R.string.notifications_approved)
        "declined" -> stringResource(R.string.notifications_declined)
        "processed" -> stringResource(R.string.notifications_processed)
        "unavailable" -> stringResource(R.string.notifications_unavailable)
        else -> ""
    }
    ListItem(
        headlineContent = { Text(entry.title.ifBlank { stringResource(R.string.inbox_notification_title) }) },
        supportingContent = { Text(listOf(entry.sourceLabel, kind, result).filter(String::isNotBlank).joinToString(" · ")) },
        trailingContent = {
            if (!entry.seen) Badge { Text(stringResource(R.string.notifications_unseen_count, 1)) }
        },
        modifier = modifier.clickable { onOpen(entry.id) }.testTag("notifications.entry." + entry.id),
    )
}
