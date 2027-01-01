package com.lingxi.code.apps

import androidx.compose.foundation.background
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Storefront
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.components.UiTags
import com.lingxi.code.components.blockTouchesBehind
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.lingxi.code.theme.lingxiOutlinedColors

@Composable
fun UnifiedAppsPage(apps: UnifiedLocalApps, onBack: () -> Unit, onOpen: (String) -> Unit, onDetails: (String) -> Unit,
    onAuthoring: (String?, String, AuthoringDirectory?) -> Unit, onRemoteApps: () -> Unit,
    pendingAuthoring: List<PendingAuthoringRecovery> = emptyList(),
    onRecoverAuthoring: (PendingAuthoringRecovery) -> Unit = {}, canStartAuthoring: () -> Boolean = { false },
    captureImportTicket: () -> String? = { null },
    takeImportTicket: (String) -> AppAuthoringOperationHost? = { null }) {
    val context = LocalContext.current
    val state by apps.state.collectAsState()
    val scope = rememberCoroutineScope()
    var query by rememberSaveable { mutableStateOf("") }
    var name by rememberSaveable { mutableStateOf("") }
    var creating by rememberSaveable { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var nameError by remember { mutableStateOf(false) }
    var requiresCode by remember { mutableStateOf(false) }
    var importTicket by rememberSaveable { mutableStateOf<String?>(null) }
    fun authoringAction(block: () -> Unit) { if (canStartAuthoring()) block() else requiresCode = true }
    fun action(block: suspend () -> Unit) { scope.launch { busy = true; error = null; try { block() } catch (e: Exception) { error = e.message } finally { busy = false } } }
    val importSource = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val ticket = importTicket
        importTicket = null
        dispatchAuthoringPickerResult(ticket, uri, takeImportTicket, start = { operation, selected ->
            busy = true
            operation.launch(work = { apps.importArchive(selected, com.lingxi.code.model.SessionMode.Code) }) { result, current ->
                busy = false
                if (current) result.onSuccess { onDetails(it.id) }.onFailure {
                    error = if (isAppDevelopmentCodeRequired(it)) context.getString(R.string.local_app_development_requires_code) else it.message
                }
            }
        }, missing = { requiresCode = true })
    }
    LaunchedEffect(Unit) { apps.refresh() }
    Column(Modifier.fillMaxSize().background(LingXiTheme.palette.windowBg).blockTouchesBehind().windowInsetsPadding(WindowInsets.systemBars).testTag(UiTags.APPS_PAGE)) {
        PageTopBar(title = stringResource(R.string.local_app_v2_title), onBack = onBack, trailing = {
            IconButton(onClick = { try { LocalAppBrowser.open(context, apps.market.browseUrl) } catch (e: Exception) { error = e.message } }) {
                Icon(Icons.Outlined.Storefront, contentDescription = stringResource(R.string.local_app_v2_market))
            }
        })
        BotMarketHandoff.pending(context)?.let { pending ->
            TextButton(onClick = {
                context.startActivity(android.content.Intent(context, com.lingxi.code.MainActivity::class.java)
                    .setAction(android.content.Intent.ACTION_VIEW).setData(android.net.Uri.parse(pending.desktopUrl))
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }, modifier = Modifier.padding(horizontal = 16.dp)) { Text("Resume Desktop Bot download") }
        }
        TextButton(onClick = onRemoteApps, modifier = Modifier.padding(horizontal = 16.dp)) { Text(stringResource(R.string.remote_apps_browse)) }
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            TextButton(onClick = { authoringAction { creating = true } }) { Text(stringResource(R.string.local_app_v2_create)) }
            TextButton(enabled = !busy, onClick = { authoringAction {
                val ticket = captureImportTicket()
                if (ticket == null) requiresCode = true else {
                    importTicket = ticket
                    try { importSource.launch(arrayOf("application/zip", "application/x-zip-compressed")) }
                    catch (failure: Exception) {
                        takeImportTicket(ticket)
                        importTicket = null
                        error = failure.message
                    }
                }
            } }) { Text(stringResource(R.string.local_app_v2_import_source)) }
            TextButton(onClick = { action { apps.refresh() } }) { Text(stringResource(R.string.local_app_v2_refresh)) }
        }
        if (busy || state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        (error ?: state.error)?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp)) }
        OutlinedTextField(query, { query = it }, label = { Text(stringResource(R.string.local_app_v2_search)) }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), colors = lingxiOutlinedColors())
        val visibleApps = state.apps.filter { query.isBlank() || it.name.contains(query, true) }
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            items(pendingAuthoring, key = { "pending-authoring:${it.selectionId}" }) { pending ->
                ElevatedCard(Modifier.fillMaxWidth().testTag("pending-authoring:${pending.selectionId}")) {
                    Column(Modifier.padding(16.dp)) {
                        Text(pending.name, style = MaterialTheme.typography.titleMedium)
                        TextButton(onClick = { authoringAction { onRecoverAuthoring(pending) } }) {
                            Text(stringResource(R.string.local_app_authoring_recover))
                        }
                    }
                }
            }
            if (visibleApps.isEmpty() && !state.loading && !busy && error == null && state.error == null) {
                item {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            stringResource(if (query.isBlank()) R.string.local_app_empty_title else R.string.apps_market_empty),
                            style = MaterialTheme.typography.titleMedium,
                        )
                        if (query.isBlank()) Text(stringResource(R.string.local_app_empty_body),
                            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            items(visibleApps, key = { it.id }) { app ->
                ElevatedCard(Modifier.fillMaxWidth().testTag(UiTags.appTile(app.id))) {
                    Column(Modifier.padding(16.dp)) {
                        Text(app.name, style = MaterialTheme.typography.titleMedium)
                        Text(app.summary, style = MaterialTheme.typography.bodyMedium)
                        Text(stringResource(R.string.local_app_v2_revision, app.currentRevision) + if (app.latestRevision > app.currentRevision) stringResource(R.string.local_app_v2_update_pending, app.latestRevision) else "", style = MaterialTheme.typography.labelMedium)
                        Row {
                            TextButton(onClick = { onOpen(app.id) }) { Text(stringResource(R.string.local_app_v2_open)) }
                            TextButton(onClick = { onDetails(app.id) }) { Text(stringResource(R.string.local_app_v2_manage)) }
                            TextButton(onClick = { authoringAction { onAuthoring(app.id, app.name, null) } }) { Text(stringResource(R.string.local_app_v2_develop)) }
                        }
                    }
                }
            }
        }
    }
    if (creating) AlertDialog(onDismissRequest = { if (!busy) creating = false }, title = { Text(stringResource(R.string.local_app_v2_create)) }, text = {
        Column {
            Text(stringResource(R.string.local_app_v2_create_note))
            OutlinedTextField(name, { name = it; nameError = false }, label = { Text(stringResource(R.string.local_app_v2_name)) },
                singleLine = true, isError = nameError,
                colors = lingxiOutlinedColors())
            if (nameError) Text(stringResource(R.string.local_app_authoring_name_invalid), color = MaterialTheme.colorScheme.error)
        }
    }, confirmButton = { TextButton(enabled = name.isNotBlank() && !busy, onClick = { authoringAction {
        val requestedName = name.trim()
        if (!validAuthoringName(requestedName)) nameError = true
        else { creating = false; onAuthoring(null, requestedName, null) }
    } }) { Text(stringResource(R.string.local_app_v2_create_confirm)) } }, dismissButton = { TextButton(onClick = { creating = false }) { Text(stringResource(R.string.local_app_v2_cancel)) } })
    RequiresCodeDialog(requiresCode) { requiresCode = false }
}

/** A log refresh is a read, not a mutation requiring a details reload. */
internal suspend fun readLatestAppLogs(
    appId: String,
    history: suspend (String) -> List<AppRun>,
    read: suspend (String, String) -> String,
): Pair<List<AppRun>, String> {
    val runs = history(appId)
    return runs to runs.lastOrNull()?.let { read(appId, it.runId) }.orEmpty()
}

@Composable
fun UnifiedAppDetailsPage(apps: UnifiedLocalApps, appId: String, onBack: () -> Unit, onOpen: (String) -> Unit,
    onAuthoring: (String?, String, AuthoringDirectory?) -> Unit, onRestoreAuthoring: (String, String, Boolean, Long) -> Unit,
    canStartAuthoring: () -> Boolean = { false }, captureOperation: () -> AppAuthoringOperationHost? = { null },
    captureNavigation: () -> (() -> Boolean) = { { true } }) {
    val scope = rememberCoroutineScope()
    var record by remember(appId) { mutableStateOf<AppRecord?>(null) }
    var releases by remember(appId) { mutableStateOf<List<AppRelease>>(emptyList()) }
    var runs by remember(appId) { mutableStateOf<List<AppRun>>(emptyList()) }
    var logs by remember(appId) { mutableStateOf("") }
    var readingLogs by remember(appId) { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var requiresCode by remember { mutableStateOf(false) }
    fun authoringAction(block: () -> Unit) { if (canStartAuthoring()) block() else requiresCode = true }
    var deleting by remember { mutableStateOf(false) }
    var pendingRelease by remember { mutableStateOf<AppRelease?>(null) }
    var publication by remember { mutableStateOf<AppMarketPublication?>(null) }
    var publicationStatus by remember { mutableStateOf<String?>(null) }
    var agentRelease by remember(appId) { mutableStateOf<AppRelease?>(null) }
    var serving by remember(appId) { mutableStateOf<AppRun?>(null) }
    var agentTasks by remember(appId) { mutableStateOf<List<AppAgentTask>>(emptyList()) }
    var agentTasksError by remember(appId) { mutableStateOf<String?>(null) }
    var dataDirectory by remember(appId) { mutableStateOf("") }
    var sourceExport by remember(appId) { mutableStateOf<AppSourceExport?>(null) }
    val context = LocalContext.current
    var permissionRevision by remember { mutableIntStateOf(0) }
    suspend fun reloadAgentTasks(release: AppRelease?) {
        if (release == null || "agent" !in release.capabilities) {
            agentTasks = emptyList()
            agentTasksError = null
            return
        }
        try {
            agentTasks = apps.agentTasks(appId, release.revision)
            agentTasksError = null
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            agentTasksError = failure.message ?: failure.toString()
        }
    }
    LaunchedEffect(appId, readingLogs) {
        if (!readingLogs) return@LaunchedEffect
        val previous = runs
        try {
            val (history, text) = readLatestAppLogs(appId, apps::runs, apps::logs)
            if (readingLogs && !busy && runs === previous) {
                runs = history
                logs = text
            }
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (readingLogs) error = failure.message
        } finally {
            readingLogs = false
        }
    }
    suspend fun reload() {
        readingLogs = false
        record = apps.get(appId)
        releases = apps.releases(appId)
        runs = apps.runs(appId)
        serving = (apps.request("status", appId) as org.json.JSONObject).optJSONObject("run")?.appRun()
        dataDirectory = withContext(Dispatchers.IO) { apps.guestPath((apps.request("layout", appId) as org.json.JSONObject).getString("dataPath")) }
        reloadAgentTasks(releases.firstOrNull { it.revision == record?.currentRevision })
    }
    fun action(block: suspend () -> Unit) { scope.launch { busy = true; error = null; try { block(); reload() } catch (e: Exception) { error = e.message } finally { busy = false } } }
    fun <T> authoringWork(work: suspend () -> T, onSuccess: (T) -> Unit) {
        val operation = captureOperation()
        if (operation == null) { requiresCode = true; return }
        busy = true
        error = null
        operation.launch(work) { result, current ->
            busy = false
            if (current) result.onSuccess(onSuccess).onFailure {
                error = if (isAppDevelopmentCodeRequired(it)) context.getString(R.string.local_app_development_requires_code) else it.message
            }
        }
    }
    val exportSource = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        val prepared = sourceExport; sourceExport = null
        if (prepared == null) { if (uri != null) error = context.getString(R.string.local_app_v2_export_interrupted) }
        else action { try {
            if (uri != null) withContext(Dispatchers.IO) {
                context.contentResolver.openOutputStream(uri)?.use { output -> prepared.archive.inputStream().use { input -> input.copyTo(output) } }
                    ?: error("Unable to write source archive")
            }
        } finally { withContext(Dispatchers.IO) { prepared.close() } } }
    }
    LaunchedEffect(appId) { try { reload() } catch (e: Exception) { error = e.message } }
    Column(Modifier.fillMaxSize().background(LingXiTheme.palette.windowBg).blockTouchesBehind().windowInsetsPadding(WindowInsets.systemBars)) {
        PageTopBar(title = record?.name ?: stringResource(R.string.local_app_v2_title), onBack = onBack)
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            error?.let { item { Text(it, color = MaterialTheme.colorScheme.error) } }
            val app = record
            if (app != null) {
                item { com.lingxi.code.bots.BotReachButton(com.lingxi.code.bots.BotReachTarget.App(app.id, app.currentRevision)) }
                item { Text(app.summary); Text(serving?.phase ?: runs.lastOrNull()?.phase ?: "stopped", style = MaterialTheme.typography.labelMedium) }
                item { Row { TextButton(onClick = { onOpen(appId) }) { Text(stringResource(R.string.local_app_v2_open)) }; TextButton(onClick = { authoringAction { onAuthoring(appId, app.name, null) } }) { Text(stringResource(R.string.local_app_v2_develop)) }; TextButton(enabled = !busy, onClick = { action { apps.stop(appId) } }) { Text(stringResource(R.string.local_app_v2_stop)) } } }
                item { Row { TextButton(enabled = !busy, onClick = { action { apps.start(appId, "restart") } }) { Text(stringResource(R.string.local_app_v2_restart)) }; TextButton(enabled = !busy, onClick = { action { apps.repair(appId) } }) { Text(stringResource(R.string.local_app_v2_repair)) }; TextButton(enabled = !busy, onClick = { action { apps.revoke(appId); permissionRevision++ } }) { Text(stringResource(R.string.local_app_v2_revoke)) } } }
                item { Text(stringResource(R.string.local_app_v2_repair_note), style = MaterialTheme.typography.bodySmall) }
                item {
                    Text(stringResource(R.string.local_app_v2_data), style = MaterialTheme.typography.titleMedium)
                    Text(dataDirectory, style = MaterialTheme.typography.bodySmall)
                    Text(stringResource(R.string.local_app_v2_data_note), style = MaterialTheme.typography.bodySmall)
                    TextButton(enabled = !busy && sourceExport == null, onClick = { action {
                        val prepared = apps.sourceArchive(appId, app.currentRevision); sourceExport = prepared
                        try { exportSource.launch("${app.name.replace(Regex("[^\\p{L}\\p{N} _-]"), "_").take(60)}-v${app.currentRevision}.zip") }
                        catch (failure: Exception) { sourceExport = null; withContext(Dispatchers.IO) { prepared.close() }; throw failure }
                    } }) { Text(stringResource(R.string.local_app_v2_export_source)) }
                }
                item {
                    TextButton(enabled = !busy, onClick = { authoringAction {
                        authoringWork(work = { apps.market.publisher.prepare(appId, com.lingxi.code.model.SessionMode.Code) }) {
                            publication = it
                        }
                    } }) { Text(stringResource(R.string.local_app_v2_publish_market)) }
                    publicationStatus?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                    TextButton(onClick = {
                        val root = java.net.URI(com.lingxi.code.BuildConfig.LOCAL_APP_MARKET_API_ROOT)
                        val address = java.net.URI(root.scheme, root.authority, "/mine", null, null).toString()
                        context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(address)))
                    }) { Text(stringResource(R.string.local_app_v2_manage_publications)) }
                }
                app.marketOrigin?.takeIf { it.remixedFrom == null }?.let { market -> item { TextButton(enabled = !busy, onClick = { action {
                    val updated = apps.market.install(market.appId, app)
                    if (updated.latestRevision > updated.currentRevision) {
                        val candidate = apps.release(appId, updated.latestRevision)
                        if (candidate.executesCode && candidate.digest !in updated.executionGrants) pendingRelease = candidate
                    }
                } }) { Text(stringResource(R.string.local_app_v2_update)) } } }
                item { Text(stringResource(R.string.local_app_v2_versions), style = MaterialTheme.typography.titleMedium) }
                items(releases, key = { it.revision }) { release ->
                    ListItem(headlineContent = { Text(stringResource(R.string.local_app_v2_revision, release.revision)) }, supportingContent = { Text(release.digest.take(16)) }, trailingContent = {
                        if (release.revision != app.currentRevision) TextButton(enabled = !busy, onClick = { if (release.executesCode && release.digest !in app.executionGrants) pendingRelease = release else action { apps.activate(appId, release.revision) } }) { Text(stringResource(R.string.local_app_v2_activate)) }
                    })
                }
                val release = releases.firstOrNull { it.revision == app.currentRevision }
                if (release != null) {
                    item { Text("浏览器使用期间通过运行通知保留本地服务。停止应用会停止服务与 Agent 任务。", style = MaterialTheme.typography.bodySmall) }
                    item { TextButton(onClick = { authoringAction {
                        onRestoreAuthoring(appId, app.name, app.marketOrigin?.remixedFrom == null && app.marketOrigin != null, release.revision)
                    } }) { Text(stringResource(if (app.marketOrigin != null && app.marketOrigin.remixedFrom == null) R.string.local_app_v2_remix else R.string.local_app_v2_restore)) } }
                    if ("agent" in release.capabilities) {
                        item {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(stringResource(R.string.local_app_v2_agent_tasks), style = MaterialTheme.typography.titleMedium)
                                TextButton(enabled = !busy, onClick = { scope.launch { reloadAgentTasks(release) } }) { Text(stringResource(R.string.local_app_v2_agent_tasks_refresh)) }
                            }
                            TextButton(onClick = { agentRelease = release }) { Text("Agent 模型与工具授权") }
                            agentTasksError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                            if (agentTasks.isEmpty() && agentTasksError == null) Text(stringResource(R.string.local_app_v2_agent_tasks_empty), style = MaterialTheme.typography.bodySmall)
                        }
                        items(agentTasks, key = { it.runId }) { task ->
                            AgentTaskCard(task = task, enabled = !busy, onCancel = {
                                action { apps.cancelAgentTask(appId, release.revision, task.runId) }
                            })
                        }
                    }
                    item { Text(stringResource(R.string.local_app_v2_permissions), style = MaterialTheme.typography.titleMedium) }
                    item { Text("相机、麦克风、照片和文件由外部浏览器处理。请在浏览器的网站权限中管理授权和清除站点数据；灵犀不会代替浏览器授予或撤销这些权限。", style = MaterialTheme.typography.bodySmall) }
                }
                item {
                    Row {
                        Text(stringResource(R.string.local_app_v2_logs), style = MaterialTheme.typography.titleMedium)
                        TextButton(enabled = !busy && !readingLogs, onClick = { error = null; readingLogs = true }) {
                            Text(stringResource(R.string.local_app_v2_read_logs))
                        }
                    }
                }
                item { Text(logs.ifEmpty { stringResource(R.string.local_app_v2_logs_empty) }, style = MaterialTheme.typography.bodySmall) }
                item { TextButton(enabled = !busy, onClick = { deleting = true }) { Text(stringResource(R.string.local_app_v2_remove), color = MaterialTheme.colorScheme.error) } }
            }
        }
    }
    pendingRelease?.let { target -> AlertDialog(onDismissRequest = { pendingRelease = null }, title = { Text(stringResource(R.string.local_app_v2_allow_version_title)) }, text = {
        Text(stringResource(R.string.local_app_v2_execution_note, target.revision, target.digest.take(16)))
    }, confirmButton = { TextButton(onClick = { pendingRelease = null; action { apps.grant(appId, target.digest); apps.activate(appId, target.revision) } }) { Text(stringResource(R.string.local_app_v2_allow_release)) } }, dismissButton = { TextButton(onClick = { pendingRelease = null }) { Text(stringResource(R.string.local_app_v2_cancel)) } }) }
    publication?.let { prepared -> AlertDialog(onDismissRequest = { if (!busy) publication = null }, title = { Text(stringResource(R.string.local_app_v2_publish_review)) }, text = {
        LazyColumn {
            item { Text(stringResource(R.string.local_app_v2_publish_note, prepared.revision)); Text(prepared.name, style = MaterialTheme.typography.titleMedium); Text(prepared.summary) }
            items(prepared.files, key = { it }) { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
    }, confirmButton = { TextButton(enabled = !busy, onClick = { authoringAction {
        authoringWork(work = { apps.market.publisher.publish(prepared, com.lingxi.code.model.SessionMode.Code) }) { status ->
            publicationStatus = context.getString(R.string.local_app_v2_publish_status, status)
            publication = null
        }
    } }) { Text(stringResource(R.string.local_app_v2_publish_confirm)) } }, dismissButton = { TextButton(enabled = !busy, onClick = { publication = null }) { Text(stringResource(R.string.local_app_v2_cancel)) } }) }
    agentRelease?.let { release -> LocalAppAgentSettingsDialog(apps, release) { agentRelease = null } }
    if (deleting) AlertDialog(onDismissRequest = { deleting = false }, title = { Text(stringResource(R.string.local_app_v2_remove_title)) }, text = { Text(stringResource(R.string.local_app_v2_remove_note)) }, confirmButton = { TextButton(onClick = { deleting = false; val current = captureNavigation(); scope.launch { try { apps.remove(appId); if (current()) onBack() } catch (e: Exception) { error = e.message } } }) { Text(stringResource(R.string.local_app_v2_remove_confirm)) } }, dismissButton = { TextButton(onClick = { deleting = false }) { Text(stringResource(R.string.local_app_v2_cancel)) } })
    RequiresCodeDialog(requiresCode) { requiresCode = false }
}

@Composable
internal fun RequiresCodeDialog(visible: Boolean, onDismiss: () -> Unit) {
    if (visible) AlertDialog(onDismissRequest = onDismiss,
        text = { Text(stringResource(R.string.local_app_development_requires_code)) },
        confirmButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.local_app_v2_cancel)) } })
}

@Composable
private fun AgentTaskCard(task: AppAgentTask, enabled: Boolean, onCancel: () -> Unit) {
    val progress = task.progress
    val usage = task.usage
    val error = task.error
    ElevatedCard(Modifier.fillMaxWidth().testTag("local-app-agent-task-${task.runId}")) {
        Column(Modifier.padding(12.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(task.state, style = MaterialTheme.typography.titleSmall)
                if (task.state == "queued" || task.state == "running") {
                    TextButton(enabled = enabled, onClick = onCancel) { Text(stringResource(R.string.local_app_v2_agent_task_cancel)) }
                }
            }
            Text(stringResource(R.string.local_app_v2_agent_task_run, task.runId), style = MaterialTheme.typography.bodySmall)
            Text(stringResource(R.string.local_app_v2_agent_task_request, task.requestId), style = MaterialTheme.typography.bodySmall)
            task.phase?.let { Text(stringResource(R.string.local_app_v2_agent_task_waiting, it), style = MaterialTheme.typography.bodySmall) }
            progress?.let {
                Text(stringResource(R.string.local_app_v2_agent_task_turns, it.optInt("completedModelTurns"), it.optInt("turnLimit")), style = MaterialTheme.typography.bodySmall)
            }
            usage?.let {
                Text(stringResource(R.string.local_app_v2_agent_task_usage, it.optLong("inputTokens"), it.optLong("outputTokens"), it.optLong("turns")), style = MaterialTheme.typography.bodySmall)
                if (it.has("costUsd") && !it.isNull("costUsd")) {
                    Text(stringResource(R.string.local_app_v2_agent_task_cost, it.optDouble("costUsd"), if (it.optBoolean("costEstimated")) stringResource(R.string.local_app_v2_agent_task_estimated) else ""), style = MaterialTheme.typography.bodySmall)
                }
            }
            error?.let {
                val code = it.optString("code").takeIf(String::isNotBlank)
                val message = it.optString("message").takeIf(String::isNotBlank)
                Text(listOfNotNull(code, message).joinToString(": ").ifBlank { it.toString() }, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

/** A market link reviews a compatible source release; it never identifies a local record. */
@Composable
fun UnifiedMarketInstallPage(apps: UnifiedLocalApps, marketId: String, onBack: () -> Unit, onInstalled: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    var release by remember(marketId) { mutableStateOf<org.json.JSONObject?>(null) }
    var busy by remember(marketId) { mutableStateOf(false) }
    var error by remember(marketId) { mutableStateOf<String?>(null) }
    androidx.activity.compose.BackHandler(enabled = busy) { }
    LaunchedEffect(marketId) {
        busy = true
        try {
            requireMarketId(marketId)
            apps.refresh()
            val existing = apps.state.value.apps.firstOrNull { it.marketOrigin?.let { origin -> origin.appId == marketId && origin.remixedFrom == null } == true }
            if (existing != null) onInstalled(existing.id) else release = apps.market.distribution(marketId)
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (e: Exception) { error = e.message }
        finally { busy = false }
    }
    Column(Modifier.fillMaxSize().background(LingXiTheme.palette.windowBg).blockTouchesBehind().windowInsetsPadding(WindowInsets.systemBars)) {
        PageTopBar(title = stringResource(R.string.local_app_v2_install), onBack = { if (!busy) onBack() })
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            release?.let { selected ->
                val manifest = selected.getJSONObject("manifest")
                Text(manifest.getString("name"), style = MaterialTheme.typography.titleLarge)
                Text(manifest.optString("summary"))
                Text("Android · ${com.lingxi.code.BuildConfig.DISTRIBUTION_CHANNEL}")
                Text(selected.getString("releaseDigest"), style = MaterialTheme.typography.bodySmall)
                Text(stringResource(R.string.local_app_v2_market_install_note))
                Button(enabled = !busy, onClick = {
                    busy = true; error = null
                    scope.launch {
                        try { onInstalled(apps.market.install(marketId, selected = selected).id) }
                        catch (e: kotlinx.coroutines.CancellationException) { throw e }
                        catch (e: Exception) { error = e.message }
                        finally { busy = false }
                    }
                }) { Text(stringResource(R.string.local_app_v2_install)) }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
}
