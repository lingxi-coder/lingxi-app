package com.lingxi.code.cron

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Calendar
import com.lingxi.code.theme.lingxiOutlinedColors

private data class SchedulePreset(val label: String, val cron: String)

@Composable
private fun schedulePresets(): List<SchedulePreset> = listOf(
    SchedulePreset(stringResource(R.string.cron_every_15_minutes), "*/15 * * * *"),
    SchedulePreset(stringResource(R.string.cron_preset_every_hour), "0 * * * *"),
    SchedulePreset(stringResource(R.string.cron_daily_9am), "0 9 * * *"),
    SchedulePreset(stringResource(R.string.cron_weekdays_9am), "0 9 * * 1-5"),
    SchedulePreset(stringResource(R.string.cron_preset_every_monday_9am), "0 9 * * 1"),
)

/**
 * Android's real scheduled-task management surface.
 *
 * Task storage is scoped to the selected Project workspace. AlarmManager only
 * wakes the app; every actual run and retry is represented by WorkManager and
 * the durable history rendered below.
 */
@Composable
fun CronScreen(
    initialTaskKey: String? = null,
    initialRunId: String? = null,
    // Opens the new-task form with this prompt filled in ("设为定时" on a chat).
    initialPrompt: String? = null,
    engineSource: com.lingxi.code.conversation.ConversationSource? = null,
    projectStore: com.lingxi.code.project.ProjectStore? = null,
    onOpenSession: (CronRunRecord) -> Unit = {},
    vm: CronManagementViewModel = viewModel(),
    onDetailChanged: (Boolean) -> Unit = {},
    draftDirty: androidx.compose.runtime.MutableState<Boolean>? = null,
) {
    val state by vm.state.collectAsState()
    val modelState = engineSource?.modelState?.collectAsState()?.value
    val activeMode = engineSource?.activeSessionState?.collectAsState()?.value?.mode
    val projects = projectStore?.state?.collectAsState()?.value
    val context = LocalContext.current
    val scopeStore = remember(context) { com.lingxi.code.project.ScopeStateStore(context.applicationContext) }
    val ownerRevision by scopeStore.ownerChanges.collectAsState()
    val lifecycleOwner = LocalLifecycleOwner.current
    var query by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf("all") }
    var detail by rememberSaveable(initialTaskKey, initialPrompt) { mutableStateOf(initialTaskKey != null || initialPrompt != null) }
    var prompt by rememberSaveable { mutableStateOf("") }
    var cronExpr by rememberSaveable { mutableStateOf("0 9 * * *") }
    var recurring by rememberSaveable { mutableStateOf(true) }
    var selectedScopeId by rememberSaveable { mutableStateOf(GLOBAL_CRON_SCOPE_ID) }
    var editingTaskId by rememberSaveable { mutableStateOf<String?>(null) }
    var metadata by rememberSaveable { mutableStateOf(CronAutomation.defaults("").json) }
    var formMode by rememberSaveable { mutableStateOf<String?>(null) }
    var owners by remember { mutableStateOf<Map<String, com.lingxi.code.project.ScopeStateStore.SessionOwner>>(emptyMap()) }
    val automation = CronAutomation(metadata)
    val dirtyState: androidx.compose.runtime.MutableState<Boolean> = draftDirty ?: rememberSaveable { mutableStateOf(false) }
    var dirty by dirtyState
    var discardAction by remember { mutableStateOf<(() -> Unit)?>(null) }
    var selectedRunId by rememberSaveable(initialRunId) { mutableStateOf(initialRunId) }
    LaunchedEffect(detail, selectedRunId) { onDetailChanged(detail || selectedRunId != null) }
    var formError by remember { mutableStateOf<String?>(null) }
    var submitting by remember { mutableStateOf(false) }
    var appliedInitialTask by rememberSaveable(initialTaskKey) { mutableStateOf(false) }
    var appliedInitialPrompt by rememberSaveable(initialPrompt) { mutableStateOf(false) }
    fun change(value: CronAutomation) { metadata = value.json; dirty = true }
    fun navigate(action: () -> Unit) { if (dirty) discardAction = action else action() }
    fun select(task: AndroidCronTask) {
        editingTaskId = task.task.id
        selectedScopeId = task.scope.scopeId
        prompt = task.task.prompt
        cronExpr = task.task.cron
        recurring = task.task.recurring
        val existing = CronAutomation.from(task.task)
        metadata = existing.json
        formMode = if (existing.runMode == "selected_session") existing.targetSessionMode else existing.sessionMode
        detail = true; dirty = false; formError = null
    }
    fun create() {
        editingTaskId = null; selectedScopeId = GLOBAL_CRON_SCOPE_ID
        prompt = ""; cronExpr = "0 9 * * *"; recurring = true
        formMode = activeMode?.wireValue
        metadata = CronAutomation.defaults(modelState?.active.orEmpty())
            .change("sessionMode", formMode).change("sessionScopeKey", cronCreatedSessionScope(selectedScopeId)).json
        detail = true; dirty = false; formError = null
    }
    DisposableEffect(lifecycleOwner, vm) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) { vm.refresh(); vm.reconcile("ui-resume") }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(initialPrompt) {
        if (!appliedInitialPrompt && initialPrompt != null) {
            create()
            prompt = initialPrompt
            appliedInitialPrompt = true
        }
    }
    LaunchedEffect(projects, state.generatedSessions, scopeStore, ownerRevision) {
        owners = try {
            scopeStore.validate()
            scopeStore.readSessionOwners()
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            emptyMap()
        }
    }
    LaunchedEffect(activeMode, detail, editingTaskId, formMode) {
        if (detail && editingTaskId == null && formMode == null && activeMode != null) {
            formMode = activeMode.wireValue
            metadata = automation.change("sessionMode", activeMode.wireValue)
                .change("sessionScopeKey", cronCreatedSessionScope(selectedScopeId)).json
        }
    }
    // A new task needs a model; fill it in once the engine reports the active one.
    val activeModel = modelState?.active.orEmpty()
    LaunchedEffect(activeModel, detail, editingTaskId) {
        if (detail && editingTaskId == null && activeModel.isNotBlank() && automation.model.isBlank()) {
            metadata = automation.change("model", activeModel).json
        }
    }
    LaunchedEffect(initialTaskKey, state.tasks) {
        if (!appliedInitialTask && initialTaskKey != null) {
            state.tasks.firstOrNull { "${it.scope.scopeId}:${it.task.id}" == initialTaskKey }?.let {
                select(it); appliedInitialTask = true
            }
        }
    }
    discardAction?.let { action ->
        ConfirmDiscardCronChanges(
            onDiscard = { discardAction = null; dirty = false; action() },
            onKeepEditing = { discardAction = null },
        )
    }
    // The settings host renders this page inside a scrolling Box, which
    // STACKS its children — without an explicit Column the run history,
    // divider, banners and notices draw on top of the task list.
    Column(verticalArrangement = Arrangement.spacedBy(14.dp), modifier = Modifier.fillMaxWidth()) {
        androidx.activity.compose.BackHandler(enabled = !detail && selectedRunId != null) { selectedRunId = null }
        androidx.activity.compose.BackHandler(enabled = detail) { navigate { detail = false } }
        androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxWidth()) {
            val wide = maxWidth >= 760.dp
            Row(horizontalArrangement = Arrangement.spacedBy(24.dp), modifier = Modifier.fillMaxWidth()) {
                if (!detail || wide) Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                        listOf("all", "active", "paused", "completed").forEach { item ->
                            FilterChip(selected = filter == item, onClick = { filter = item }, label = { Text(cronTaskStatusLabel(item)) })
                        }
                    }
                    OutlinedTextField(query, { query = it }, label = { Text(stringResource(R.string.cron_search_tasks)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
                    Button(onClick = { navigate { create() } }) { Text(stringResource(R.string.common_create)) }
                    if (state.loading) CircularProgressIndicator()
                    val visibleTasks = state.tasks.filter { task ->
                        (filter == "all" || CronAutomation.from(task.task).status == filter) &&
                            (query.isBlank() || "${CronAutomation.from(task.task).name} ${task.task.prompt} ${task.scope.projectName}".contains(query, ignoreCase = true))
                    }
                    visibleTasks.forEach { task ->
                        CronTaskCard(task,
                            onEdit = { navigate { select(task) } },
                            onRunNow = { vm.runNow(task.scope.scopeId, task.task.id) { formError = it } },
                            onDelete = { vm.delete(task.scope.scopeId, task.task.id) { formError = it } },
                        )
                    }
                    if (visibleTasks.isEmpty() && !state.loading && state.errorMessage == null) {
                        if (query.isNotBlank() || filter != "all") {
                            Text(stringResource(R.string.drawer_no_match))
                            TextButton(onClick = { query = ""; filter = "all" }) {
                                Text(stringResource(R.string.drawer_filter_all))
                            }
                        } else {
                            Text(stringResource(R.string.cron_no_tasks_yet), style = MaterialTheme.typography.titleMedium)
                            Text(stringResource(R.string.cron_empty_help), color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    SchedulingSummary(state)
                }
                if (detail) Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { navigate { detail = false } }) { Text(stringResource(R.string.onboarding_back)) }
                        Text(stringResource(if (editingTaskId == null) R.string.cron_new_task_title else R.string.cron_edit_task_title), modifier = Modifier.padding(top = 12.dp), fontWeight = FontWeight.SemiBold)
                    }
                    CronChoice(stringResource(R.string.session_details_status), automation.status, listOf("active", "paused", "completed").map { it to cronTaskStatusLabel(it) }) {
                        change(automation.change("status", it).change("statusReason", null))
                    }
                    automation.statusReason?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    OutlinedTextField(automation.name, { change(automation.change("name", it)) }, label = { Text(stringResource(R.string.cron_task_name)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
                    OutlinedTextField(prompt, { prompt = it; dirty = true }, label = { Text(stringResource(R.string.cron_prompt_field_label)) }, minLines = 3, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
                    Text(stringResource(R.string.session_details_button), color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.sp)
                    androidx.compose.material3.OutlinedCard(
                        modifier = Modifier.fillMaxWidth(),
                        shape = androidx.compose.foundation.shape.RoundedCornerShape(16.dp),
                        colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.surface),
                    ) {
                    CronChoice(stringResource(R.string.cron_runs_in), automation.runMode, listOf("new_session" to stringResource(R.string.cron_run_mode_new_chat), "selected_session" to stringResource(R.string.cron_run_mode_selected_chat), "task_session" to stringResource(R.string.cron_run_mode_task_chat))) {
                        if (it != automation.runMode) {
                            change(automation.change("runMode", it).clearTarget().clearOwnedSession()
                                .change("sessionMode", formMode).change("sessionScopeKey", cronCreatedSessionScope(selectedScopeId)))
                        }
                    }
                    CronChoice(stringResource(R.string.cron_run_project_label), selectedScopeId, state.scopes.map { it.scopeId to if (it.projectId == null) stringResource(R.string.common_none) else it.projectName }, enabled = editingTaskId == null && automation.runMode != "selected_session") {
                        selectedScopeId = it
                        change(automation.change("sessionScopeKey", cronCreatedSessionScope(it)))
                    }
                    if (automation.runMode == "selected_session") {
                        val mode = com.lingxi.code.model.SessionMode.entries.firstOrNull { it.wireValue == formMode }
                        val sessions = if (projects != null && mode != null)
                            cronSessionTargets(projects!!, state.generatedSessions, owners, mode)
                                .filter { editingTaskId == null || it.schedulerScopeId == selectedScopeId }
                        else emptyList()
                        CronChoice(stringResource(R.string.drawer_tab_chat), automation.targetSessionId, sessions.map { it.sessionId to it.label }) { id ->
                            sessions.singleOrNull { it.sessionId == id }?.let { target ->
                                selectedScopeId = target.schedulerScopeId
                                change(automation.withTarget(target))
                            }
                        }
                    }
                    if (editingTaskId != null) OutlinedButton(onClick = {
                        editingTaskId = null
                        metadata = automation.copied().change("sessionMode", formMode)
                            .change("sessionScopeKey", cronCreatedSessionScope(selectedScopeId)).json
                        dirty = true
                    }) { Text(stringResource(R.string.cron_copy_project)) }
                    CronChoice(stringResource(R.string.session_details_model), automation.model, modelState?.available.orEmpty().map { it to (modelState?.details?.get(it)?.displayName ?: it) }) { model ->
                        change(automation.change("model", model).withReasoning(com.lingxi.code.bindings.client.ReasoningSelectionDto.Automatic))
                    }
                    val reasoningOptions = modelState?.details?.get(automation.model)?.reasoningOptions.orEmpty().filter { it.persistable }
                    val choices = reasoningOptions.map { reasoningJson(it.selection).toString() to it.label }
                    CronChoice(stringResource(R.string.model_detail_reasoning), automation.reasoningJson, choices.distinctBy { it.first }, fallbackLabel = cronReasoningLabel(automation.reasoningJson)) { change(automation.change("reasoning", org.json.JSONObject(it))) }
                    CronChoice(stringResource(R.string.settings_notifications), automation.notificationPolicy, listOf("all" to stringResource(R.string.cron_notify_all), "failed" to stringResource(R.string.cron_notify_failed), "none" to stringResource(R.string.composer_effort_off)), divider = false) { change(automation.change("notificationPolicy", it)) }
                    }
                    Text(stringResource(R.string.cron_frequency), fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                        schedulePresets().forEach { preset -> AssistChip(onClick = { cronExpr = preset.cron; recurring = true; dirty = true }, label = { Text(preset.label) }) }
                        AssistChip(onClick = { openOneShotDateTimePicker(context) { cronExpr = it; recurring = false; dirty = true } }, label = { Text(stringResource(R.string.cron_one_time_datetime_button)) })
                    }
                    OutlinedTextField(cronExpr, { cronExpr = it; dirty = true }, label = { Text(stringResource(R.string.cron_advanced_expression_label)) }, singleLine = true, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Switch(recurring, { recurring = it; dirty = true })
                        Text(stringResource(if (recurring) R.string.cron_recurring_toggle else R.string.cron_run_once_toggle))
                    }
                    Text("${stringResource(R.string.cron_time_zone)}: ${ZoneId.systemDefault().id}", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    val validation = stringResource(R.string.cron_form_validation_error)
                    Button(enabled = !submitting, onClick = {
                        val selectedMode = com.lingxi.code.model.SessionMode.entries.firstOrNull { it.wireValue == formMode }
                        if (prompt.isBlank() || cronExpr.isBlank() || automation.model.isBlank() || selectedMode == null ||
                            (automation.runMode == "selected_session" && (automation.targetSessionId.isBlank() ||
                                automation.targetSessionTranscriptPath.isBlank() || automation.targetSessionMode != selectedMode.wireValue ||
                                automation.targetSessionScopeKey.isBlank())) ||
                            (automation.runMode != "selected_session" && (automation.sessionMode != selectedMode.wireValue ||
                                automation.sessionScopeKey != cronCreatedSessionScope(selectedScopeId)))) {
                            formError = validation; return@Button
                        }
                        submitting = true
                        val saveScope = selectedScopeId
                        val saveAutomation = automation
                        val validate: suspend () -> Unit = {
                            val store = requireNotNull(projectStore) { validation }
                            scopeStore.validate()
                            store.validateOwnerIndexes()
                            scopeStore.validate()
                            val currentOwners = scopeStore.readSessionOwners()
                            if (saveAutomation.runMode == "selected_session") {
                                val targets = cronSessionTargets(store.state.value, vm.state.value.generatedSessions, currentOwners, selectedMode)
                                require(targets.count { saveAutomation.matchesTarget(it, saveScope, selectedMode) } == 1) { validation }
                            }
                        }
                        val result: (String?) -> Unit = { error ->
                            submitting = false; formError = error
                            if (error == null) { dirty = false; detail = false }
                        }
                        editingTaskId?.let { vm.update(saveScope, it, cronExpr, prompt, recurring, saveAutomation, validate, result) }
                            ?: vm.create(saveScope, cronExpr, prompt, recurring, saveAutomation, validate, result)
                    }) { Text(stringResource(if (submitting) R.string.audio_settings_saving else R.string.settings_save)) }
                }
            }
        }
        formError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        state.errorMessage?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (!state.exactAlarmAllowed) ExactAlarmBanner()
        HorizontalDivider()
        Text(stringResource(R.string.cron_run_history_section), fontWeight = FontWeight.SemiBold)
        state.history.filter { !detail || editingTaskId == null || (it.scopeId == selectedScopeId && it.taskId == editingTaskId) }.take(50).forEach { run ->
            RunHistoryCard(run, selectedRunId == run.runId, { selectedRunId = if (selectedRunId == run.runId) null else run.runId })
            if (selectedRunId == run.runId && run.sessionId != null) {
                OutlinedButton(onClick = { onOpenSession(run) }) { Text(stringResource(R.string.cron_open_chat)) }
            }
        }
        Text(stringResource(R.string.cron_force_stop_notice), color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 11.sp)
    }
}

@Composable
private fun CronChoice(
    label: String,
    value: String,
    choices: List<Pair<String, String>>,
    enabled: Boolean = true,
    divider: Boolean = true,
    fallbackLabel: String? = null,
    onChange: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val interactive = enabled && choices.isNotEmpty()
    androidx.compose.foundation.layout.Box(Modifier.fillMaxWidth()) {
        Column {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp)
                    .clickable(enabled = interactive, role = androidx.compose.ui.semantics.Role.Button) { expanded = true }
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(label, modifier = Modifier.padding(end = 16.dp), fontSize = 14.sp)
                Text(choices.firstOrNull { it.first == value }?.second ?: fallbackLabel ?: value.ifBlank { stringResource(R.string.settings_parity_choose) },
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f), fontSize = 14.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = androidx.compose.ui.text.style.TextAlign.End)
                if (interactive) Text("⌄", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 10.dp))
            }
            if (divider) HorizontalDivider(modifier = Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f))
        }
        androidx.compose.material3.DropdownMenu(expanded, { expanded = false }) {
            choices.forEach { (id, title) -> androidx.compose.material3.DropdownMenuItem(text = { Text(title) }, onClick = { expanded = false; onChange(id) }) }
        }
    }
}

@Composable
private fun SchedulingSummary(state: AndroidCronRepositoryState) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                if (state.exactAlarmAllowed) {
                    stringResource(R.string.cron_exact_alarm_granted)
                } else {
                    stringResource(R.string.cron_fallback_mode_label)
                },
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                state.nextScheduledAtMs?.let {
                    stringResource(R.string.cron_next_wake_fmt, formatEpochMs(it))
                } ?: stringResource(R.string.cron_no_schedulable_tasks),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 12.sp,
            )
            Text(
                stringResource(
                    R.string.cron_active_queue_summary_fmt,
                    state.activeWorkCount,
                    if (state.networkAvailable) {
                        stringResource(R.string.cron_network_connected)
                    } else {
                        stringResource(R.string.cron_network_waiting)
                    },
                ),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 12.sp,
            )
        }
    }
}

@Composable
private fun CronTaskCard(
    task: AndroidCronTask,
    onEdit: () -> Unit,
    onRunNow: () -> Unit,
    onDelete: () -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onEdit),
        colors = CardDefaults.cardColors(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = CronAutomation.from(task.task).name.ifBlank { task.task.prompt.lineSequence().firstOrNull().orEmpty() }
                        .ifBlank { task.task.id },
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                IconButton(onClick = onRunNow, enabled = task.activeRun == null && task.task.isActive()) {
                    Icon(
                        Icons.Default.PlayArrow,
                        contentDescription = stringResource(R.string.cron_run_now_button),
                    )
                }
                IconButton(onClick = onEdit, enabled = task.activeRun == null) {
                    Icon(
                        Icons.Default.Edit,
                        contentDescription = stringResource(R.string.settings_title_edit),
                    )
                }
                IconButton(onClick = onDelete, enabled = task.activeRun == null) {
                    Icon(
                        Icons.Default.Delete,
                        contentDescription = stringResource(R.string.common_delete),
                    )
                }
            }
            Text(
                task.task.human + if (task.task.recurring) {
                    ""
                } else {
                    " · " + stringResource(R.string.cron_once_only)
                },
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 12.sp,
            )
            Text(
                task.scope.projectName,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 12.sp,
            )
            Text(
                task.task.cron,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
                color = MaterialTheme.colorScheme.primary,
            )
            val automation = CronAutomation.from(task.task)
            Text(cronTaskStatusLabel(automation.status), color = MaterialTheme.colorScheme.primary)
            automation.statusReason?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            val stateText = when {
                task.schedulingMode == CronSchedulingMode.Unsupported ->
                    task.unsupportedReason ?: stringResource(R.string.cron_task_unsupported_default)
                task.activeRun != null -> runStatusLabel(task.activeRun.status)
                task.lastRun != null ->
                    stringResource(R.string.cron_last_run_status_fmt, runStatusLabel(task.lastRun.status))
                task.schedulingMode == CronSchedulingMode.FifteenMinuteFallback ->
                    stringResource(R.string.cron_fifteen_minute_patrol_mode)
                else -> stringResource(R.string.cron_exact_alarm_mode)
            }
            Text(
                buildString {
                    append(stateText)
                    task.task.nextFireMs?.toLong()?.let {
                        append(stringResource(R.string.cron_next_fire_suffix_fmt, formatEpochMs(it)))
                    }
                },
                color = if (task.schedulingMode == CronSchedulingMode.Unsupported) {
                    MaterialTheme.colorScheme.error
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
                fontSize = 11.sp,
            )
        }
    }
}

@Composable
private fun RunHistoryCard(
    run: CronRunRecord,
    expanded: Boolean,
    onClick: () -> Unit,
) {
    OutlinedButton(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Text(
                "${run.projectName} · ${run.prompt.lineSequence().firstOrNull().orEmpty()}",
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                fontWeight = FontWeight.Medium,
            )
            Text(
                stringResource(
                    R.string.cron_run_summary_fmt,
                    runStatusLabel(run.status),
                    formatEpochMs(run.scheduledAtMs),
                    maxOf(1, run.attempt),
                ),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 11.sp,
            )
            if (expanded) {
                Spacer(Modifier.height(6.dp))
                Text(
                    run.resultText ?: run.errorMessage ?: stringResource(R.string.cron_no_output),
                    color = if (run.errorMessage != null) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurface
                    },
                    fontSize = 12.sp,
                )
                run.model?.let { Text("${stringResource(R.string.session_details_model)}: $it", fontSize = 11.sp) }
                Text(
                    "${stringResource(R.string.cron_run_id_label)}: ${run.runId}",
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    fontSize = 10.sp,
                )
            }
        }
    }
}

@Composable
private fun ExactAlarmBanner() {
    val context = LocalContext.current
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                stringResource(R.string.cron_exact_alarm_banner_body),
                fontSize = 13.sp,
            )
            Button(
                onClick = {
                    openExactAlarmSettings(context)
                },
            ) {
                Text(stringResource(R.string.cron_open_alarm_settings_button))
            }
        }
    }
}

private fun openExactAlarmSettings(context: android.content.Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
    runCatching {
        context.startActivity(
            Intent(
                Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

private fun openOneShotDateTimePicker(
    context: android.content.Context,
    onSelected: (String) -> Unit,
) {
    val selected = Calendar.getInstance().apply { add(Calendar.HOUR_OF_DAY, 1) }
    DatePickerDialog(
        context,
        { _, year, month, day ->
            selected.set(Calendar.YEAR, year)
            selected.set(Calendar.MONTH, month)
            selected.set(Calendar.DAY_OF_MONTH, day)
            TimePickerDialog(
                context,
                { _, hour, minute ->
                    selected.set(Calendar.HOUR_OF_DAY, hour)
                    selected.set(Calendar.MINUTE, minute)
                    selected.set(Calendar.SECOND, 0)
                    if (selected.timeInMillis > System.currentTimeMillis()) {
                        onSelected("$minute $hour $day ${month + 1} *")
                    }
                },
                selected.get(Calendar.HOUR_OF_DAY),
                selected.get(Calendar.MINUTE),
                true,
            ).show()
        },
        selected.get(Calendar.YEAR),
        selected.get(Calendar.MONTH),
        selected.get(Calendar.DAY_OF_MONTH),
    ).apply {
        datePicker.minDate = System.currentTimeMillis()
        datePicker.maxDate = System.currentTimeMillis() + 366L * 24L * 60L * 60L * 1000L
        show()
    }
}

private val CRON_TIME_FORMATTER = DateTimeFormatter.ofPattern("MM-dd HH:mm")

private fun formatEpochMs(ms: Long): String =
    Instant.ofEpochMilli(ms)
        .atZone(ZoneId.systemDefault())
        .format(CRON_TIME_FORMATTER)

@Composable
private fun runStatusLabel(status: CronRunStatus): String = when (status) {
    CronRunStatus.Queued -> stringResource(R.string.cron_status_queued)
    CronRunStatus.Running -> stringResource(R.string.chat_status_running)
    CronRunStatus.Succeeded -> stringResource(R.string.cron_status_succeeded)
    CronRunStatus.Failed -> stringResource(R.string.chat_status_failed)
    CronRunStatus.TimedOut -> stringResource(R.string.chat_status_timed_out)
    CronRunStatus.Cancelled -> stringResource(R.string.chat_status_cancelled)
    CronRunStatus.Skipped -> stringResource(R.string.cron_status_skipped)
    CronRunStatus.Interrupted -> stringResource(R.string.chat_result_interrupted)
    CronRunStatus.OutcomeUnknown -> stringResource(R.string.cron_status_outcome_unknown)
}

@Composable
private fun cronTaskStatusLabel(status: String): String = stringResource(when (status) {
    "all" -> R.string.drawer_filter_all
    "active" -> R.string.cron_task_status_active
    "paused" -> R.string.chat_status_paused
    else -> R.string.chat_status_completed
})

@Composable
private fun cronReasoningLabel(value: String): String {
    val selection = org.json.JSONObject(value)
    val id = when (selection.optString("type")) {
        "disabled" -> "disabled"
        "enabled" -> "enabled"
        "level" -> selection.optString("id")
        "token_budget" -> "budget:${selection.optLong("tokens") }"
        else -> "automatic"
    }
    return com.lingxi.code.conversation.effortLabel(id)
}

@Composable
internal fun ConfirmDiscardCronChanges(onDiscard: () -> Unit, onKeepEditing: () -> Unit) {
    androidx.compose.material3.AlertDialog(
        onDismissRequest = onKeepEditing,
        title = { Text(stringResource(R.string.cron_discard_title)) },
        text = { Text(stringResource(R.string.cron_discard_body)) },
        confirmButton = { Button(onClick = onDiscard) { Text(stringResource(R.string.cron_discard)) } },
        dismissButton = { OutlinedButton(onClick = onKeepEditing) { Text(stringResource(R.string.cron_keep_editing)) } },
    )
}
