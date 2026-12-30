package com.lingxi.code.teams

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lingxi.code.R
import com.lingxi.code.theme.ConfirmDialog
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

@Composable
internal fun ChatSchedulesDialog(
    model: TeamMessagingModel,
    destination: TeamChatScheduleScope,
    linkedScheduleId: String?,
    bots: List<TeamBotCard>,
    onClose: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var pageCursors by remember { mutableStateOf(listOf<String?>(null)) }
    var page by remember { mutableStateOf<TeamChatSchedulePage?>(null) }
    var detailId by remember(linkedScheduleId) { mutableStateOf(linkedScheduleId) }
    var detail by remember(detailId) { mutableStateOf<TeamChatSchedule?>(null) }
    val pageListState = remember(pageCursors) { LazyListState() }
    val detailListState = remember(detailId) { LazyListState() }
    val botNames = remember(bots) { bots.associate { it.sharedBotId to it.name } }
    var editing by remember { mutableStateOf<TeamChatSchedule?>(null) }
    var cancelling by remember { mutableStateOf<TeamChatSchedule?>(null) }
    var busy by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<Int?>(null) }
    var editError by remember { mutableStateOf<Int?>(null) }
    var retryMutation by remember { mutableStateOf<(() -> Unit)?>(null) }

    suspend fun load(clearError: Boolean = true) {
        busy = true
        retryMutation = null
        if (clearError) error = null
        try {
            val id = detailId
            if (id == null) page = model.listChatSchedules(destination, pageCursors.last())
            else detail = model.readChatSchedule(destination, id)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (clearError) error = chatScheduleError(failure)
            if (scheduleAccessChanged(failure)) {
                page = null
                detail = null
            }
        } finally {
            busy = false
        }
    }

    fun showList(cursors: List<String?> = pageCursors) {
        if (cursors != pageCursors) {
            page = null
            pageCursors = cursors
        }
        detailId = null
        error = null
        retryMutation = null
        busy = page == null
    }

    fun showDetail(id: String) {
        if (busy) return
        error = null
        retryMutation = null
        busy = true
        detailId = id
    }

    fun patch(row: TeamChatSchedule) {
        page = page?.replace(row)
        if (detailId == row.id) detail = row
    }

    fun edit(row: TeamChatSchedule) {
        if (busy) return
        error = null
        editError = null
        retryMutation = null
        if (detailId == row.id) {
            editing = row
            return
        }
        busy = true
        scope.launch {
            try {
                val latest = model.readChatSchedule(destination, row.id)
                    ?: throw TeamMessageFailure("SCHEDULE_NOT_FOUND", 404)
                patch(latest)
                if (TeamChatScheduleAction.Update in latest.actions()) editing = latest
                else error = R.string.teams_chat_schedule_denied
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = chatScheduleError(failure)
                if (scheduleAccessChanged(failure)) {
                    page = null
                    load(clearError = false)
                }
            } finally {
                busy = false
            }
        }
    }

    fun change(row: TeamChatSchedule, action: TeamChatScheduleAction, draft: TeamChatScheduleDraft? = null) {
        if (busy) return
        busy = true
        error = null
        editError = null
        retryMutation = null
        scope.launch {
            try {
                patch(model.changeChatSchedule(destination, row, action, draft))
                editing = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                val message = chatScheduleError(failure)
                if (scheduleAccessChanged(failure) || message == R.string.teams_chat_schedule_changed) {
                    editing = null
                    error = message
                    page = null
                    detail = null
                    load(clearError = false)
                } else if (editing != null) {
                    editError = message
                } else {
                    error = message
                    if (scheduleChangeResultUnknown(failure)) retryMutation = { change(row, action, draft) }
                }
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(model, destination, pageCursors, detailId) {
        if (detailId != null || page == null) load()
    }
    val showingDetail = detailId != null
    val rows = if (showingDetail) listOfNotNull(detail) else page?.schedules.orEmpty()

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize().testTag("teams.schedule.list"), color = MaterialTheme.colorScheme.surface) {
            Column(Modifier.fillMaxSize().systemBarsPadding()) {
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (showingDetail) {
                        IconButton(onClick = { showList() }, enabled = !busy) {
                            Icon(Icons.AutoMirrored.Outlined.ArrowBack, stringResource(R.string.remote_back))
                        }
                    } else {
                        IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, stringResource(R.string.common_close)) }
                    }
                    Text(stringResource(R.string.teams_chat_schedules), Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
                    IconButton(onClick = { scope.launch { load() } }, enabled = !busy) {
                        Icon(Icons.Outlined.Refresh, stringResource(R.string.teams_list_refresh))
                    }
                }
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                error?.let { code ->
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        ChatScheduleError(code, Modifier.weight(1f))
                        TextButton(onClick = {
                            val retry = retryMutation
                            if (retry == null) scope.launch { load() } else retry()
                        }, enabled = !busy) {
                            Text(stringResource(R.string.common_retry))
                        }
                    }
                }
                if (showingDetail && detail == null && !busy && error == null) {
                    Text(stringResource(R.string.teams_chat_schedule_unavailable), Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else if (!showingDetail && page != null && rows.isEmpty() && pageCursors.size == 1) {
                    Text(stringResource(R.string.teams_chat_schedule_empty), Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                LazyColumn(
                    state = if (showingDetail) detailListState else pageListState,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(rows, key = { it.id }) { row ->
                        ChatScheduleRow(row, botNames[row.sharedBotId], row.id == linkedScheduleId, busy,
                            onDetails = if (showingDetail) null else { { showDetail(row.id) } },
                        ) { action ->
                            when (action) {
                                TeamChatScheduleAction.Update -> edit(row)
                                TeamChatScheduleAction.Cancel -> cancelling = row
                                else -> change(row, action)
                            }
                        }
                    }
                }
                val nextCursor = page?.nextCursor?.takeUnless { it in pageCursors }
                if (!showingDetail && (pageCursors.size > 1 || nextCursor != null)) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.End) {
                        if (pageCursors.size > 1) {
                            TextButton(onClick = { showList(pageCursors.dropLast(1)) }, enabled = !busy, modifier = Modifier.testTag("teams.schedule.previous")) {
                                Text(stringResource(R.string.chat_ask_prev))
                            }
                        }
                        if (nextCursor != null) {
                            TextButton(onClick = { showList(pageCursors + nextCursor) }, enabled = !busy, modifier = Modifier.testTag("teams.schedule.next")) {
                                Text(stringResource(R.string.teams_dataset_next))
                            }
                        }
                    }
                }
            }
        }
    }
    editing?.let { row ->
        ChatScheduleEditDialog(row, busy, editError, onClose = { editing = null }) { draft ->
            change(row, TeamChatScheduleAction.Update, draft)
        }
    }
    cancelling?.let { row ->
        ConfirmDialog(
            title = stringResource(if (row.canManage) R.string.teams_chat_schedule_cancel_confirm else R.string.teams_chat_schedule_disable_confirm),
            body = row.details.title.ifEmpty { stringResource(R.string.teams_chat_schedule_hidden_title) },
            confirm = stringResource(if (row.canManage) R.string.teams_chat_schedule_cancel else R.string.teams_chat_schedule_disable),
            destructive = true,
            onConfirm = { cancelling = null; change(row, TeamChatScheduleAction.Cancel) },
            onDismiss = { cancelling = null },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ChatScheduleRow(
    row: TeamChatSchedule,
    botName: String?,
    highlighted: Boolean,
    busy: Boolean,
    onDetails: (() -> Unit)?,
    onAction: (TeamChatScheduleAction) -> Unit,
) {
    val configuredZone = row.details.timeZone
    // A zone this device cannot resolve is shown in UTC, and says so, never in the device's own zone under the configured name.
    val resolvedZone = remember(configuredZone) { teamScheduleZone(configuredZone) }
    val zone: ZoneId = resolvedZone ?: ZoneOffset.UTC
    val locale = LocalConfiguration.current.locales[0]
    val formatter = remember(zone, locale) { teamDateTimeFormatter(zone, locale, "yMMMdjm") }
    fun time(value: Long) = formatter.format(Instant.ofEpochMilli(value)) + if (resolvedZone == null) " UTC" else ""
    Surface(
        modifier = Modifier.fillMaxWidth().testTag("teams.schedule.row.${row.id}"),
        shape = RoundedCornerShape(12.dp),
        color = if (highlighted) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surfaceContainer,
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            val title = row.details.title.ifEmpty { stringResource(R.string.teams_chat_schedule_hidden_title) }
            Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
            Text(listOfNotNull(botName, stringResource(chatScheduleStatus(row.status))).joinToString(" · "),
                style = MaterialTheme.typography.labelMedium)
            if (row.details.prompt.isNotBlank()) Text(row.details.prompt, style = MaterialTheme.typography.bodyMedium)
            Text(listOf(row.details.cron, configuredZone).joinToString(" · "), style = MaterialTheme.typography.bodySmall)
            if (row.nextRunAt != null) {
                Text(stringResource(R.string.teams_chat_schedule_next_run_fmt, time(row.nextRunAt)), style = MaterialTheme.typography.bodySmall)
            } else {
                Text(stringResource(R.string.teams_chat_schedule_no_next_run), style = MaterialTheme.typography.bodySmall)
            }
            chatScheduleRunReason(row.pauseReason)?.let { reason ->
                Text(stringResource(reason), style = MaterialTheme.typography.bodySmall)
            }
            row.distinctPendingRun?.let { pending ->
                Text(listOf(stringResource(chatScheduleRunStatus(pending.state)), time(pending.scheduledFor)).joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall)
                chatScheduleRunReason(pending.reason)?.let { reason ->
                    Text(stringResource(reason), style = MaterialTheme.typography.bodySmall)
                }
            }
            val last = row.lastRun
            if (last == null) {
                Text(stringResource(R.string.teams_chat_schedule_run_never), style = MaterialTheme.typography.bodySmall)
            } else {
                Text(stringResource(R.string.teams_chat_schedule_last_run_fmt, time(last.scheduledFor), stringResource(chatScheduleRunStatus(last.state))),
                    style = MaterialTheme.typography.bodySmall)
                last.resultText?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
                chatScheduleRunReason(last.reason?.takeUnless { it == row.lastMissed?.reason })?.let { reason ->
                    Text(stringResource(reason), style = MaterialTheme.typography.bodySmall)
                }
            }
            row.lastMissed?.let { missed ->
                val label = if (missed.from == missed.through) {
                    stringResource(R.string.teams_chat_schedule_last_missed_fmt, time(missed.from))
                } else {
                    stringResource(R.string.teams_chat_schedule_last_missed_range_fmt, time(missed.from), time(missed.through))
                }
                Text(label, style = MaterialTheme.typography.bodySmall)
                chatScheduleRunReason(missed.reason)?.let { reason ->
                    Text(stringResource(reason), style = MaterialTheme.typography.bodySmall)
                }
            }
            val actions = row.actions()
            if (onDetails != null || actions.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (onDetails != null) {
                    TextButton(onClick = onDetails, enabled = !busy, modifier = Modifier.testTag("teams.schedule.details.${row.id}")) {
                        Text(stringResource(R.string.teams_chat_schedule_open))
                    }
                }
                actions.forEach { action ->
                    val label = when (action) {
                        TeamChatScheduleAction.Update -> R.string.teams_chat_schedule_edit
                        TeamChatScheduleAction.Pause -> R.string.teams_chat_schedule_pause
                        TeamChatScheduleAction.Resume -> R.string.teams_chat_schedule_resume
                        TeamChatScheduleAction.Cancel -> if (row.canManage) R.string.teams_chat_schedule_cancel else R.string.teams_chat_schedule_disable
                    }
                    TextButton(onClick = { onAction(action) }, enabled = !busy,
                        modifier = Modifier.testTag("teams.schedule.${action.wireValue}.${row.id}")) {
                        Text(stringResource(label))
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatScheduleEditDialog(
    row: TeamChatSchedule,
    busy: Boolean,
    error: Int?,
    onClose: () -> Unit,
    onSave: (TeamChatScheduleDraft) -> Unit,
) {
    var draft by remember(row.id, row.revision) { mutableStateOf(row.details) }
    val values = draft.trimmed()
    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        modifier = Modifier.imePadding().testTag("teams.schedule.edit"),
        title = { Text(stringResource(R.string.teams_chat_schedule_edit)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(draft.title, { draft = draft.copy(title = it) }, Modifier.fillMaxWidth(),
                    colors = lingxiOutlinedColors(),
                    label = { Text(stringResource(R.string.teams_chat_schedule_title)) }, singleLine = true, enabled = !busy)
                OutlinedTextField(draft.prompt, { draft = draft.copy(prompt = it) }, Modifier.fillMaxWidth(),
                    colors = lingxiOutlinedColors(),
                    label = { Text(stringResource(R.string.teams_chat_schedule_prompt)) }, maxLines = 5, enabled = !busy)
                OutlinedTextField(draft.cron, { draft = draft.copy(cron = it) }, Modifier.fillMaxWidth(),
                    colors = lingxiOutlinedColors(),
                    label = { Text(stringResource(R.string.teams_chat_schedule_cron)) }, singleLine = true, enabled = !busy)
                OutlinedTextField(draft.timeZone, { draft = draft.copy(timeZone = it) }, Modifier.fillMaxWidth(),
                    colors = lingxiOutlinedColors(),
                    label = { Text(stringResource(R.string.teams_chat_schedule_time_zone)) }, singleLine = true, enabled = !busy)
                error?.let { ChatScheduleError(it) }
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
        },
        confirmButton = {
            TextButton(onClick = { onSave(values) }, enabled = !busy && values.isValid() && values != row.details) {
                Text(stringResource(R.string.common_save))
            }
        },
        dismissButton = { TextButton(onClick = onClose, enabled = !busy) { Text(stringResource(R.string.common_cancel)) } },
    )
}

@Composable
private fun ChatScheduleError(@StringRes code: Int, modifier: Modifier = Modifier) {
    Text(stringResource(code), modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall)
}

@StringRes
private fun chatScheduleStatus(status: String): Int = when (status) {
    "active" -> R.string.teams_chat_schedule_active
    "paused" -> R.string.teams_chat_schedule_paused
    "cancelled" -> R.string.teams_chat_schedule_cancelled
    else -> R.string.teams_chat_schedule_run_unknown
}

@StringRes
private fun chatScheduleRunStatus(state: String): Int = when (state) {
    "missed" -> R.string.teams_chat_schedule_run_missed
    "offline" -> R.string.teams_chat_schedule_run_offline
    "busy" -> R.string.teams_chat_schedule_run_busy
    "paused" -> R.string.teams_chat_schedule_run_paused
    "skipped" -> R.string.teams_chat_schedule_run_skipped
    "queued", "waiting_for_host" -> R.string.teams_chat_schedule_run_queued
    "running", "leased" -> R.string.teams_chat_schedule_run_running
    "succeeded", "completed" -> R.string.teams_chat_schedule_run_succeeded
    "failed" -> R.string.teams_chat_schedule_run_failed
    "cancelled" -> R.string.teams_chat_schedule_cancelled
    else -> TeamsBotText.runState(state).label
}

@StringRes
private fun chatScheduleRunReason(reason: String?): Int? = when (reason) {
    "SCHEDULE_CATCHUP_EXPIRED" -> R.string.teams_chat_schedule_reason_catchup_expired
    "SCHEDULE_COALESCED" -> R.string.teams_chat_schedule_reason_coalesced
    "SCHEDULE_ALREADY_RUNNING" -> R.string.teams_chat_schedule_reason_already_running
    "CHANNEL_POST_REQUIRED" -> R.string.teams_chat_schedule_reason_channel_post_required
    "SCHEDULE_SOURCE_CHANGED" -> R.string.teams_chat_schedule_reason_source_changed
    "SCHEDULE_MAINTAINER_CHANGED" -> R.string.teams_chat_schedule_reason_maintainer_changed
    "SCHEDULE_INPUTS_CHANGED" -> R.string.teams_chat_schedule_reason_inputs_changed
    "WORKSPACE_PREPARATION_FAILED" -> R.string.teams_chat_schedule_reason_workspace_failed
    "WORKSPACE_PREPARATION_RETRY" -> R.string.teams_chat_schedule_reason_workspace_retry
    "HOST_UNAVAILABLE", "CHAT_SCHEDULE_HOST_UNSUPPORTED", "BOT_USE_REQUIRED", "BOT_PARTICIPANT_REQUIRED", "BOT_MAINTAINER_CHANGED",
    "CHANNEL_POSTING_DENIED", "REQUEST_QUOTA_EXCEEDED", "STALE_CHANNEL_MEMBERSHIP", "STALE_MEMBERSHIP" -> teamsErrorRes(reason)
    "TASK_REVOKED" -> R.string.teams_run_revoked
    else -> null
}

private fun scheduleAccessChanged(failure: Exception): Boolean =
    failure is TeamMessageFailure && (failure.status == 403 || failure.code in setOf(
        "CONVERSATION_REQUIRED", "SCHEDULE_NOT_FOUND", "SCHEDULE_MANAGEMENT_DENIED", "STALE_CHANNEL_MEMBERSHIP", "INVALID_SESSION",
    ))

private fun scheduleChangeResultUnknown(failure: Exception): Boolean =
    failure !is TeamMessageFailure || failure.code in setOf("SERVICE_UNAVAILABLE", "INVALID_DATA") ||
        failure.status == 408 || failure.status == 429 || (failure.status ?: 0) >= 500

@StringRes
private fun chatScheduleError(failure: Exception): Int {
    val code = (failure as? TeamMessageFailure)?.code
    return when (code) {
        "SCHEDULE_REVISION_CONFLICT", "SCHEDULE_STATE_CONFLICT" -> R.string.teams_chat_schedule_changed
        "SCHEDULE_MAINTAINER_CHANGED" -> R.string.teams_chat_schedule_reason_maintainer_changed
        "SCHEDULE_INPUTS_CHANGED" -> R.string.teams_chat_schedule_reason_inputs_changed
        "SCHEDULE_MANAGEMENT_DENIED" -> R.string.teams_chat_schedule_denied
        "INVALID_INPUT", "INVALID_SCHEDULE_CRON", "INVALID_SCHEDULE_TIME_ZONE", "TIME_ZONE_REQUIRED" -> R.string.teams_chat_schedule_invalid
        null -> if (failure is org.json.JSONException) R.string.teams_error_invalid_data else R.string.teams_error
        else -> if (scheduleAccessChanged(failure)) R.string.teams_chat_schedule_unavailable else teamsErrorRes(code)
    }
}
