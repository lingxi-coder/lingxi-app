package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.apps.UnifiedLocalApps
import com.lingxi.code.distribution
import com.lingxi.code.project.BotAccess
import com.lingxi.code.project.BotAppGrant
import com.lingxi.code.project.BotDatasetGrant
import kotlinx.coroutines.CancellationException

@Composable
internal fun BotResourceReviewDialog() {
    val pending by BotResourceReview.pending.collectAsState()
    val review = pending ?: return
    key(review) {
        AlertDialog(onDismissRequest = { review.answer.complete(false) },
            title = { Text(stringResource(R.string.bot_scope_review)) },
            text = { Text(review.detail, Modifier.verticalScroll(rememberScrollState())) },
            confirmButton = { TextButton({ review.answer.complete(true) }) { Text(stringResource(R.string.common_ok)) } },
            dismissButton = { TextButton({ review.answer.complete(false) }) { Text(stringResource(R.string.common_cancel)) } })
    }
}

@Composable
private fun ScopeChoice(title: String, checked: Boolean, enabled: Boolean = true, change: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
        .toggleable(checked, enabled, role = androidx.compose.ui.semantics.Role.Checkbox, onValueChange = change),
        verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f))
        Checkbox(checked, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
internal fun BotAccessEditor(
    initial: BotAccess,
    close: () -> Unit,
    installedApps: suspend (android.content.Context) -> Map<BotAppGrant, String> = { context ->
        val library = UnifiedLocalApps.get(context)
        library.refresh()
        val state = library.state.value
        check(state.error == null)
        state.apps.associate { BotAppGrant(it.id, it.currentRevision) to it.name }
    },
    save: (BotAccess) -> Unit,
) {
    val context = LocalContext.current
    var scope by remember { mutableStateOf(initial) }
    var entry by remember { mutableStateOf("") }
    var apps by remember { mutableStateOf(emptyMap<BotAppGrant, String>()) }
    var tables by remember { mutableStateOf(emptyMap<String, BotTable>()) }
    var uid by remember { mutableStateOf<String?>(null) }
    var loadingApps by remember { mutableStateOf(distribution.localApps) }
    var loadingTables by remember { mutableStateOf(false) }
    var unavailable by remember { mutableStateOf(false) }
    if (distribution.localApps) LaunchedEffect(Unit) {
        try {
            apps = installedApps(context)
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { unavailable = true }
        finally { loadingApps = false }
    }
    if (distribution.datasetManagement) {
        DisposableEffect(Unit) {
            val auth = runCatching { FirebaseAuth.getInstance() }.getOrNull()
            val listener = FirebaseAuth.AuthStateListener { tables = emptyMap(); uid = it.currentUser?.uid }
            auth?.addAuthStateListener(listener)
            onDispose { auth?.removeAuthStateListener(listener) }
        }
        LaunchedEffect(uid) {
            val owner = uid ?: return@LaunchedEffect
            loadingTables = true
            try {
                val rows = BotDatasets.discover(owner)
                if (uid == owner) tables = rows.associateBy { it.id }
            } catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { unavailable = true }
            finally { loadingTables = false }
        }
    }
    fun grant(id: String, value: BotDatasetGrant?) {
        val next = scope.datasets.filterNot { it.id == id } + listOfNotNull(value)
        scope = scope.copy(datasets = next, account = if (next.isEmpty()) null else scope.account ?: uid)
    }
    Dialog(close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().padding(horizontal = 16.dp).testTag("bots.scope")) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                    TextButton(close) { Text(stringResource(R.string.common_cancel)) }
                    Text(stringResource(R.string.bot_scope_title), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                    TextButton({ save(scope) }, enabled = scope.valid() && entry.isBlank()) { Text(stringResource(R.string.common_done)) }
                }
                LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    item {
                        ScopeChoice(stringResource(R.string.bot_scope_sandbox), scope.sandbox) { scope = scope.copy(sandbox = it); entry = "" }
                        Text(stringResource(if (scope.sandbox) R.string.bot_scope_hint else R.string.bot_scope_warning),
                            style = MaterialTheme.typography.bodySmall)
                    }
                    if (scope.sandbox) {
                        item {
                            val domain = entry.trim().lowercase()
                            OutlinedTextField(entry, { entry = it }, label = { Text(stringResource(R.string.bot_scope_domain)) },
                                modifier = Modifier.fillMaxWidth().testTag("bots.scope.domain"), singleLine = true,
                                trailingIcon = {
                                    TextButton({
                                        scope = scope.copy(domains = scope.domains + domain)
                                        entry = ""
                                    }, enabled = BotAccess.validDomain(domain) && domain !in scope.domains && scope.domains.size < 64) {
                                        Text(stringResource(R.string.bot_scope_add))
                                    }
                                })
                        }
                        items(scope.domains) { domain ->
                            ScopeChoice(domain, true) { scope = scope.copy(domains = scope.domains - domain) }
                        }
                    }
                    if (unavailable) item { Text(stringResource(R.string.bot_scope_unavailable)) }
                    if (distribution.localApps) {
                        item { Text(stringResource(R.string.bot_scope_apps), style = MaterialTheme.typography.titleMedium) }
                        if (loadingApps) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                        else if (!unavailable && apps.isEmpty() && scope.localApps.isEmpty())
                            item { Text(stringResource(R.string.apps_mine_empty)) }
                        items((apps.keys + scope.localApps).toList()) { app ->
                            val selected = app in scope.localApps
                            val name = apps[app]?.let { "$it · " }.orEmpty()
                            ScopeChoice("$name${app.id} · v${app.revision}", selected,
                                scope.localApps.size < 64 || scope.localApps.any { it.id == app.id }) { on ->
                                val others = scope.localApps.filterNot { it.id == app.id }
                                scope = scope.copy(localApps = if (on) others + app else others)
                            }
                        }
                    }
                    if (distribution.datasetManagement) {
                        val available = tables.takeIf { scope.account == null || scope.account == uid }.orEmpty()
                        item {
                            Text(stringResource(R.string.bot_scope_tables), style = MaterialTheme.typography.titleMedium)
                            if (uid == null || scope.account != null && uid != scope.account)
                                Text(stringResource(R.string.bot_scope_account))
                            else if (loadingTables) LinearProgressIndicator(Modifier.fillMaxWidth())
                            else if (!unavailable && available.isEmpty() && scope.datasets.isEmpty())
                                Text(stringResource(R.string.bot_scope_no_tables))
                        }
                        items((available.keys + scope.datasets.map { it.id }).toList()) { id ->
                            val current = scope.datasets.firstOrNull { it.id == id }
                            val table = available[id]
                            val name = table?.title?.takeUnless { it == id || it.isBlank() }?.let { "$it · $id" } ?: id
                            ScopeChoice(name, current != null, current != null || scope.datasets.size < 64) {
                                grant(id, if (it) BotDatasetGrant(id) else null)
                            }
                            if (current != null) Column(Modifier.padding(start = 18.dp)) {
                                ScopeChoice(stringResource(R.string.bot_scope_write), current.write, current.write || table?.writable == true) {
                                    grant(id, current.copy(write = it, reportReview = it && current.reportReview))
                                }
                                if (current.write) ScopeChoice(stringResource(R.string.bot_scope_report), current.reportReview,
                                    current.reportReview || table?.writable == true) { grant(id, current.copy(reportReview = it)) }
                            }
                        }
                    }
                    if (!scope.valid()) item { Text(stringResource(R.string.bot_scope_invalid), color = MaterialTheme.colorScheme.error) }
                }
            }
        }
    }
}
