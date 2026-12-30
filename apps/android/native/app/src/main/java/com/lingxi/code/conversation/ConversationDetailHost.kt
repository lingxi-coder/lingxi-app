package com.lingxi.code.conversation

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import com.lingxi.code.bindings.client.ClientEvent
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.launch

/** Detail navigation belongs to the workspace, not to recycled transcript rows. */
internal val LocalConversationDetail = staticCompositionLocalOf<((String) -> Unit)?> { null }

@Composable
internal fun ConversationDetailHost(state: ChatState, linkedDetailKey: String? = null, onLinkedDetailHandled: () -> Unit = {}, modifier: Modifier = Modifier,
    readTaskOutput: (suspend (String, ULong) -> ClientEvent.TaskOutputChunk?)? = null,
    onStopBackgroundTask: ((String) -> Unit)? = null,
    sendTaskMessage: (suspend (String, String) -> Boolean)? = null,
    onLoadAgentTranscript: ((String) -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    var selected by rememberSaveable(state.session.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(linkedDetailKey) { if (linkedDetailKey != null) { selected = linkedDetailKey; onLinkedDetailHandled() } }
    val close = { selected = null }
    androidx.activity.compose.BackHandler(enabled = selected != null, onBack = close)
    CompositionLocalProvider(LocalConversationDetail provides { selected = it }) {
        BoxWithConstraints(modifier.fillMaxSize()) {
            val wide = maxWidth >= 840.dp
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).fillMaxHeight()) { content() }
                if (wide && selected != null) {
                    Box(Modifier.width(360.dp).fillMaxHeight()) {
                        ConversationDetailContent(selected!!, state, close, readTaskOutput, onStopBackgroundTask, onLoadAgentTranscript, sendTaskMessage)
                    }
                }
            }
            if (!wide && selected != null) {
                Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
                    ConversationDetailContent(selected!!, state, close, readTaskOutput, onStopBackgroundTask, onLoadAgentTranscript, sendTaskMessage)
                }
            }
        }
    }
}

@Composable
private fun ConversationDetailContent(key: String, state: ChatState, onClose: () -> Unit,
    readTaskOutput: (suspend (String, ULong) -> ClientEvent.TaskOutputChunk?)?,
    onStopBackgroundTask: ((String) -> Unit)?,
    onLoadAgentTranscript: ((String) -> Unit)?,
    sendTaskMessage: (suspend (String, String) -> Boolean)?,
) {
    val id = key.substringAfter(':')
    val call = if (key.startsWith("tool:")) {
        state.messages.asSequence().flatMap { it.blocks.asSequence() }
            .filterIsInstance<MessageContent.Tool>().firstOrNull { it.call.id == id }?.call
            ?: state.agentRun?.tools?.firstOrNull { it.id == id }?.toToolCall()
            ?: state.agentRunsByMessageId.values.asSequence().flatMap { it.tools.asSequence() }
                .firstOrNull { it.id == id }?.toToolCall()
    } else null
    val agent = state.sessionAgents.firstOrNull { key == "agent:${it.agentId}" }
    val task = state.backgroundTasks[id].takeIf { key.startsWith("task:") }
    val title = when {
        call != null -> toolCallTitle(call)
        agent != null -> agent.name.ifBlank { agent.agentId }
        task != null -> task.description.ifBlank { task.taskId }
        else -> id
    }
    val palette = LingXiTheme.palette
    Column(Modifier.fillMaxSize().background(palette.surface).safeDrawingPadding().padding(20.dp)
        .verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Row(Modifier.fillMaxWidth()) {
            Text(title, Modifier.weight(1f), color = palette.text, style = MaterialTheme.typography.titleMedium)
            IconButton(onClick = onClose) {
                LXIcon(LXIconName.X, color = palette.text3,
                    contentDescription = stringResource(R.string.chat_run_collapse))
            }
        }
        when {
            call?.planMarkdown != null -> AIText(call.planMarkdown)
            call != null -> ToolResultContent(call)
            agent != null -> {
                com.lingxi.code.theme.AgentAvatar(agent.agentId, Modifier.size(48.dp))
                Text(listOfNotNull(agent.agentId, agent.agentType, agent.model, agent.status, agent.reportStatusText(), agent.latestActivity)
                    .filter(String::isNotBlank).joinToString("\n\n"), color = palette.text2, style = MaterialTheme.typography.bodyMedium)
                if (agent.agentId != "main" && !state.sessionTransitioning && state.sessionReady) {
                    key(state.session.id, agent.agentId) {
                        AgentTranscriptDetail(agent.agentId, state.agentTranscripts[agent.agentId], onLoadAgentTranscript)
                    }
                }
            }
            task != null -> {
                Text(listOfNotNull(task.taskId, taskStatusText(task.status), task.error).joinToString("\n\n"),
                color = palette.text2, style = MaterialTheme.typography.bodyMedium, lineHeight = 24.sp)
                if (readTaskOutput != null && state.sessionReady && !state.sessionTransitioning) {
                    if (task.canMessage && sendTaskMessage != null) {
                        key(state.session.id, task.taskId) { TaskMessageComposer(task.taskId, sendTaskMessage) }
                    }
                    key(state.session.id, task.taskId, task.startedAtMs) {
                        TaskOutputDetail(task, readTaskOutput, onStopBackgroundTask)
                    }
                }
            }
        }
    }
}

@Composable
private fun AgentTranscriptDetail(id: String, transcript: SessionAgentTranscriptState?, load: ((String) -> Unit)?) {
    LaunchedEffect(load != null) { load?.invoke(id) }
    val messages = remember(transcript?.rows) {
        val rows = transcript?.rows.orEmpty().values.sortedBy { it.messageIndex }
        transcriptFromDtos(rows.map { row -> row.message.copy(transcriptUuid = row.messageUuid) })
    }
    var expanded by remember { mutableStateOf(emptySet<String>()) }
    Text(stringResource(R.string.chat_agent_read_only_hint), style = MaterialTheme.typography.labelMedium)
    when {
        transcript?.loading == true -> Text(stringResource(R.string.chat_agent_loading))
        transcript?.failed == true -> {
            Text(stringResource(R.string.chat_agent_load_failed))
            if (load != null) TextButton(onClick = { load(id) }) { Text(stringResource(R.string.common_retry)) }
        }
        messages.isEmpty() -> Text(stringResource(R.string.chat_agent_empty_transcript))
    }
    if (messages.isNotEmpty()) {
        androidx.compose.foundation.lazy.LazyColumn(Modifier.fillMaxWidth().heightIn(max = 640.dp)) {
            items(messages.size, key = { messages[it].transcriptUuid ?: messages[it].id }) { index ->
                MessageBubble(messages[index], expandedToolCalls = expanded,
                    onToggleToolCall = { tool -> expanded = if (tool in expanded) expanded - tool else expanded + tool })
            }
        }
    }
}

@Composable
private fun TaskMessageComposer(taskId: String, send: suspend (String, String) -> Boolean) {
    val scope = rememberCoroutineScope()
    var draft by rememberSaveable { mutableStateOf("") }
    var pending by remember { mutableStateOf(false) }
    var accepted by remember { mutableStateOf<Boolean?>(null) }
    androidx.compose.material3.TextField(
        value = draft,
        onValueChange = { draft = it; accepted = null },
        label = { Text(stringResource(R.string.chat_task_message)) },
        enabled = !pending, maxLines = 5, modifier = Modifier.fillMaxWidth(),
    )
    Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
        TextButton(enabled = !pending && draft.isNotBlank(), onClick = {
            if (!pending) {
                pending = true
                accepted = null
                scope.launch {
                    try {
                        val sent = send(taskId, draft)
                        accepted = sent
                        if (sent) draft = ""
                    } finally {
                        pending = false
                    }
                }
            }
        }) { Text(stringResource(R.string.composer_send)) }
        accepted?.let { sent ->
            Text(stringResource(if (sent) R.string.chat_task_message_sent else R.string.chat_task_message_failed),
                style = MaterialTheme.typography.bodySmall,
                color = if (sent) LingXiTheme.palette.text2 else LingXiTheme.palette.danger)
        }
    }
}

@Composable
private fun TaskOutputDetail(
    task: BackgroundTaskUi,
    read: suspend (String, ULong) -> ClientEvent.TaskOutputChunk?,
    stop: ((String) -> Unit)?,
) {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val active = lifecycle.isAtLeast(Lifecycle.State.STARTED)
    var output by remember { mutableStateOf<TaskOutputSnapshot?>(null) }
    var failed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var confirming by remember(task.status) { mutableStateOf(false) }
    val latestRead by rememberUpdatedState(read)
    LaunchedEffect(task.status, active, refresh) {
        if (!active) return@LaunchedEffect
        failed = false
        var offset = 0uL
        while (true) {
            val chunk = latestRead(task.taskId, offset)
            if (chunk == null) {
                failed = true
                break
            }
            output = mergeTaskOutput(if (offset == 0uL) null else output, chunk)
            if (!task.canStop) break
            offset = output?.nextOffset ?: 0uL
            kotlinx.coroutines.delay(1_500)
        }
    }
    Row {
        TextButton(onClick = { refresh++ }) { Text(stringResource(R.string.settings_linux_refresh_button)) }
        if (task.canStop && stop != null) {
            TextButton(onClick = { confirming = true }) {
                Text(stringResource(R.string.settings_linux_stop_task_short), color = LingXiTheme.palette.danger)
            }
        }
    }
    if (confirming && stop != null && task.canStop) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            title = { Text(stringResource(R.string.teams_speech_confirm_stop)) },
            text = { Text(task.description.ifBlank { task.taskId }) },
            confirmButton = { TextButton(onClick = { confirming = false; stop(task.taskId) }) {
                Text(stringResource(R.string.composer_stop))
            } },
            dismissButton = { TextButton(onClick = { confirming = false }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }
    if (failed) Text(stringResource(R.string.chat_task_output_failed), color = LingXiTheme.palette.danger)
    if (!failed && output == null) androidx.compose.material3.CircularProgressIndicator(Modifier.size(16.dp))
    output?.let { snapshot ->
        if (snapshot.truncated) Text(stringResource(R.string.chat_output_truncated), color = LingXiTheme.palette.text3)
        androidx.compose.foundation.text.selection.SelectionContainer {
            Text(snapshot.content.ifEmpty { stringResource(R.string.cron_no_output) },
                style = MaterialTheme.typography.bodySmall, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace,
                color = LingXiTheme.palette.text2)
        }
    }
}
