package com.lingxi.code.conversation

import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.model.SessionMode

internal enum class ConversationSummaryCategory(val title: Int, val empty: Int, val icon: LXIconName) {
    Changes(R.string.chat_summary_changes, R.string.chat_summary_changes_empty, LXIconName.Edit),
    Tools(R.string.chat_summary_tools, R.string.chat_summary_tools_empty, LXIconName.AppBuilder),
    Agents(R.string.chat_summary_agents, R.string.chat_summary_agents_empty, LXIconName.Branch),
    Resources(R.string.chat_summary_resources, R.string.chat_summary_resources_empty, LXIconName.Paperclip),
    Plan(R.string.chat_summary_plan, R.string.chat_summary_plan_empty, LXIconName.ListChecks),
}

@Immutable
data class TurnFileChange(val path: String, val diffs: List<StructuredDiffUi>) {
    val additions = diffs.sumOf { it.additions.toLong() }
    val removals = diffs.sumOf { it.removals.toLong() }
}

/** Mirror Desktop's confirmed edits, preserving dispatch order and every patch. */
internal fun collectTurnFileChanges(calls: List<ToolCallUi>): List<TurnFileChange> {
    val files = linkedMapOf<String, MutableList<StructuredDiffUi>>()
    for (call in calls) {
        if (call.status != AgentToolStatus.Completed) continue
        val diff = call.display?.diff ?: continue
        val path = diff.filePath?.trim()?.takeIf { it.isNotEmpty() } ?: continue
        if (diff.additions == 0 && diff.removals == 0) continue
        files.getOrPut(path) { mutableListOf() }.add(diff)
    }
    return files.map { (path, diffs) -> TurnFileChange(path, diffs) }
}

/** Run traces and restored transcript rows are two views of the same turn.
 * Preserve repeated provider IDs across turns and do not lose unmatched tools. */
internal fun summaryToolTurns(state: ChatState): List<List<ToolCallUi>> = buildList {
    val projection = TranscriptToolProjection(state)
    var turn = mutableListOf<ToolCallUi>()
    fun flush() {
        if (turn.isNotEmpty()) add(turn)
        turn = mutableListOf()
    }
    for (message in state.messages) {
        if (message.beginsTurn()) flush()
        val calls = projection.blocks(message).mapNotNull { (it as? MessageContent.Tool)?.call }
        turn.addAll(calls)
        state.agentRunsByMessageId[message.id]?.let { run ->
            val present = calls.mapTo(mutableSetOf()) { it.id }
            run.tools.forEach { if (present.add(it.id)) turn.add(it.toToolCall()) }
            if (run.outcome != AgentRunOutcome.Finished) flush()
        }
    }
    val tail = linkedMapOf<String, ToolCallUi>()
    state.streamingMessage?.blocks?.forEach { if (it is MessageContent.Tool) tail[it.call.id] = it.call }
    for (tool in projection.unplacedTools()) {
        val call = tool.toToolCall()
        tail[tool.id] = tail[tool.id]?.let { call.mergeSnapshotTool(it) } ?: call
    }
    turn.addAll(tail.values)
    flush()
}

@Composable
internal fun TurnFileChangesView(changes: List<TurnFileChange>, expanded: Boolean, onToggle: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).clickable(onClick = onToggle),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        LXIcon(LXIconName.Edit, size = 16.dp)
        Text(stringResource(R.string.chat_tool_group_update_done) + " · " + changes.size,
            modifier = Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
        Text("+${changes.sumOf { it.additions }}  −${changes.sumOf { it.removals }}", style = MaterialTheme.typography.labelLarge)
        LXIcon(if (expanded) LXIconName.Chevron else LXIconName.ChevronR, size = 12.dp,
            contentDescription = stringResource(if (expanded) R.string.chat_run_collapse else R.string.chat_run_expand))
    }
    if (expanded) changes.forEach { FileChangeReview(it) }
}

@Composable
private fun FileChangeReview(change: TurnFileChange) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (change.diffs.size > 1) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FileTypeIcon(change.path)
                Text("${change.path}  +${change.additions}  −${change.removals}", style = MaterialTheme.typography.labelLarge)
            }
        }
        change.diffs.forEach { DiffView(it) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ConversationSummaryMenu(
    state: ChatState,
    onToggleToolCall: (String) -> Unit = {},
    onOpenFiles: (() -> Unit)? = null,
    onOpenComputerUseSettings: (() -> Unit)? = null,
    turnFileRecovery: TurnFileRecovery? = null,
    onOpenSideChats: (() -> Unit)? = null,
    onOpenSettings: (() -> Unit)? = null,
    onSwitchSpace: ((SessionMode) -> Unit)? = null,
    onContinueInOtherMode: (() -> Unit)? = null,
) {
    var expanded by remember(state.session.id) { mutableStateOf(false) }
    var selected by rememberSaveable(state.session.id) { mutableStateOf<ConversationSummaryCategory?>(null) }
    val detail = LocalConversationDetail.current
    Box {
        IconButton(onClick = { expanded = true }, modifier = Modifier.testTag("conversation.more")) {
            Icon(Icons.Outlined.MoreVert, contentDescription = stringResource(R.string.chat_summary_more))
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            @Composable
            fun entry(label: Int, icon: LXIconName, tag: String, action: () -> Unit) {
                DropdownMenuItem(
                    text = { Text(stringResource(label)) },
                    leadingIcon = { LXIcon(icon) },
                    modifier = Modifier.testTag(tag),
                    onClick = { expanded = false; action() },
                )
            }
            onOpenSideChats?.let { entry(R.string.side_chats_title, LXIconName.SideChat, "conversation.side-chats", it) }
            if (state.sessionMode != null) {
                val target = if (state.sessionMode == SessionMode.Chat) SessionMode.Code else SessionMode.Chat
                if (onSwitchSpace != null) DropdownMenuItem(
                    text = { Text(stringResource(R.string.session_switch_space_fmt, sessionModeLabel(target))) },
                    leadingIcon = { LXIcon(if (target == SessionMode.Chat) LXIconName.Message else LXIconName.Terminal) },
                    modifier = Modifier.testTag("conversation.switch-to.${target.wireValue}"),
                    onClick = { expanded = false; onSwitchSpace(target) },
                )
                if (onContinueInOtherMode != null) DropdownMenuItem(
                    text = { Text(stringResource(R.string.drawer_session_continue_in, sessionModeLabel(target))) },
                    leadingIcon = { LXIcon(LXIconName.Share) },
                    modifier = Modifier.testTag("conversation.continue-in.${target.wireValue}"),
                    onClick = { expanded = false; onContinueInOtherMode() },
                )
            }
            onOpenFiles?.let { entry(R.string.files_files, LXIconName.Folder, "conversation.files", it) }
            if (onOpenSideChats != null || onOpenFiles != null || onSwitchSpace != null || onContinueInOtherMode != null) HorizontalDivider()
            ConversationSummaryCategory.entries.forEach { category ->
                entry(category.title, category.icon, "conversation.summary.${category.name}") { selected = category }
            }
            if (onOpenComputerUseSettings != null || onOpenSettings != null) HorizontalDivider()
            onOpenComputerUseSettings?.let {
                entry(R.string.settings_title_computer_use, LXIconName.Computer, "conversation.computer-use", it)
            }
            onOpenSettings?.let { entry(R.string.settings_title_main, LXIconName.Cog, "settings.gear", it) }
        }
    }
    selected?.let { category ->
        val turns = remember(state) { summaryToolTurns(state) }
        val calls = remember(turns) { turns.flatten() }
        val restore = if (category == ConversationSummaryCategory.Changes && turnFileRecovery != null &&
            state.sessionReady && !state.streaming && !state.sessionTransitioning && !state.cancellationInFlight) {
            key(state.session.id, turnFileRecovery) { rememberTurnFileRestore(state.session.id, turnFileRecovery) }
        } else null
        val host = LocalAppCardHost.current
        val appLinks = remember(host) {
            host?.let { LocalAppCardLinks(open = { id -> selected = null; it.open(id) },
                exists = it.exists, generation = it.generation) }
        }
        ModalBottomSheet(onDismissRequest = { selected = null },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
            LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false)
                .testTag("conversation.summary-sheet.${category.name}"),
                contentPadding = PaddingValues(start = 18.dp, end = 18.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                item {
                    Row(Modifier.fillMaxWidth()) {
                        Column(Modifier.weight(1f)) {
                            Text(stringResource(category.title), style = MaterialTheme.typography.titleLarge)
                            Text(state.session.title, style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        IconButton(onClick = { selected = null }, modifier = Modifier.testTag("conversation.summary.close")) {
                            LXIcon(LXIconName.X, contentDescription = stringResource(R.string.common_close))
                        }
                    }
                }
                when (category) {
                    ConversationSummaryCategory.Changes -> {
                        val changes = turns.flatMap(::collectTurnFileChanges)
                        val entries = restore?.batch?.entries.orEmpty()
                        if (restore != null && (entries.isNotEmpty() || restore.error != null)) {
                            item {
                                Column {
                                    Text(stringResource(R.string.chat_turn_files_title), style = MaterialTheme.typography.titleMedium)
                                    restore.error?.let { error ->
                                        Text(stringResource(error), color = MaterialTheme.colorScheme.error)
                                        TextButton(onClick = restore.retry, enabled = !restore.busy) {
                                            Text(stringResource(R.string.common_retry))
                                        }
                                    }
                                }
                            }
                            itemsIndexed(entries, key = { _, entry -> "restore:" + entry.token }) { index, entry ->
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text("#" + (entries.size - index) + "  " + entry.files.joinToString(", "),
                                        Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                                        maxLines = 3, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                                    if (entry.canApply) {
                                        TextButton(onClick = { restore.select(entry) }, enabled = !restore.busy,
                                            modifier = Modifier.testTag("conversation.turn-files." + entry.action)) {
                                            Text(stringResource(entry.actionLabel))
                                        }
                                    } else Text(stringResource(R.string.chat_turn_files_partial),
                                        Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                                }
                            }
                        } else if (changes.isEmpty() && restore?.busy != true) item { SummaryEmpty(category) }
                        if (restore?.busy == true) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                        items(changes) { FileChangeReview(it) }
                    }
                    ConversationSummaryCategory.Tools -> {
                        if (calls.isEmpty()) item { SummaryEmpty(category) }
                        itemsIndexed(calls, key = { index, call -> "tool:$index:${call.id}" }) { index, call ->
                            var open by rememberSaveable(index, call.id) { mutableStateOf(false) }
                            CompositionLocalProvider(LocalConversationDetail provides null, LocalAppCardHost provides appLinks) {
                                ToolCallView(call, open, { open = !open })
                            }
                        }
                    }
                    ConversationSummaryCategory.Agents -> {
                        val agentRun = agentRunForBottomPanel(state)
                        if (state.sessionAgents.isEmpty() && state.backgroundTasks.isEmpty() && agentRun == null) {
                            item { SummaryEmpty(category) }
                        } else {
                            item {
                                CompositionLocalProvider(LocalConversationDetail provides { key ->
                                    selected = null
                                    detail?.invoke(key)
                                }) {
                                    ExecutionStatusPanel(
                                        tasks = state.backgroundTasks.values.toList(),
                                        agents = state.sessionAgents,
                                        planTasks = emptyList(),
                                        planExpanded = false,
                                        onTogglePlan = {},
                                        agentRun = agentRun,
                                        expandedToolCalls = state.expandedToolCalls,
                                        onToggleToolCall = onToggleToolCall,
                                    )
                                }
                            }
                        }
                    }
                    ConversationSummaryCategory.Resources -> {
                        val attachments = state.messages.filter { it.images.isNotEmpty() || it.remoteImages.isNotEmpty() }
                        val apps = latestPublishedApps(calls)
                        val visuals = state.messages.flatMap { it.blocks }.filterIsInstance<MessageContent.Visualization>()
                        if (attachments.isEmpty() && apps.isEmpty() && visuals.isEmpty() && state.workspaceAttachments.isEmpty()) {
                            item { SummaryEmpty(category) }
                        }
                        items(state.workspaceAttachments.toList(), key = { "file:" + it }) { path ->
                            // This is a display path, never an intent, hyperlink or filesystem handle.
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                FileTypeIcon(path)
                                Text(path, style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                        items(attachments, key = { "attachment:" + it.id }) {
                            val host = LocalToolImageHost.current
                            MessageBubble(it.copy(text = "", blocks = emptyList()),
                                remoteImageCacheKey = host.key, loadRemoteImage = host.load)
                        }
                        items(apps, key = { "app:" + it.id }) { app ->
                            CompositionLocalProvider(LocalAppCardHost provides appLinks) { LocalAppCard(app) }
                        }
                        items(visuals) { visualization ->
                            VisualizationCard(visualization.status, visualization.reference)
                        }
                    }
                    ConversationSummaryCategory.Plan -> {
                        val documents = calls.mapNotNull { it.planMarkdown }.distinct()
                        if (state.planTasks.isEmpty() && documents.isEmpty()) item { SummaryEmpty(category) }
                        item { PlanTasksPanel(state.planTasks, true, {}) }
                        items(documents) { AIText(it) }
                    }
                }
            }
        }
    }
}

@Composable
private fun SummaryEmpty(category: ConversationSummaryCategory) {
    Text(stringResource(category.empty), style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 24.dp))
}


private val TurnFileEntry.actionLabel: Int
    get() = if (action == "undo") R.string.chat_turn_files_undo else R.string.chat_turn_files_redo

private class TurnFileRestore(
    val batch: TurnFileBatch?,
    val busy: Boolean,
    val error: Int?,
    val select: (TurnFileEntry) -> Unit,
    val retry: () -> Unit,
)

@Composable
private fun rememberTurnFileRestore(session: String, recovery: TurnFileRecovery): TurnFileRestore {
    var batch by remember { mutableStateOf<TurnFileBatch?>(null) }
    var selected by remember { mutableStateOf<TurnFileEntry?>(null) }
    var busy by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<Int?>(null) }
    var refresh by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(refresh) {
        busy = true
        batch = try {
            recovery.load(session)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            error = R.string.chat_turn_files_unavailable
            null
        } finally {
            busy = false
        }
    }
    val current = batch
    val entry = selected
    if (current != null && entry != null && !busy && entry in current.entries && entry.canApply) {
        AlertDialog(
            onDismissRequest = { selected = null },
            title = { Text(stringResource(entry.actionLabel)) },
            text = { Text(entry.files.joinToString("\n"), Modifier.verticalScroll(rememberScrollState())) },
            dismissButton = { TextButton(onClick = { selected = null }) { Text(stringResource(R.string.common_cancel)) } },
            confirmButton = {
                TextButton(onClick = {
                    if (!busy) {
                        busy = true
                        selected = null
                        scope.launch {
                            error = when (recovery.apply(current, entry)) {
                                "undo", "redo" -> null
                                "conflict" -> R.string.chat_turn_files_conflict
                                "partial" -> R.string.chat_turn_files_partial
                                else -> R.string.chat_turn_files_unavailable
                            }
                            refresh++
                        }
                    }
                }) { Text(stringResource(entry.actionLabel)) }
            },
        )
    }
    return TurnFileRestore(batch, busy, error, { selected = it }, { error = null; refresh++ })
}
