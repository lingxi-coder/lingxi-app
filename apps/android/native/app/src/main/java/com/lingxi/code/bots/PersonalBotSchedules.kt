package com.lingxi.code.bots

import android.text.format.DateUtils
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.cron.AndroidCronRepository
import com.lingxi.code.cron.AndroidCronRepositoryState
import com.lingxi.code.cron.AndroidCronTask
import com.lingxi.code.cron.CronAutomation
import com.lingxi.code.cron.CronPageRoute
import com.lingxi.code.cron.CronSchedulingMode
import com.lingxi.code.cron.isExpired
import com.lingxi.code.settings.SettingsRow

/** A missing or unreadable store is different from a Bot with no schedules. */
internal fun AndroidCronRepositoryState.botSchedules(projectId: String): List<AndroidCronTask>? {
    if (errorMessage != null || projectId in incompleteScopes) return null
    val owner = scopes.singleOrNull { it.scopeId == projectId } ?: return null
    if (owner.projectId != projectId || owner.personalBotProjectId != projectId) return null
    val seen = HashSet<String>()
    return tasks.filter { it.scope.scopeId == projectId }.takeIf { rows ->
        rows.all { it.scope == owner && it.task.id.isNotBlank() && seen.add(it.task.id) }
    }
}

/** Recheck the exact scope/task pair at dispatch. A deleted task never becomes a new draft. */
internal fun personalBotScheduleRoute(projectId: String, taskId: String?, state: AndroidCronRepositoryState): CronPageRoute? {
    if (taskId == null) return CronPageRoute.New(prompt = "", projectId = projectId)
    val task = state.botSchedules(projectId)?.singleOrNull { it.task.id == taskId } ?: return null
    return CronPageRoute.Task("${task.scope.scopeId}:${task.task.id}")
}

@Composable
internal fun PersonalBotSchedules(projectId: String, onOpen: (String) -> Unit) {
    var open by remember(projectId) { mutableStateOf(false) }
    val title = stringResource(R.string.settings_title_cron)
    SettingsRow(title, Modifier.testTag("bots.personal.schedules"), icon = LXIconName.ListChecks, onTap = { open = true })
    if (!open) return
    val repository = AndroidCronRepository.get(LocalContext.current)
    val state by repository.state.collectAsStateWithLifecycle()
    ModelSelectionSheet(title, onDismiss = { open = false }) {
        PersonalBotScheduleList(projectId, state, repository::refresh) {
            open = false
            onOpen(it)
        }
    }
}

@Composable
internal fun PersonalBotScheduleList(
    projectId: String, state: AndroidCronRepositoryState, retry: () -> Unit, onOpen: (String) -> Unit,
) {
    val rows = remember(projectId, state.tasks, state.scopes, state.incompleteScopes, state.errorMessage) {
        state.botSchedules(projectId)
    }
    when {
        state.loading && rows.isNullOrEmpty() -> CircularProgressIndicator(Modifier.padding(16.dp))
        rows == null -> Column(Modifier.padding(16.dp)) {
            Text(stringResource(R.string.cron_load_failed_default), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = retry) { Text(stringResource(R.string.common_retry)) }
        }
        rows.isEmpty() -> Text(stringResource(R.string.cron_no_tasks_yet), Modifier.padding(16.dp))
        else -> LazyColumn {
            items(rows, key = { it.task.id }) { row ->
                val task = row.task
                val info = remember(task) { CronAutomation.from(task) }
                val expired = task.isExpired()
                val reason = info.statusReason ?: if (row.schedulingMode == CronSchedulingMode.Unsupported) {
                    row.unsupportedReason ?: stringResource(R.string.cron_task_unsupported_default)
                } else null
                val status = stringResource(when {
                    expired -> R.string.cron_expired
                    info.status == "paused" -> R.string.chat_status_paused
                    info.status == "completed" -> R.string.chat_status_completed
                    else -> R.string.cron_task_status_active
                })
                ListItem(
                    headlineContent = {
                        Text(info.name.ifBlank { task.prompt.lineSequence().first() }.ifBlank { task.id },
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                    },
                    supportingContent = {
                        Column {
                            Text(task.human.ifBlank { task.cron })
                            val next = task.nextFireMs?.takeIf { !expired && info.status == "active" && reason == null }
                            Text(if (next == null) status else status + stringResource(R.string.cron_next_fire_suffix_fmt,
                                DateUtils.formatDateTime(LocalContext.current, next.toLong(),
                                    DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME)))
                            if (reason != null) Text(reason, color = MaterialTheme.colorScheme.error, maxLines = 2)
                        }
                    },
                    modifier = Modifier.testTag("bots.personal.schedule.${task.id}")
                        .clickable(role = Role.Button) { onOpen(task.id) },
                )
            }
        }
    }
}
