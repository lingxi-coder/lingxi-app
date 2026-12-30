package com.lingxi.code.inbox

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
import androidx.compose.material.icons.automirrored.outlined.Reply
import androidx.compose.material.icons.outlined.AlternateEmail
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.MailOutline
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.materialIcon
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.MainDrawerTitle
import com.lingxi.code.teams.TeamsMessageState
import com.lingxi.code.teams.listTimeText
import com.lingxi.code.teams.rememberNowState
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.rememberReduceMotion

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
    Surface(modifier.fillMaxSize().testTag("notifications.root")) {
        Column(Modifier.windowInsetsPadding(WindowInsets.statusBars)) {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                MainDrawerTitle(stringResource(AppTab.Notifications.titleRes), Modifier.weight(1f))
                NotificationsSettingsButton(onSettings)
            }
            key(notifications) { NotificationsContent(state, onOpen, notifications::more, notifications::retryStorage) }
        }
    }
}

@Composable
internal fun NotificationsContent(
    state: NotificationSnapshot,
    onOpen: (String) -> Unit,
    onMore: () -> Unit,
    retryStorage: () -> Unit,
) {
    val identities = remember { NotificationGroupIdentities() }
    val groups = remember(state.entries) { identities.assign(groupNotifications(state.entries)) }
    var expanded by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val expandedKeys = remember(expanded) { expanded.toSet() }
    if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (state.storageFailed) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Outlined.ErrorOutline, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.error)
            Text(stringResource(R.string.teams_messages_storage_error), Modifier.weight(1f).padding(horizontal = 8.dp),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
            TextButton(onClick = retryStorage) { Text(stringResource(R.string.common_retry)) }
        }
    }
    if (state.offline) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Outlined.WifiOff, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(stringResource(R.string.chat_offline), Modifier.padding(start = 8.dp),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    if (groups.isEmpty() && !state.pendingPage) {
        if (!state.loading && !state.offline && !state.storageFailed) {
            TeamsMessageState(stringResource(R.string.notifications_empty), icon = LXIconName.Bell.materialIcon)
        }
        return
    }
    val now = rememberNowState(60_000L)
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val stacked = maxWidth < 340.dp || LocalDensity.current.fontScale >= 1.3f
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 12.dp)) {
            groups.forEach { (key, group) ->
                val first = group.first()
                if (group.size == 1) {
                    item(key = first.id) {
                        NotificationRow(first, now.value, stacked, onClick = { onOpen(first.id) })
                    }
                } else {
                    val open = key in expandedKeys
                    item(key = "group:$key") {
                        NotificationRow(first, now.value, stacked, group = group, expanded = open) {
                            expanded = if (open) expanded - key else expanded + key
                        }
                    }
                    if (open) items(group, key = { it.id }) { entry ->
                        NotificationRow(entry, now.value, stacked, nested = true) { onOpen(entry.id) }
                    }
                }
            }
            if (state.pendingPage) item("more") {
                TextButton(onClick = onMore, enabled = !state.loading, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(R.string.notifications_more))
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
private fun notificationMetadata(entry: NotificationEntry, groupSize: Int?): String {
    val result = when (entry.result) {
        "accepted" -> stringResource(R.string.notifications_accepted)
        "approved" -> stringResource(R.string.notifications_approved)
        "declined" -> stringResource(R.string.notifications_declined)
        "processed" -> stringResource(R.string.notifications_processed)
        "unavailable" -> stringResource(R.string.notifications_unavailable)
        else -> ""
    }
    val kind = when {
        groupSize != null -> stringResource(R.string.notifications_messages_fmt, groupSize)
        result.isNotEmpty() && entry.kind == "approval" -> stringResource(R.string.teams_approval_tag)
        result.isNotEmpty() && entry.kind == "input" -> stringResource(R.string.services_question)
        else -> stringResource(notificationKindLabel(entry.kind))
    }
    return listOf(entry.sourceLabel, kind, result).filter(String::isNotBlank).joinToString(" · ")
}

@Composable
private fun NotificationRow(
    entry: NotificationEntry,
    now: Long,
    stacked: Boolean,
    group: List<NotificationEntry>? = null,
    expanded: Boolean = false,
    nested: Boolean = false,
    onClick: () -> Unit,
) {
    val unread = if (group == null) !entry.seen else remember(group) { group.any { !it.seen } }
    val action = if (group == null) null else stringResource(if (expanded) R.string.teams_section_collapse else R.string.teams_section_expand)
    val description = listOfNotNull(
        if (group != null) stringResource(if (expanded) R.string.teams_section_expanded else R.string.teams_section_collapsed) else null,
        if (unread) stringResource(R.string.notifications_unseen) else null,
    ).joinToString(", ")
    val inset = if (nested) 36.dp else 16.dp
    val size = if (nested) 30.dp else 36.dp
    val gap = 12.dp
    val palette = LingXiTheme.palette
    val time = listTimeText(entry.lastActivityAt, now)
    Column {
        Row(
            Modifier.fillMaxWidth().testTag(if (group != null) "notifications.group" else "notifications.entry." + entry.id)
                .clickable(onClickLabel = action, role = Role.Button, onClick = onClick)
                .semantics { if (description.isNotEmpty()) stateDescription = description }
                .heightIn(min = 64.dp).padding(start = inset, end = 16.dp, top = 12.dp, bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            NotificationIcon(entry, size, unread)
            Column(Modifier.weight(1f).padding(start = gap), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(entry.title.ifBlank { stringResource(R.string.inbox_notification_title) },
                        Modifier.weight(1f).alignByBaseline(), style = MaterialTheme.typography.bodyLarge,
                        fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = if (stacked) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
                    if (!stacked) Text(time, Modifier.alignByBaseline(), style = MaterialTheme.typography.labelSmall, color = palette.text3)
                }
                Text(notificationMetadata(entry, group?.size), style = MaterialTheme.typography.bodySmall, color = palette.text2)
                if (stacked) Text(time, style = MaterialTheme.typography.labelSmall, color = palette.text3)
            }
            if (group != null) {
                val openAngle = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -90f else 90f
                val angle by animateFloatAsState(if (expanded) openAngle else 0f,
                    animationSpec = if (rememberReduceMotion()) snap() else spring(stiffness = 500f),
                    label = "Notification disclosure")
                LXIcon(LXIconName.ChevronR, Modifier.padding(start = 6.dp).graphicsLayer { rotationZ = angle },
                    size = 18.dp, color = palette.text3)
            }
        }
        HorizontalDivider(Modifier.padding(start = inset + size + gap, end = 16.dp), thickness = Dp.Hairline, color = palette.border)
    }
}

@Composable
private fun NotificationIcon(entry: NotificationEntry, size: Dp, unread: Boolean) {
    val palette = LingXiTheme.palette
    val tint = when (entry.result) {
        "accepted", "approved" -> palette.ok
        "processed", "declined", "unavailable" -> palette.text3
        else -> when (entry.kind) {
            "failure" -> palette.danger
            "completion" -> palette.ok
            "approval", "input" -> palette.statusTesting
            else -> palette.accent
        }
    }
    val icon = when (entry.kind) {
        "invite" -> Icons.Outlined.PersonAdd
        "mention" -> Icons.Outlined.AlternateEmail
        "reply" -> Icons.AutoMirrored.Outlined.Reply
        "dm" -> Icons.Outlined.MailOutline
        "approval" -> Icons.Outlined.VerifiedUser
        "input" -> Icons.AutoMirrored.Outlined.HelpOutline
        "failure" -> Icons.Outlined.ErrorOutline
        "completion" -> LXIconName.Check.materialIcon
        else -> LXIconName.Message.materialIcon
    }
    Box(Modifier.size(size).background(tint.copy(alpha = 0.11f), CircleShape), contentAlignment = Alignment.Center) {
        Icon(icon, null, Modifier.size(size * 0.55f), tint = tint)
        if (unread) Spacer(Modifier.align(Alignment.TopEnd).size(11.dp).background(palette.windowBg, CircleShape)
            .padding(1.5.dp).background(palette.accent, CircleShape))
    }
}
