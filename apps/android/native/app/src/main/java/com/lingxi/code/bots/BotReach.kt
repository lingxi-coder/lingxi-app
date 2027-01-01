package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.distribution
import com.lingxi.code.project.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Reverse lookup is a projection of saved, private grants, never a second ACL. */
internal sealed interface BotReachTarget {
    val id: String
    data class App(override val id: String, val revision: Long) : BotReachTarget
    data class Table(override val id: String, val uid: String) : BotReachTarget
}

internal data class BotReach(
    val botId: String, val name: String, val created: Long, val revision: Long,
    val target: BotReachTarget, val write: Boolean = false, val review: Boolean = false,
) {
    /** Rebuild from the live record, so an old confirmation cannot revoke a replacement grant. */
    fun reducing(record: ProjectRecord, uid: String?, readOnly: Boolean): PersonalBotProfile {
        check(record.id == botId && record.name == name && record.createdAtEpochMillis == created &&
            record.storageKind == ProjectStorageKind.Internal)
        val bot = checkNotNull(record.personalBot)
        check(bot.revision == revision)
        val scope = checkNotNull(bot.botAccess)
        val next = when (target) {
            is BotReachTarget.App -> {
                val grant = BotAppGrant(target.id, target.revision)
                check(!readOnly && grant in scope.localApps)
                scope.copy(localApps = scope.localApps - grant)
            }
            is BotReachTarget.Table -> {
                val grant = BotDatasetGrant(target.id, write, review)
                check(uid == target.uid && scope.dataset(uid, target.id) == grant && (!readOnly || write))
                val tables = scope.datasets.mapNotNull {
                    if (it != grant) it else if (readOnly) BotDatasetGrant(target.id) else null
                }
                scope.copy(datasets = tables, account = uid.takeIf { tables.isNotEmpty() })
            }
        }
        check(next.valid())
        return bot.copy(botAccess = next)
    }
}

internal fun botReach(
    records: List<ProjectRecord>, uid: String?, filter: BotReachTarget?,
    apps: Boolean, datasets: Boolean,
): List<BotReach> = buildList {
    for (record in records) {
        if (record.storageKind != ProjectStorageKind.Internal) continue
        val bot = record.personalBot ?: continue
        val access = bot.botAccess?.takeIf { it.valid() } ?: continue
        fun row(target: BotReachTarget, write: Boolean = false, review: Boolean = false) {
            if (filter == null || filter == target) add(BotReach(record.id, record.name, record.createdAtEpochMillis,
                bot.revision, target, write, review))
        }
        if (apps) access.localApps.forEach { row(BotReachTarget.App(it.id, it.revision)) }
        if (datasets && uid != null && uid == access.account)
            access.datasets.forEach { row(BotReachTarget.Table(it.id, uid), it.write, it.reportReview) }
    }
}.sortedWith(compareBy<BotReach>({ it.target is BotReachTarget.Table }, { it.target.id },
    { (it.target as? BotReachTarget.App)?.revision }, { it.created }, { it.botId }))

@Composable
internal fun BotReachButton(target: BotReachTarget? = null) {
    if (target is BotReachTarget.App && !distribution.localApps ||
        target is BotReachTarget.Table && !distribution.datasetManagement ||
        !distribution.localApps && !distribution.datasetManagement) return
    var open by remember(target) { mutableStateOf(false) }
    val title = stringResource(if (target == null) R.string.bot_reach_title else R.string.bot_reach_show)
    if (target == null) {
        IconButton({ open = true }, Modifier.testTag("bots.reach")) { LXIcon(LXIconName.ShieldTerminal, contentDescription = title) }
    } else TextButton({ open = true }) { Text(title) }
    if (open) {
        val store: ProjectStore = viewModel(key = "projects", factory = ProjectStore.factory(LocalContext.current.applicationContext))
        val uid = botAccountUid()
        key(uid, target) { BotReachDialog(store, target, uid) { open = false } }
    }
}

@Composable
private fun BotReachDialog(store: ProjectStore, filter: BotReachTarget?, uid: String?, close: () -> Unit) {
    val state by store.state.collectAsStateWithLifecycle()
    val entries = remember(state.projects, uid, filter) {
        botReach(state.projects.map { it.record }, uid, filter, distribution.localApps, distribution.datasetManagement)
    }
    val scope = rememberCoroutineScope()
    var pending by remember { mutableStateOf<Pair<BotReach, Boolean>?>(null) }
    var query by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val counts = remember(entries) { entries.groupingBy { it.target to it.name }.eachCount() }
    val groups = remember(entries, query) {
        val term = query.trim()
        entries.filter { it.name.contains(term, true) || it.target.id.contains(term, true) }.groupBy { it.target }
    }
    Dialog(onDismissRequest = { if (!busy) close() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().padding(horizontal = 16.dp)) {
                Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                    Text(stringResource(R.string.bot_reach_title), Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    TextButton(close, enabled = !busy) { Text(stringResource(R.string.common_done)) }
                }
                OutlinedTextField(query, { query = it }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                    label = { Text(stringResource(R.string.bot_reach_search)) })
                if (busy || state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (failed || state.storageUnavailable) Text(stringResource(R.string.bot_reach_failed), color = MaterialTheme.colorScheme.error)
                if (!state.loading && !state.storageUnavailable) LazyColumn {
                    item { Text(stringResource(R.string.bot_reach_hint), Modifier.padding(vertical = 12.dp), style = MaterialTheme.typography.bodySmall) }
                    if (groups.isEmpty()) item { Text(stringResource(R.string.bot_reach_empty)) }
                    groups.forEach { (target, rows) ->
                        item {
                            Text(when (target) {
                                is BotReachTarget.App -> stringResource(R.string.bot_scope_apps) + " · ${target.id} · v${target.revision}"
                                is BotReachTarget.Table -> stringResource(R.string.bot_scope_tables) + " · ${target.id}"
                            }, Modifier.padding(top = 12.dp), style = MaterialTheme.typography.titleSmall)
                        }
                        items(rows) { row ->
                            Column(Modifier.padding(top = 12.dp)) {
                                Text(row.name, style = MaterialTheme.typography.titleMedium)
                                if (counts[row.target to row.name] != 1)
                                    Text(row.botId, style = MaterialTheme.typography.bodySmall)
                                if (target is BotReachTarget.Table) {
                                    Text(stringResource(if (row.write) R.string.bot_access_rw else R.string.bot_access_ro))
                                    if (row.review) Text(stringResource(R.string.bot_scope_report), style = MaterialTheme.typography.bodySmall)
                                }
                                Row {
                                    if (row.write) TextButton({ pending = row to true }, enabled = !busy) {
                                        Text(stringResource(R.string.bot_access_downgrade))
                                    }
                                    TextButton({ pending = row to false }, enabled = !busy) {
                                        Text(stringResource(R.string.bot_access_revoke), color = MaterialTheme.colorScheme.error)
                                    }
                                }
                            }
                            HorizontalDivider()
                        }
                    }
                }
            }
        }
    }
    pending?.let { (row, readOnly) ->
        val action = stringResource(if (readOnly) R.string.bot_access_downgrade else R.string.bot_access_revoke)
        AlertDialog(onDismissRequest = { pending = null }, title = { Text(action) },
            text = { Text(row.name + "\n" + row.botId + "\n" + row.target.id + ((row.target as? BotReachTarget.App)?.let { " · v${it.revision}" } ?: "")) },
            confirmButton = {
                TextButton({
                    pending = null
                    busy = true
                    failed = false
                    scope.launch {
                        try {
                            val live = store.state.value
                            check(!live.loading && !live.storageUnavailable)
                            val record = live.projects.single { it.record.id == row.botId }.record
                            val account = if (row.target is BotReachTarget.Table) FirebaseAuth.getInstance().currentUser?.uid else null
                            store.updatePersonalBot(record, record.name, row.reducing(record, account, readOnly))
                        } catch (cancel: CancellationException) { throw cancel }
                        catch (_: Exception) { failed = true }
                        finally { busy = false }
                    }
                }) { Text(action) }
            },
            dismissButton = { TextButton({ pending = null }) { Text(stringResource(R.string.common_cancel)) } })
    }
}
