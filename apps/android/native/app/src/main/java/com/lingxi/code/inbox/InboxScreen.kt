package com.lingxi.code.inbox

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.R
import com.lingxi.code.components.UiTags
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.MainDrawerTitle
import com.lingxi.code.tabs.TabLogic
import com.lingxi.code.teams.ConversationListRow
import com.lingxi.code.teams.ConversationPreview
import com.lingxi.code.teams.TeamsWorkspace
import com.lingxi.code.teams.listTimeText
import com.lingxi.code.teams.rememberNowState
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.PersonAvatar
import com.lingxi.code.theme.lingxiOutlinedColors
import com.lingxi.code.theme.rememberReduceMotion
import kotlinx.coroutines.delay
import org.json.JSONObject

/** Keep the list position and filter when switching sections, scoped to one account. */
@Composable
internal fun AccountInboxViewState(uid: String?, visible: Boolean, content: @Composable () -> Unit) {
    key(uid) {
        val holder = androidx.compose.runtime.saveable.rememberSaveableStateHolder()
        if (visible) holder.SaveableStateProvider(uid?.let { "user:" + it } ?: "signed-out", content)
    }
}

@Composable
internal fun InboxScreen(
    controller: InboxController,
    onOpen: (InboxItem) -> Unit,
    requests: Int,
    scrollTop: Int,
    onOpenContacts: () -> Unit,
    onAddFriend: () -> Unit,
    modifier: Modifier = Modifier,
    activeRef: InboxRef? = null,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    InboxScreenContent(state, controller, onOpen, requests, scrollTop, onOpenContacts, onAddFriend, modifier, activeRef)
}

@Composable
internal fun InboxScreenContent(
    state: InboxState,
    controller: InboxController,
    onOpen: (InboxItem) -> Unit,
    /** Requests and invitations waiting on the contacts page. */
    requests: Int,
    /** Increases when the section is tapped again at its root. */
    scrollTop: Int,
    onOpenContacts: () -> Unit,
    onAddFriend: () -> Unit,
    modifier: Modifier = Modifier,
    activeRef: InboxRef? = null,
) {
    var filter by rememberSaveable(state.uid) { mutableStateOf(InboxFilter.All) }
    var archived by rememberSaveable(state.uid) { mutableStateOf(false) }
    var search by rememberSaveable(state.uid) { mutableStateOf("") }
    var searching by rememberSaveable(state.uid) { mutableStateOf(false) }
    var menu by remember(state.uid) { mutableStateOf(false) }
    var settings by remember(state.uid) { mutableStateOf(false) }
    fun closeSearch() { search = ""; searching = false }
    BackHandler(enabled = searching, onBack = ::closeSearch)
    val query = InboxQuery(filter, category = "messages", search = search, archivedOnly = archived)
    val listState = key(filter, archived, query.searchPrefix) { rememberLazyListState() }
    LaunchedEffect(controller, state.uid, filter, archived, query.searchPrefix) {
        if (query.searchPrefix.isNotEmpty()) delay(250)
        if (controller.state.value.uid == state.uid) controller.show(query)
    }
    val reduceMotion = rememberReduceMotion()
    val shownScrollTop = remember { scrollTop }
    LaunchedEffect(scrollTop) { if (scrollTop != shownScrollTop) { if (reduceMotion) listState.scrollToItem(0) else listState.animateScrollToItem(0) } }
    val rows = remember(state.rows, query) { query.listed(state.rows) }

    if (settings && state.uid != null) {
        InboxSettings(state, controller, dismiss = { settings = false })
    }
    Surface(modifier.fillMaxSize().testTag("inbox.root")) {
        Column(Modifier.windowInsetsPadding(WindowInsets.statusBars)) {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                MainDrawerTitle(stringResource(AppTab.Messages.titleRes), Modifier.weight(1f))
                Box {
                    val waiting = if (requests > 0) stringResource(R.string.tabs_badge_unread_fmt, requests) else null
                    val filtered = archived || filter != InboxFilter.All
                    val description = listOfNotNull(
                        waiting?.let { stringResource(R.string.friends_contacts) + " · " + it },
                        if (archived) stringResource(R.string.inbox_archived) else null,
                        when (filter) {
                            InboxFilter.Unread -> stringResource(R.string.inbox_unread)
                            InboxFilter.Attention -> stringResource(R.string.inbox_attention)
                            else -> null
                        },
                    ).joinToString(" · ")
                    IconButton(
                        onClick = { menu = true },
                        modifier = Modifier.semantics { if (description.isNotEmpty()) stateDescription = description },
                    ) {
                        BadgedBox(badge = { if (waiting != null) Badge() }) {
                            Icon(Icons.Outlined.MoreHoriz, stringResource(R.string.inbox_options),
                                tint = if (filtered) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                        }
                    }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        if (!searching) {
                            DropdownMenuItem(text = { Text(stringResource(R.string.inbox_search)) },
                                onClick = { menu = false; searching = true })
                        }
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.friends_contacts)) },
                            modifier = Modifier.testTag(UiTags.FRIENDS_CONTACTS),
                            trailingIcon = if (waiting != null) ({ Text(waiting) }) else null,
                            onClick = { menu = false; onOpenContacts() },
                        )
                        DropdownMenuItem(text = { Text(stringResource(R.string.friends_add)) },
                            onClick = { menu = false; onAddFriend() })
                        HorizontalDivider()
                        for ((candidate, label) in listOf(
                            InboxFilter.All to R.string.inbox_all, InboxFilter.Unread to R.string.inbox_unread,
                            InboxFilter.Attention to R.string.inbox_attention,
                        )) {
                            DropdownMenuItem(
                                text = { Text(stringResource(label)) },
                                trailingIcon = if (filter == candidate) ({ Icon(Icons.Default.Check, null) }) else null,
                                onClick = { filter = candidate; menu = false },
                            )
                        }
                        HorizontalDivider()
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.inbox_archived)) },
                            trailingIcon = if (archived) ({ Icon(Icons.Default.Check, null) }) else null,
                            onClick = { archived = !archived; menu = false },
                        )
                        DropdownMenuItem(text = { Text(stringResource(R.string.inbox_mark_shown_read)) }, enabled = rows.any { it.unread }, onClick = {
                            menu = false
                            val snapshot = rows.filter { it.unread }.map { it to InboxOperation.read(it) }
                            snapshot.forEach { (row, operation) -> controller.mutate(operation, row) }
                        })
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.inbox_mark_all_read)) },
                            enabled = state.uid != null && state.online && state.readBatchReady && !state.readBatchBusy && !state.loading,
                            onClick = { menu = false; controller.markAllRead() },
                        )
                        if (state.uid != null) {
                            DropdownMenuItem(text = { Text(stringResource(R.string.inbox_settings)) },
                                onClick = { menu = false; settings = true })
                        }
                    }
                }
            }
            if (searching) {
                val focus = remember { FocusRequester() }
                OutlinedTextField(
                    value = search, onValueChange = { search = inboxSearchText(it) }, singleLine = true,
                    placeholder = { Text(stringResource(R.string.inbox_search)) },
                    trailingIcon = {
                        IconButton(onClick = ::closeSearch) { Icon(Icons.Outlined.Close, stringResource(R.string.inbox_close_search)) }
                    },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp)
                        .focusRequester(focus).testTag("inbox.search"),
                    colors = lingxiOutlinedColors(),
                )
                LaunchedEffect(focus) { focus.requestFocus() }
            }
            if (state.loading && rows.isNotEmpty()) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (!state.online && state.uid != null && !state.failed && !state.loading && rows.isNotEmpty()) {
                Text(stringResource(R.string.inbox_offline_saved), Modifier.padding(horizontal = 8.dp),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (state.readBatchBusy) Text(
                stringResource(R.string.inbox_read_batch_running), Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                style = MaterialTheme.typography.labelMedium,
            )
            if (state.failed || state.writeError != null || state.rejected) {
                Row(Modifier.fillMaxWidth().padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        stringResource(when {
                            state.writeError == "capacity" -> R.string.inbox_outbox_full
                            state.writeError == "batchMissing" -> R.string.inbox_read_batch_missing
                            state.writeError == "preferenceConflict" -> R.string.inbox_preference_conflict
                            state.writeError != null -> R.string.inbox_write_failed
                            state.rejected -> R.string.inbox_changes_rejected
                            state.cached -> R.string.inbox_offline_saved
                            else -> R.string.inbox_load_failed
                        }),
                        Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error,
                    )
                    TextButton(onClick = if (state.rejected) controller::clearRejected else controller::retry) {
                        Text(stringResource(if (state.rejected) R.string.inbox_dismiss else R.string.common_retry))
                    }
                }
            }
            val pinnedCount = remember(rows, query.searchPrefix) { query.pinnedCount(rows) }
            val now = rememberNowState(60_000L)
            LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("inbox.rows")) {
                fun conversations(start: Int, end: Int) {
                    items(end - start, key = { rows[start + it].key }, contentType = { "conversation" }) { offset ->
                        val index = start + offset
                        val row = rows[index]
                        val draft = state.uid?.let { TeamsWorkspace.inboxDraftPreview(controller, it, row.ref) }
                        InboxRow(
                            row, now.value, draft, active = activeRef == row.ref, divider = index + 1 < end,
                            onOpen = { onOpen(row) }, onMutation = { controller.mutate(it, row) },
                            onMoveUp = if (index in 1 until pinnedCount) ({ controller.movePin(row, -1) }) else null,
                            onMoveDown = if (index + 1 < pinnedCount) ({ controller.movePin(row, 1) }) else null,
                        )
                    }
                }
                if (pinnedCount > 0) {
                    item("inbox.pinned") { InboxHeading(stringResource(R.string.inbox_pinned)) }
                    conversations(0, pinnedCount)
                    if (pinnedCount < rows.size) item("inbox.recent") { InboxHeading(stringResource(R.string.inbox_recent)) }
                }
                conversations(pinnedCount, rows.size)
                if (state.hasMore) {
                    item("load-more") {
                        TextButton(onClick = controller::nextPage, enabled = !state.loading, modifier = Modifier.fillMaxWidth()) {
                            Text(stringResource(if (query.searchPrefix.isNotEmpty()) R.string.inbox_search_more else R.string.inbox_more))
                        }
                    }
                } else if (rows.isEmpty() && !state.failed && state.writeError == null && !state.rejected && !state.readBatchBusy) {
                    item("empty") {
                        val label = when {
                            state.loading -> R.string.inbox_loading
                            state.uid != null && !state.online -> R.string.remote_offline
                            query.searchPrefix.isNotEmpty() || filter != InboxFilter.All -> R.string.inbox_no_matches
                            archived -> R.string.inbox_empty_archived
                            else -> R.string.inbox_empty
                        }
                        Text(stringResource(label), Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 32.dp),
                            textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
    }
}

@Composable
private fun InboxHeading(text: String) {
    Text(text, Modifier.padding(horizontal = 8.dp, vertical = 4.dp).semantics { heading() },
        style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun InboxSettings(state: InboxState, controller: InboxController, dismiss: () -> Unit) {
    androidx.compose.material3.AlertDialog(
        onDismissRequest = dismiss, title = { Text(stringResource(R.string.inbox_settings)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                InboxSetting(R.string.inbox_sync_assistant, R.string.inbox_sync_assistant_footer, state.syncAssistant, controller::setAssistantSync)
                InboxSetting(R.string.inbox_receipts, R.string.inbox_receipts_footer, state.dmReceipts, controller::setReceipts)
            }
        },
        confirmButton = { TextButton(onClick = dismiss) { Text(stringResource(R.string.common_done)) } },
    )
}

@Composable
private fun InboxSetting(label: Int, detail: Int, value: Boolean, change: (Boolean) -> Unit) {
    Column {
        Row(Modifier.fillMaxWidth().toggleable(value, role = Role.Switch, onValueChange = change), verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(label), Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            Switch(value, onCheckedChange = null)
        }
        Text(stringResource(detail), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun InboxRow(
    row: InboxItem, now: Long, draft: String?, active: Boolean, divider: Boolean,
    onOpen: () -> Unit,
    onMutation: (InboxOperation) -> Unit,
    onMoveUp: (() -> Unit)?,
    onMoveDown: (() -> Unit)?,
) {
    var menu by remember(row.ref) { mutableStateOf(false) }
    val category = stringResource(R.string.friends_title)
    val title = row.title.ifBlank { category }
    val source = row.context.trim()
    val status = when {
        row.state == "waiting_for_approval" || row.attentionKind == "approval" -> R.string.inbox_approval
        row.state == "waiting_for_input" || row.attentionKind == "input" -> R.string.inbox_input
        row.state == "failed" || row.attentionKind == "failure" -> R.string.inbox_failure
        row.offline -> R.string.remote_offline
        row.state == "running" -> R.string.chat_agent_group_running
        else -> null
    }
    val message = when {
        draft != null -> stringResource(R.string.inbox_draft_fmt, draft)
        row.previewRecalled -> stringResource(R.string.teams_message_recalled)
        else -> row.preview.trim()
    }
    val excerpt = listOfNotNull(status?.let { stringResource(it) }, message.takeIf { it.isNotEmpty() }).joinToString(" · ")
    val byline = source.takeIf { it.isNotEmpty() && it != title.trim() && excerpt.isNotEmpty() }
    val preview = ConversationPreview(excerpt.ifBlank { source.ifBlank { category } }, byline)
    val context = listOfNotNull(source.ifBlank { category }, if (row.notificationMode == "none") stringResource(R.string.inbox_muted) else null)
        .filter { it != title && it != byline && it != preview.text }.joinToString(" · ")
    val options = stringResource(R.string.inbox_conversation_options)
    Box {
        ConversationListRow(
            title, preview, listTimeText(row.lastActivityAt.takeIf { it > 0 }, now), row.unreadBadge,
            modifier = Modifier
                .background(if (active) MaterialTheme.colorScheme.primary.copy(alpha = 0.12f) else Color.Transparent, LXRadius.field)
                .combinedClickable(onClick = onOpen, onLongClickLabel = options, onLongClick = { menu = true })
                .semantics {
                    if (context.isNotEmpty()) stateDescription = context
                    if (active) selected = true
                }.testTag("inbox.row.${row.key}"),
            compact = true, divider = divider, attention = status != null && status != R.string.chat_agent_group_running,
            badges = if (row.mentionCount > 0 || row.pendingActionCount > 0) ({
                InboxCount("@", row.mentionCount, R.string.inbox_mentions_fmt)
                InboxCount("!", row.pendingActionCount, R.string.inbox_pending_fmt)
            }) else null,
        ) { size -> PersonAvatar(row.peerUid ?: row.ref.conversationId, title, size) }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            fun change(operation: InboxOperation) { menu = false; onMutation(operation) }
            fun preference(key: String, value: Any) = change(InboxOperation.preferences(row, JSONObject().put(key, value)))
            if (row.unread || row.attention) {
                DropdownMenuItem(text = { Text(stringResource(R.string.inbox_mark_read)) }, onClick = { change(InboxOperation.read(row)) })
            }
            if (!row.unread) {
                DropdownMenuItem(text = { Text(stringResource(R.string.inbox_mark_unread)) }, onClick = { change(InboxOperation.unread(row)) })
            }
            DropdownMenuItem(text = { Text(stringResource(if (row.pinOrder == null) R.string.inbox_pin else R.string.inbox_unpin)) },
                onClick = { preference("pinOrder", if (row.pinOrder == null) System.currentTimeMillis() else JSONObject.NULL) })
            onMoveUp?.let { move -> DropdownMenuItem(text = { Text(stringResource(R.string.inbox_pin_move_up)) }, onClick = { menu = false; move() }) }
            onMoveDown?.let { move -> DropdownMenuItem(text = { Text(stringResource(R.string.inbox_pin_move_down)) }, onClick = { menu = false; move() }) }
            DropdownMenuItem(text = { Text(stringResource(if (row.archived) R.string.inbox_unarchive else R.string.inbox_archive)) },
                onClick = { preference("archived", !row.archived) })
            HorizontalDivider()
            val muted = row.notificationMode == "none"
            val currentMode = if (muted) row.restoredNotificationMode else row.notificationMode
            for ((mode, label) in listOf("all" to R.string.inbox_notifications_all, "mentions" to R.string.inbox_notifications_mentions)) {
                DropdownMenuItem(text = { Text(stringResource(label)) }, enabled = !muted,
                    trailingIcon = if (currentMode == mode) ({ Icon(Icons.Default.Check, null) }) else null,
                    onClick = { preference("notificationMode", mode) })
            }
            DropdownMenuItem(text = { Text(stringResource(if (muted) R.string.inbox_unmute else R.string.inbox_mute)) },
                onClick = { preference("notificationMode", if (muted) row.restoredNotificationMode else "none") })
        }
    }
}

@Composable
private fun InboxCount(prefix: String, count: Int, label: Int) {
    val number = TabLogic.tabBadgeText(count) ?: return
    val description = stringResource(label, count)
    Text(prefix + number, style = MaterialTheme.typography.labelSmall, maxLines = 1, modifier = Modifier
        .background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.09f), RoundedCornerShape(4.dp))
        .padding(horizontal = 3.dp).clearAndSetSemantics { contentDescription = description })
}

@Composable
internal fun InboxAlertStatus(
    controller: InboxController,
    presentation: InboxAlertPresentation,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val alert = presentation.alert
    var placed by remember(presentation) { mutableStateOf(false) }
    LaunchedEffect(controller, presentation, placed) {
        val remaining = alert.expiresAt - System.currentTimeMillis()
        if (remaining > 0) {
            if (placed) controller.confirmAlertDisplayed(presentation)
            delay(if (placed) minOf(5_000L, remaining) else remaining)
        }
        controller.dismissAlert(presentation)
    }
    if (alert.expiresAt <= System.currentTimeMillis()) return
    val label = stringResource(notificationKindLabel(alert.kind))
    Snackbar(
        modifier = modifier.testTag("inbox.alert.${presentation.disposition.name.lowercase()}")
            .onGloballyPositioned { coordinates ->
                if (coordinates.isAttached && !coordinates.boundsInWindow().isEmpty) placed = true
            },
        action = {
            TextButton(onClick = {
                controller.dismissAlert(presentation)
                onOpen(alert.event)
            }) { Text(stringResource(R.string.notifications_title)) }
        },
    ) {
        Text(if (presentation.disposition == InboxAlertDisposition.Inline || alert.title.isBlank()) label else "${alert.title} · $label")
    }
}

@Composable
internal fun InboxNoticeDialog(
    preview: InboxNoticePreview?,
    loading: Boolean,
    onDismiss: () -> Unit,
    onOpen: (InboxNoticePreview) -> Unit,
) {
    androidx.compose.material3.AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(preview?.row?.title?.takeIf(String::isNotBlank) ?: stringResource(R.string.inbox_notification_title)) },
        text = {
            when {
                loading -> LinearProgressIndicator(Modifier.fillMaxWidth())
                preview == null -> Text(stringResource(R.string.inbox_notice_unavailable))
                preview.messages.none(String::isNotBlank) -> Text(stringResource(R.string.inbox_notification_body))
                else -> Column(
                    Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    preview.messages.filter(String::isNotBlank).forEach { Text(it) }
                }
            }
        },
        confirmButton = {
            if (preview != null) TextButton(onClick = { onOpen(preview) }) { Text(stringResource(R.string.inbox_open_conversation)) }
            else TextButton(onClick = onDismiss) { Text(stringResource(R.string.inbox_dismiss)) }
        },
        dismissButton = { if (preview != null) TextButton(onClick = onDismiss) { Text(stringResource(R.string.inbox_dismiss)) } },
    )
}
