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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lingxi.code.R
import com.lingxi.code.safety.SharingConsent
import com.lingxi.code.bindings.client.ReasoningSelectionDto
import com.lingxi.code.theme.ConfirmDialog
import java.text.DateFormatSymbols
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
    initialProjectId: String? = null,
    engineSource: com.lingxi.code.conversation.ConversationSource? = null,
    projectStore: com.lingxi.code.project.ProjectStore? = null,
    onOpenSession: (CronRunRecord) -> Unit = {},
    vm: CronManagementViewModel = viewModel(),
    onDetailChanged: (Boolean) -> Unit = {},
    draftDirty: androidx.compose.runtime.MutableState<Boolean>? = null,
) {
    val state by vm.state.collectAsState()
    val activeMode = engineSource?.activeSessionState?.collectAsState()?.value?.mode
    val projects = projectStore?.state?.collectAsState()?.value
    val context = LocalContext.current
    val scopeStore = remember(context) { com.lingxi.code.project.ScopeStateStore(context.applicationContext) }
    val ownerRevision by scopeStore.ownerChanges.collectAsState()
    val lifecycleOwner = LocalLifecycleOwner.current
    var query by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf("all") }
    var templatesExpanded by rememberSaveable { mutableStateOf(false) }
    var detail by rememberSaveable(initialTaskKey, initialPrompt) { mutableStateOf(initialTaskKey != null || initialPrompt != null) }
    var prompt by rememberSaveable { mutableStateOf("") }
    var cronExpr by rememberSaveable { mutableStateOf(CronEditorSchedule.DEFAULT) }
    var draftZone by rememberSaveable { mutableStateOf(ZoneId.systemDefault().id) }
    var reasoningReset by rememberSaveable { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<AndroidCronTask?>(null) }
    var recurring by rememberSaveable { mutableStateOf(true) }
    var expiresAtMs by rememberSaveable { mutableStateOf<Long?>(null) }
    var selectedScopeId by rememberSaveable { mutableStateOf(GLOBAL_CRON_SCOPE_ID) }
    // A no-project task has its own scheduler workspace as well.
    val projectScope = state.scopes.singleOrNull { detail && it.scopeId == selectedScopeId }
    val consentRevision by SharingConsent.revision.collectAsState()
    var reloadCatalog by remember(projectScope) { mutableStateOf(0) }
    var projectModels by remember(projectScope, consentRevision, reloadCatalog) { mutableStateOf<com.lingxi.code.model.EngineModelState?>(null) }
    var loadingModels by remember(projectScope, consentRevision, reloadCatalog) { mutableStateOf(projectScope != null) }
    var useProjectDefault by rememberSaveable { mutableStateOf(true) }
    LaunchedEffect(projectScope, consentRevision, reloadCatalog) {
        if (projectScope != null) {
            // A fast scope change cancels the old lookup without touching a live conversation.
            kotlinx.coroutines.delay(200)
            projectModels = vm.projectModels(projectScope)
            loadingModels = false
        }
    }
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
        draftZone = ZoneId.systemDefault().id
        reasoningReset = false
        editingTaskId = task.task.id
        useProjectDefault = false
        selectedScopeId = task.scope.scopeId
        prompt = task.task.prompt
        cronExpr = task.task.cron
        recurring = task.task.recurring
        expiresAtMs = task.task.expiresAtMs?.toLong()
        val existing = CronAutomation.from(task.task)
        metadata = existing.json
        formMode = if (existing.runMode == "selected_session") existing.targetSessionMode else existing.sessionMode
        detail = true; dirty = false; formError = null
    }
    fun create(template: CronTemplate? = null, projectId: String? = null) {
        editingTaskId = null
        selectedScopeId = projectId ?: GLOBAL_CRON_SCOPE_ID
        useProjectDefault = true
        prompt = template?.let { context.getString(it.instructions) }.orEmpty()
        cronExpr = template?.cron ?: CronEditorSchedule.DEFAULT
        recurring = true
        expiresAtMs = null
        draftZone = ZoneId.systemDefault().id
        reasoningReset = false
        formMode = if (projectId != null) com.lingxi.code.model.SessionMode.Code.wireValue else activeMode?.wireValue
        metadata = CronAutomation.defaults("")
            .change("name", template?.let { context.getString(it.title) })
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
            create(projectId = initialProjectId)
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
            metadata = CronAutomation(metadata).change("sessionMode", activeMode.wireValue)
                .change("sessionScopeKey", cronCreatedSessionScope(selectedScopeId)).json
        }
    }
    // A new task needs a model; fill it in once the engine reports the active one.
    val scopedModels = projectModels
    val activeModel = scopedModels?.active.orEmpty()
    LaunchedEffect(activeModel, detail, editingTaskId, selectedScopeId, projectModels) {
        if (!detail || editingTaskId != null || loadingModels) return@LaunchedEffect
        if ((activeModel.isNotBlank() && CronAutomation(metadata).model.isBlank()) ||
            (useProjectDefault && projectModels != null)) {
            metadata = CronAutomation(metadata).change("model", activeModel)
                .withReasoning(scopedModels?.details?.get(activeModel)?.reasoningSpec?.providerDefault ?: ReasoningSelectionDto.Automatic).json
        }
    }
    val missingLink = stringResource(R.string.cron_link_missing)
    LaunchedEffect(initialTaskKey, state.tasks, state.loading) {
        if (!appliedInitialTask && initialTaskKey != null) {
            val task = state.tasks.singleOrNull { "${it.scope.scopeId}:${it.task.id}" == initialTaskKey }
            if (task != null) {
                select(task)
                appliedInitialTask = true
            } else if (!state.loading) {
                detail = false
                formError = missingLink
                appliedInitialTask = true
            }
        }
    }
    LaunchedEffect(selectedRunId, state.history, state.loading) {
        if (selectedRunId != null && !state.loading && state.history.none { it.runId == selectedRunId }) {
            selectedRunId = null
            formError = missingLink
        }
    }
    // A missing/deleted deep link must never offer to create a new task in another workspace.
    if (initialTaskKey != null && !appliedInitialTask) {
        CircularProgressIndicator()
        return
    }
    discardAction?.let { action ->
        ConfirmDiscardCronChanges(
            onDiscard = { discardAction = null; dirty = false; action() },
            onKeepEditing = { discardAction = null },
        )
    }
    pendingDelete?.let { task ->
        ConfirmDialog(
            onDismiss = { pendingDelete = null },
            title = stringResource(R.string.cron_confirm_delete),
            body = CronAutomation.from(task.task).name.ifBlank { task.task.prompt.lineSequence().first().take(90) },
            destructive = true,
            confirm = stringResource(R.string.common_delete),
            onConfirm = {
                pendingDelete = null
                vm.delete(task.scope.scopeId, task.task.id) { error ->
                    formError = error
                    if (error == null && selectedScopeId == task.scope.scopeId && editingTaskId == task.task.id) {
                        dirty = false
                        detail = false
                    }
                }
            },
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
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Button(onClick = { navigate { create() } }) { Text(stringResource(R.string.common_create)) }
                        TextButton(onClick = { templatesExpanded = !templatesExpanded }) {
                            Text(stringResource(R.string.cron_templates) + if (templatesExpanded) "  ⌃" else "  ⌄")
                        }
                    }
                    if (templatesExpanded) {
                        CronTemplate.entries.forEach { template ->
                            Column(
                                modifier = Modifier.fillMaxWidth().clickable(role = androidx.compose.ui.semantics.Role.Button) {
                                    navigate { create(template); templatesExpanded = false }
                                }.padding(vertical = 8.dp),
                            ) {
                                Text(stringResource(template.title), fontWeight = FontWeight.SemiBold)
                                Text(stringResource(template.instructions), color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                    if (state.loading) CircularProgressIndicator()
                    val visibleTasks = state.tasks.filter { it.matchesFilter(filter, query) }
                    visibleTasks.forEach { task ->
                        CronTaskCard(task,
                            onEdit = { navigate { select(task) } },
                            onRunNow = { vm.runNow(task.scope.scopeId, task.task.id) { formError = it } },
                            onPause = { pause ->
                                navigate {
                                    detail = false
                                    vm.setPaused(task.scope.scopeId, task.task.id, pause) { formError = it }
                                }
                            },
                            onDelete = { pendingDelete = task },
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
                    Text(stringResource(R.string.session_details_button), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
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
                        if (selectedScopeId != it) {
                            selectedScopeId = it
                            useProjectDefault = true
                            change(automation.change("sessionScopeKey", cronCreatedSessionScope(it)).change("model", ""))
                        }
                    }
                    if (automation.runMode == "selected_session") {
                        val mode = com.lingxi.code.model.SessionMode.entries.firstOrNull { it.wireValue == formMode }
                        val sessions = if (projects != null && mode != null)
                            cronSessionTargets(projects!!, state.generatedSessions, owners, mode)
                                .filter { editingTaskId == null || it.schedulerScopeId == selectedScopeId }
                        else emptyList()
                        CronChoice(stringResource(R.string.drawer_tab_chat), automation.targetSessionId, sessions.map { it.sessionId to it.label }) { id ->
                            sessions.singleOrNull { it.sessionId == id }?.let { target ->
                                val config = if (selectedScopeId != target.schedulerScopeId) {
                                    useProjectDefault = true
                                    automation.change("model", "")
                                } else automation
                                selectedScopeId = target.schedulerScopeId
                                change(config.withTarget(target))
                            }
                        }
                    }
                    if (editingTaskId != null) OutlinedButton(onClick = {
                        editingTaskId = null
                        metadata = automation.copied().change("sessionMode", formMode)
                            .change("sessionScopeKey", cronCreatedSessionScope(selectedScopeId)).json
                        dirty = true
                    }) { Text(stringResource(R.string.cron_copy_project)) }
                    val choicesForScope = scopedModels?.available.orEmpty()
                    val modelChoices = remember(scopedModels) {
                        choicesForScope.map {
                            val details = scopedModels?.details?.get(it)
                            it to if (details == null) it else "${details.displayName} · ${details.providerLabel}"
                        }
                    }
                    CronChoice(stringResource(R.string.session_details_model), automation.model, modelChoices,
                        enabled = !loadingModels, modelPicker = true) { model ->
                        useProjectDefault = false
                        val details = scopedModels?.details?.get(model)
                        val supported = details?.reasoningSpec?.options?.map { it.selection }
                            ?: details?.reasoningOptions.orEmpty().map { it.selection }
                        val next = automation.selectingModel(model, supported,
                            details?.reasoningSpec?.providerDefault ?: ReasoningSelectionDto.Automatic)
                        if (next != automation) {
                            reasoningReset = next.reasoningJson != automation.reasoningJson
                            change(next)
                        }
                    }
                    if (projectScope != null) {
                        val hint = when {
                            loadingModels -> R.string.remote_loading
                            projectModels == null -> R.string.cron_project_models_unavailable
                            choicesForScope.isEmpty() || (automation.model.isNotBlank() && automation.model !in choicesForScope) ->
                                R.string.provider_account_model_no_eligible
                            else -> null
                        }
                        if (hint != null) Text(stringResource(hint), style = MaterialTheme.typography.bodySmall)
                        if (!loadingModels && projectModels == null) {
                            TextButton(enabled = !submitting, onClick = {
                                // Consent changes only refresh the read-only catalog. They cannot submit the draft.
                                if (SharingConsent.admit()) reloadCatalog++
                            }) { Text(stringResource(R.string.cron_authorize_project_models)) }
                        }
                    }
                    val reasoningOptions = scopedModels?.details?.get(automation.model)?.reasoningOptions.orEmpty().filter { it.persistable }
                    val choices = reasoningOptions.map { reasoningJson(it.selection).toString() to it.label }
                    CronChoice(stringResource(R.string.model_detail_reasoning), automation.reasoningJson, choices.distinctBy { it.first }, fallbackLabel = cronReasoningLabel(automation.reasoningJson)) {
                        useProjectDefault = false
                        reasoningReset = false
                        change(automation.change("reasoning", org.json.JSONObject(it)))
                    }
                    val range = scopedModels?.details?.get(automation.model)?.reasoningSpec?.budgetRange
                    val reasoning = org.json.JSONObject(automation.reasoningJson)
                    if (range != null && reasoning.optString("type") == "token_budget") {
                        CronBudgetField(reasoning.optLong("tokens").toULong(), range.minTokens, range.maxTokens) {
                            useProjectDefault = false
                            change(automation.withReasoning(ReasoningSelectionDto.TokenBudget(it)))
                        }
                    }
                    if (reasoningReset) Text(stringResource(R.string.cron_reasoning_reset), style = MaterialTheme.typography.bodySmall)
                    CronChoice(stringResource(R.string.settings_notifications), automation.notificationPolicy, listOf("all" to stringResource(R.string.cron_notify_all), "failed" to stringResource(R.string.cron_notify_failed), "none" to stringResource(R.string.composer_effort_off)), divider = false) { change(automation.change("notificationPolicy", it)) }
                    }
                    CronTimingFields(cronExpr, editingTaskId, onChange = { value, repeat ->
                        cronExpr = value
                        if (repeat != null) recurring = repeat
                        dirty = true
                    })
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Switch(recurring, { recurring = it; dirty = true })
                        Text(stringResource(if (recurring) R.string.cron_recurring_toggle else R.string.cron_run_once_toggle))
                    }
                    val advice = remember(cronExpr, recurring) { CronTimingAdvice.forSchedule(cronExpr, recurring) }
                    CronExpiryFields(expiresAtMs, advice?.days ?: 30) { expiresAtMs = it; dirty = true }
                    if (advice != null) {
                        Row {
                            TextButton(onClick = {
                                expiresAtMs = System.currentTimeMillis() + advice.days * 86_400_000L
                                dirty = true
                            }) { Text(stringResource(if (advice.days == 1) R.string.cron_expiry_one_day else R.string.cron_expiry_seven_days)) }
                            advice.slower?.let { slower ->
                                TextButton(onClick = { cronExpr = slower; dirty = true }) {
                                    Text(stringResource(R.string.cron_use_15_minute_interval))
                                }
                            }
                        }
                    }
                    Text("${stringResource(R.string.cron_time_zone)}: $draftZone", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    val validation = stringResource(R.string.cron_form_validation_error)
                    val changedZone = stringResource(R.string.cron_timezone_changed)
                    val invalidExpiry = stringResource(R.string.cron_invalid_expiry)
                    Button(enabled = !submitting && !loadingModels, onClick = {
                        if (automation.status == "active" && expiresAtMs?.let { it <= System.currentTimeMillis() } == true) {
                            formError = invalidExpiry; return@Button
                        }
                        if (draftZone != ZoneId.systemDefault().id) {
                            formError = changedZone; return@Button
                        }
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
                        val saveZone = draftZone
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
                            require(saveZone == ZoneId.systemDefault().id) { changedZone }
                        }
                        val result: (String?) -> Unit = { error ->
                            submitting = false; formError = error
                            if (error == null) { dirty = false; detail = false }
                        }
                        editingTaskId?.let { vm.update(saveScope, it, cronExpr, prompt, recurring, saveAutomation, expiresAtMs, validate, result) }
                            ?: vm.create(saveScope, cronExpr, prompt, recurring, saveAutomation, expiresAtMs, validate, result)
                    }) { Text(stringResource(if (submitting) R.string.audio_settings_saving else R.string.settings_save)) }
                }
            }
        }
        formError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        state.errorMessage?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (!state.exactAlarmAllowed) ExactAlarmBanner()
        HorizontalDivider()
        Text(stringResource(R.string.cron_run_history_section), fontWeight = FontWeight.SemiBold)
        state.history.filter { !detail || editingTaskId == null || (it.scopeId == selectedScopeId && it.taskId == editingTaskId) }
            .visibleCronHistory(selectedRunId).forEach { run ->
            RunHistoryCard(run, selectedRunId == run.runId, { selectedRunId = if (selectedRunId == run.runId) null else run.runId })
            if (selectedRunId == run.runId && run.sessionId != null) {
                OutlinedButton(onClick = { onOpenSession(run) }) { Text(stringResource(R.string.cron_open_chat)) }
            }
        }
        Text(stringResource(R.string.cron_force_stop_notice), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun CronTimingFields(
    expression: String,
    taskId: String?,
    onChange: (String, Boolean?) -> Unit,
) {
    val context = LocalContext.current
    val schedule = remember(expression) { CronEditorSchedule.parse(expression) }
    var custom by rememberSaveable(taskId) { mutableStateOf(false) }
    val frequency = if (custom) CronFrequency.Custom else schedule.frequency
    CronChoice(stringResource(R.string.cron_frequency), frequency.name, listOf(
        CronFrequency.Daily.name to stringResource(R.string.cron_daily),
        CronFrequency.Weekdays.name to stringResource(R.string.cron_weekdays),
        CronFrequency.Weekly.name to stringResource(R.string.cron_weekly),
        CronFrequency.Custom.name to stringResource(R.string.cron_custom),
    )) {
        val chosen = CronFrequency.valueOf(it)
        custom = chosen == CronFrequency.Custom
        if (chosen != schedule.frequency) schedule.copy(frequency = chosen).expression?.let { value -> onChange(value, null) }
    }
    if (frequency == CronFrequency.Weekly) {
        val names = DateFormatSymbols.getInstance(context.resources.configuration.locales[0]).weekdays
        CronChoice(stringResource(R.string.cron_weekday), schedule.weekday.toString(),
            listOf(1, 2, 3, 4, 5, 6, 0).map { it.toString() to names[it + 1] }) { day ->
            schedule.copy(weekday = day.toInt()).expression?.let { onChange(it, null) }
        }
    }
    if (frequency != CronFrequency.Custom) {
        val clock = java.time.LocalTime.of(schedule.hour, schedule.minute).format(DateTimeFormatter.ofPattern("HH:mm"))
        TextButton(onClick = {
            TimePickerDialog(context, { _, hour, minute ->
                schedule.copy(hour = hour, minute = minute).expression?.let { onChange(it, null) }
            }, schedule.hour, schedule.minute, true).show()
        }) { Text("${stringResource(R.string.cron_time)}  $clock") }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
        schedulePresets().forEach { preset ->
            AssistChip(onClick = { custom = false; onChange(preset.cron, true) }, label = { Text(preset.label) })
        }
        AssistChip(onClick = { openOneShotDateTimePicker(context) { custom = true; onChange(it, false) } },
            label = { Text(stringResource(R.string.cron_one_time_datetime_button)) })
    }
    OutlinedTextField(expression, { custom = true; onChange(it, null) },
        label = { Text(stringResource(R.string.cron_advanced_expression_label)) }, singleLine = true,
        modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
}

@Composable
private fun CronChoice(
    label: String,
    value: String,
    choices: List<Pair<String, String>>,
    enabled: Boolean = true,
    divider: Boolean = true,
    fallbackLabel: String? = null,
    modelPicker: Boolean = false,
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
                Text(label, modifier = Modifier.padding(end = 16.dp), style = MaterialTheme.typography.bodyMedium)
                Text(choices.firstOrNull { it.first == value }?.second ?: fallbackLabel ?: value.ifBlank { stringResource(R.string.settings_parity_choose) },
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = androidx.compose.ui.text.style.TextAlign.End)
                if (interactive) Text("⌄", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 10.dp))
            }
            if (divider) HorizontalDivider(modifier = Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f))
        }
        if (modelPicker && expanded && interactive) {
            var query by remember { mutableStateOf("") }
            val matching = remember(choices, query) {
                val search = query.trim()
                choices.filter { it.first.contains(search, ignoreCase = true) || it.second.contains(search, ignoreCase = true) }
            }
            com.lingxi.code.components.ModelSelectionSheet(label, onDismiss = { expanded = false }) {
                OutlinedTextField(query, { query = it }, label = { Text(stringResource(R.string.composer_search_models_placeholder)) },
                    singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp), colors = lingxiOutlinedColors())
                LazyColumn(Modifier.weight(1f)) {
                    if (matching.isEmpty()) item { Text(stringResource(R.string.composer_no_matching_models), Modifier.padding(20.dp)) }
                    items(matching) { (id, title) ->
                        Column(Modifier.fillMaxWidth().clickable { expanded = false; onChange(id) }.padding(horizontal = 20.dp, vertical = 12.dp)) {
                            Text(title, color = if (value == id) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                            if (title != id) Text(id, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        } else if (!modelPicker) androidx.compose.material3.DropdownMenu(expanded, { expanded = false }) {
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
                style = MaterialTheme.typography.bodySmall,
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
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

@Composable
private fun CronTaskCard(
    task: AndroidCronTask,
    onEdit: () -> Unit,
    onRunNow: () -> Unit,
    onPause: (Boolean) -> Unit,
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
                    style = MaterialTheme.typography.bodyMedium,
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
                style = MaterialTheme.typography.bodySmall,
            )
            Text(
                task.scope.projectName,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
            Text(
                task.task.cron,
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
            )
            val automation = CronAutomation.from(task.task)
            val expired = task.task.isExpired()
            task.task.expiresAtMs?.let { end ->
                val label = stringResource(if (expired) R.string.cron_expired else R.string.cron_expires)
                Text("$label · ${formatExpiry(end.toLong())}", style = MaterialTheme.typography.bodySmall)
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(cronTaskStatusLabel(automation.status), color = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.weight(1f))
                val active = automation.status == "active"
                if (active || (!expired && automation.status == "paused")) {
                    TextButton(onClick = { onPause(active) }) {
                        Text(stringResource(if (active) R.string.cron_pause else R.string.cron_resume))
                    }
                }
            }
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
                    task.task.nextFireMs?.takeIf { !expired && automation.status == "active" && automation.statusReason == null &&
                            task.schedulingMode != CronSchedulingMode.Unsupported }?.toLong()?.let {
                        append(stringResource(R.string.cron_next_fire_suffix_fmt, formatEpochMs(it)))
                    }
                },
                color = if (task.schedulingMode == CronSchedulingMode.Unsupported) {
                    MaterialTheme.colorScheme.error
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
                style = MaterialTheme.typography.bodySmall,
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
                style = MaterialTheme.typography.bodySmall,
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
                    style = MaterialTheme.typography.bodySmall,
                )
                run.model?.let { Text("${stringResource(R.string.session_details_model)}: $it", style = MaterialTheme.typography.bodySmall) }
                Text(
                    "${stringResource(R.string.cron_run_id_label)}: ${run.runId}",
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall,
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
                style = MaterialTheme.typography.bodySmall,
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

private fun formatExpiry(ms: Long): String = Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault())
    .format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))

@Composable
private fun CronBudgetField(tokens: ULong, min: ULong, max: ULong, onChange: (ULong) -> Unit) {
    var text by remember(tokens, min, max) { mutableStateOf(tokens.toString()) }
    val selected = text.toULongOrNull()?.takeIf { it in min..max }
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 16.dp)) {
        OutlinedTextField(text, { text = it.filter(Char::isDigit).take(20) },
            label = { Text(stringResource(R.string.cron_token_budget)) },
            supportingText = { Text(stringResource(R.string.composer_reasoning_budget_range_fmt, min.toString(), max.toString())) },
            keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Number),
            singleLine = true, modifier = Modifier.weight(1f), colors = lingxiOutlinedColors())
        TextButton(enabled = selected != null && selected != tokens, onClick = { selected?.let(onChange) }) {
            Text(stringResource(R.string.composer_reasoning_apply_budget))
        }
    }
}

@Composable
private fun CronExpiryFields(expiresAtMs: Long?, defaultDays: Int, onChange: (Long?) -> Unit) {
    val context = LocalContext.current
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(stringResource(R.string.cron_expires), modifier = Modifier.weight(1f))
        FilterChip(selected = expiresAtMs == null, onClick = { onChange(null) },
            label = { Text(stringResource(R.string.cron_no_expiry)) })
        TextButton(onClick = {
            val seed = Calendar.getInstance().apply {
                if (expiresAtMs != null && expiresAtMs > timeInMillis) timeInMillis = expiresAtMs
                else add(Calendar.DAY_OF_YEAR, defaultDays)
            }
            openCronDateTimePicker(context, seed, limitToYear = false) { onChange(it.timeInMillis) }
        }) { Text(expiresAtMs?.let(::formatExpiry) ?: stringResource(R.string.cron_end_date)) }
    }
}

private fun openOneShotDateTimePicker(context: android.content.Context, onSelected: (String) -> Unit) {
    val seed = Calendar.getInstance().apply { add(Calendar.HOUR_OF_DAY, 1) }
    openCronDateTimePicker(context, seed, limitToYear = true) {
        onSelected("${it.get(Calendar.MINUTE)} ${it.get(Calendar.HOUR_OF_DAY)} ${it.get(Calendar.DAY_OF_MONTH)} ${it.get(Calendar.MONTH) + 1} *")
    }
}

private fun openCronDateTimePicker(
    context: android.content.Context,
    selected: Calendar,
    limitToYear: Boolean,
    onSelected: (Calendar) -> Unit,
) {
    DatePickerDialog(
        context,
        { _, year, month, day ->
            TimePickerDialog(
                context,
                { _, hour, minute ->
                    selected.clear()
                    selected.isLenient = false
                    selected.set(year, month, day, hour, minute, 0)
                    if (runCatching { selected.timeInMillis }.getOrNull()?.let { it > System.currentTimeMillis() } == true) {
                        onSelected(selected)
                    } else if (!limitToYear) {
                        android.widget.Toast.makeText(context, R.string.cron_invalid_expiry, android.widget.Toast.LENGTH_SHORT).show()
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
        if (limitToYear) datePicker.maxDate = System.currentTimeMillis() + 366L * 24L * 60L * 60L * 1000L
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
