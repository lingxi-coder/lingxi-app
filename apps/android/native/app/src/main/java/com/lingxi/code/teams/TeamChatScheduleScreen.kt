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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.time.ZoneId

@Composable
internal fun ChatSchedulesDialog(
    model: TeamMessagingModel,
    destination: TeamChatScheduleScope,
    linkedScheduleId: String?,
    bots: List<TeamBotCard>,
    onClose: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()
    var schedules by remember { mutableStateOf<List<TeamChatSchedule>?>(null) }
    var editing by remember { mutableStateOf<TeamChatSchedule?>(null) }
    var cancelling by remember { mutableStateOf<TeamChatSchedule?>(null) }
    var busy by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<Int?>(null) }
    var editError by remember { mutableStateOf<Int?>(null) }
    var positioned by remember(linkedScheduleId) { mutableStateOf(false) }

    suspend fun load(clearError: Boolean = true) {
        busy = true
        if (clearError) error = null
        try {
            schedules = model.listChatSchedules(destination)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (clearError) error = chatScheduleError(failure)
            if (scheduleAccessChanged(failure)) schedules = null
        } finally {
            busy = false
        }
    }

    fun change(row: TeamChatSchedule, action: TeamChatScheduleAction, draft: TeamChatScheduleDraft? = null) {
        if (busy) return
        busy = true
        error = null
        editError = null
        scope.launch {
            try {
                val updated = model.changeChatSchedule(destination, row, action, draft)
                schedules = schedules?.map { if (it.id == updated.id) updated else it }
                editing = null
                load(clearError = false)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                val message = chatScheduleError(failure)
                if (scheduleAccessChanged(failure) || message == R.string.teams_chat_schedule_changed) {
                    editing = null
                    error = message
                    load(clearError = false)
                } else if (editing != null) {
                    editError = message
                } else {
                    error = message
                }
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(model, destination) { load() }
    val rows = schedules.orEmpty()
    val linkedIndex = rows.indexOfFirst { it.id == linkedScheduleId }
    LaunchedEffect(linkedIndex, positioned) {
        if (linkedIndex >= 0 && !positioned) {
            listState.scrollToItem(linkedIndex)
            positioned = true
        }
    }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize().testTag("teams.schedule.list"), color = MaterialTheme.colorScheme.surface) {
            Column(Modifier.fillMaxSize().systemBarsPadding()) {
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, stringResource(R.string.common_close)) }
                    Text(stringResource(R.string.teams_chat_schedules), Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
                    IconButton(onClick = { scope.launch { load() } }, enabled = !busy) {
                        Icon(Icons.Outlined.Refresh, stringResource(R.string.teams_list_refresh))
                    }
                }
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                error?.let { code ->
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        ChatScheduleError(code, Modifier.weight(1f))
                        TextButton(onClick = { scope.launch { load() } }, enabled = !busy) { Text(stringResource(R.string.common_retry)) }
                    }
                }
                if (schedules != null && linkedScheduleId != null && linkedIndex < 0) {
                    Text(stringResource(R.string.teams_chat_schedule_unavailable), Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else if (schedules != null && rows.isEmpty()) {
                    Text(stringResource(R.string.teams_chat_schedule_empty), Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                LazyColumn(
                    state = listState,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(rows, key = { it.id }) { row ->
                        ChatScheduleRow(row, bots.firstOrNull { it.sharedBotId == row.sharedBotId }?.name, row.id == linkedScheduleId, busy) { action ->
                            when (action) {
                                TeamChatScheduleAction.Update -> { editError = null; editing = row }
                                TeamChatScheduleAction.Cancel -> cancelling = row
                                else -> change(row, action)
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
            body = row.details.title,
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
    onAction: (TeamChatScheduleAction) -> Unit,
) {
    val configuredZone = row.details.timeZone
    val zone = remember(configuredZone) { runCatching { ZoneId.of(configuredZone) }.getOrElse { ZoneId.systemDefault() } }
    val locale = LocalConfiguration.current.locales[0]
    fun time(value: Long) = formatDate(value, zone, locale, "yMMMdjm")
    Surface(
        modifier = Modifier.fillMaxWidth().testTag("teams.schedule.row.${row.id}"),
        shape = RoundedCornerShape(12.dp),
        color = if (highlighted) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surfaceContainer,
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(row.details.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
            Text(listOfNotNull(botName, stringResource(chatScheduleStatus(row.status))).joinToString(" · "),
                style = MaterialTheme.typography.labelMedium)
            Text(row.details.prompt, style = MaterialTheme.typography.bodyMedium)
            Text(listOf(row.details.cron, configuredZone).joinToString(" · "), style = MaterialTheme.typography.bodySmall)
            if (row.nextRunAt != null) {
                Text(stringResource(R.string.teams_chat_schedule_next_run_fmt, time(row.nextRunAt)), style = MaterialTheme.typography.bodySmall)
            } else {
                Text(stringResource(R.string.teams_chat_schedule_no_next_run), style = MaterialTheme.typography.bodySmall)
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
            if (actions.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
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
                    label = { Text(stringResource(R.string.teams_chat_schedule_title)) }, singleLine = true, enabled = !busy)
                OutlinedTextField(draft.prompt, { draft = draft.copy(prompt = it) }, Modifier.fillMaxWidth(),
                    label = { Text(stringResource(R.string.teams_chat_schedule_prompt)) }, maxLines = 5, enabled = !busy)
                OutlinedTextField(draft.cron, { draft = draft.copy(cron = it) }, Modifier.fillMaxWidth(),
                    label = { Text(stringResource(R.string.teams_chat_schedule_cron)) }, singleLine = true, enabled = !busy)
                OutlinedTextField(draft.timeZone, { draft = draft.copy(timeZone = it) }, Modifier.fillMaxWidth(),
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
    "HOST_UNAVAILABLE", "CHAT_SCHEDULE_HOST_UNSUPPORTED", "BOT_USE_REQUIRED", "BOT_PARTICIPANT_REQUIRED", "BOT_MAINTAINER_CHANGED",
    "CHANNEL_POSTING_DENIED", "REQUEST_QUOTA_EXCEEDED", "STALE_CHANNEL_MEMBERSHIP", "STALE_MEMBERSHIP" -> teamsErrorRes(reason)
    "TASK_REVOKED" -> R.string.teams_run_revoked
    else -> null
}

private fun scheduleAccessChanged(failure: Exception): Boolean =
    failure is TeamMessageFailure && (failure.status == 403 || failure.code in setOf(
        "CONVERSATION_REQUIRED", "SCHEDULE_NOT_FOUND", "SCHEDULE_MANAGEMENT_DENIED", "STALE_CHANNEL_MEMBERSHIP", "INVALID_SESSION",
    ))

@StringRes
private fun chatScheduleError(failure: Exception): Int {
    val code = (failure as? TeamMessageFailure)?.code
    return when (code) {
        "SCHEDULE_REVISION_CONFLICT", "SCHEDULE_STATE_CONFLICT" -> R.string.teams_chat_schedule_changed
        "SCHEDULE_MANAGEMENT_DENIED" -> R.string.teams_chat_schedule_denied
        "INVALID_INPUT", "INVALID_SCHEDULE_CRON", "INVALID_SCHEDULE_TIME_ZONE", "TIME_ZONE_REQUIRED" -> R.string.teams_chat_schedule_invalid
        null -> if (failure is org.json.JSONException) R.string.teams_error_invalid_data else R.string.teams_error
        else -> if (scheduleAccessChanged(failure)) R.string.teams_chat_schedule_unavailable else teamsErrorRes(code)
    }
}
