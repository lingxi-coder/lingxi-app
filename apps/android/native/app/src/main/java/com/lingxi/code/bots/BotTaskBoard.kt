package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.project.ProjectStoreState
import com.lingxi.code.settings.SettingsRow
import java.text.DateFormat
import java.util.Date
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Explicit foreground handoff only. Never persist secrets, transcripts or a replayable model call.
 * All mutations run on the main dispatcher, including cancellation and late completion. */
internal class BotTaskBoard(private val timeoutMs: Long = 300_000L) {
    enum class Phase(val title: Int) {
        CALLING(R.string.local_bot_delegate_calling),
        SUMMARIZING(R.string.local_bot_delegate_summarizing),
        DONE(R.string.bot_tasks_done),
        FAILED(R.string.local_bot_delegate_failed),
        STOPPED(R.string.local_bot_delegate_cancelled),
        EXPIRED(R.string.bot_tasks_timeout),
    }

    data class File(val path: String, val size: Int)
    data class Row(
        val id: String, val owner: String, val request: LocalDelegation, val created: Long, val files: List<File>,
        val phase: Phase = Phase.CALLING, val reply: String? = null, val summary: String? = null,
    ) {
        val active get() = phase == Phase.CALLING || phase == Phase.SUMMARIZING
        fun includes(bot: String) = request.source.id == bot || request.target.id == bot
        fun visible(uid: String, bot: String, state: ProjectStoreState) =
            owner == uid && includes(bot) && request.current(state)
        fun privateSummary(bot: String) = summary.takeIf { request.source.id == bot }
    }

    private val tasks = MutableStateFlow<List<Row>>(emptyList())
    val rows = tasks.asStateFlow()
    private val jobs = mutableMapOf<String, Job>()

    data class Impact(val received: Int, val sent: Int)

    fun impact(uid: String, bot: String, state: ProjectStoreState): Impact? {
        val active = rows.value.filter { it.active && it.visible(uid, bot, state) }
        if (active.isEmpty()) return null
        val received = active.count { it.request.target.id == bot }
        return Impact(received, active.size - received)
    }

    fun start(
        scope: CoroutineScope, owner: String, request: LocalDelegation, files: List<File>,
        current: () -> Boolean, prepare: suspend () -> String?,
        turn: suspend (String, String, String) -> String,
    ): String? {
        if (!scope.isActive || !current() || jobs.size >= 2 ||
            tasks.value.any { it.active && (it.includes(request.source.id) || it.includes(request.target.id)) }) return null
        val id = UUID.randomUUID().toString()
        val row = Row(id, owner, request, System.currentTimeMillis(), files)
        val list = tasks.value.toMutableList()
        if (list.size >= 32) list.removeAt(list.indexOfLast { !it.active })
        tasks.value = listOf(row) + list
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val result = withTimeout(timeoutMs) {
                    if (!current()) throw LocalDelegationChanged()
                    var evidence = prepare()
                    request.execute(current, { model, role, prompt ->
                        val input = evidence ?: prompt
                        evidence = null
                        turn(model, role, input)
                    }) { reply -> update(id) { it.copy(phase = Phase.SUMMARIZING, reply = reply) } }
                }
                if (current()) update(id) { it.copy(phase = Phase.DONE, summary = result) } else discard(id)
            } catch (_: TimeoutCancellationException) {
                update(id) { it.copy(phase = Phase.EXPIRED) }
            } catch (e: CancellationException) {
                update(id) { it.copy(phase = Phase.STOPPED) }
                throw e
            } catch (_: LocalDelegationChanged) {
                discard(id)
            } catch (_: Exception) {
                update(id) { it.copy(phase = Phase.FAILED) }
            } finally {
                jobs.remove(id)
            }
        }
        jobs[id] = job
        job.start()
        return id
    }

    private fun update(id: String, block: (Row) -> Row) {
        tasks.value = tasks.value.map { if (it.id == id && it.active) block(it) else it }
    }

    fun cancel(id: String) {
        update(id) { it.copy(phase = Phase.STOPPED) }
        jobs.remove(id)?.cancel()
    }

    fun discard(id: String) {
        tasks.value = tasks.value.filterNot { it.id == id }
        jobs.remove(id)?.cancel()
    }

    fun reconcile(uid: String, state: ProjectStoreState, foreground: Boolean) {
        for (row in tasks.value) {
            if (uid != row.owner || (!state.loading && !row.request.current(state))) discard(row.id)
            else if (row.active && (!foreground || state.storageUnavailable)) cancel(row.id)
        }
    }

    companion object { val shared = BotTaskBoard() }
}

@Composable
internal fun ObserveBotTasks(state: ProjectStoreState, foreground: Boolean) {
    val rows by BotTaskBoard.shared.rows.collectAsState()
    if (rows.isEmpty()) return
    val auth = remember { FirebaseAuth.getInstance() }
    val latest by rememberUpdatedState(state)
    val visible by rememberUpdatedState(foreground)
    DisposableEffect(auth) {
        val listener = FirebaseAuth.AuthStateListener {
            BotTaskBoard.shared.reconcile(it.currentUser?.uid.orEmpty(), latest, visible)
        }
        auth.addAuthStateListener(listener)
        onDispose { auth.removeAuthStateListener(listener) }
    }
    LaunchedEffect(state.projects, state.loading, state.storageUnavailable, foreground, rows.size) {
        BotTaskBoard.shared.reconcile(auth.currentUser?.uid.orEmpty(), state, foreground)
    }
}

@Composable
internal fun BotTaskCenter(botID: String, store: ProjectStore, resume: (BotTaskBoard.Row) -> Unit) {
    val board = BotTaskBoard.shared
    val tasks by board.rows.collectAsStateWithLifecycle()
    val state by store.state.collectAsStateWithLifecycle()
    val auth = remember { FirebaseAuth.getInstance() }
    val rows = remember(tasks, botID, state, auth.currentUser) {
        tasks.filter { it.visible(auth.currentUser?.uid.orEmpty(), botID, state) }
    }
    var open by remember(botID) { mutableStateOf(false) }
    val count = rows.count { it.active }
    SettingsRow(stringResource(R.string.bot_tasks_title) + if (count > 0) " · $count" else "",
        icon = LXIconName.ListChecks, onTap = { open = true })
    if (!open) return
    var filter by remember { mutableIntStateOf(0) }
    var detail by remember { mutableStateOf<String?>(null) }
    var stopping by remember { mutableStateOf<String?>(null) }
    val shown = rows.filter { filter == 0 || (it.request.source.id == botID) == (filter == 1) }
    Dialog(onDismissRequest = { open = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().testTag("bots.tasks")) {
                PageTopBar(stringResource(R.string.bot_tasks_title), { open = false }) {}
                Row(Modifier.padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(R.string.bot_tasks_all, R.string.bot_tasks_sent, R.string.bot_tasks_received).forEachIndexed { index, title ->
                        FilterChip(filter == index, { filter = index }, label = { Text(stringResource(title)) })
                    }
                }
                LazyColumn(contentPadding = PaddingValues(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    item { Text(stringResource(R.string.bot_tasks_hint), style = MaterialTheme.typography.bodySmall) }
                    if (shown.isEmpty()) item { Text(stringResource(R.string.bot_tasks_empty)) }
                    items(shown, key = { it.id }) { row ->
                        val sent = row.request.source.id == botID
                        val peer = if (sent) row.request.target else row.request.source
                        OutlinedCard(onClick = { detail = if (detail == row.id) null else row.id }, modifier = Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(stringResource(if (sent) R.string.bot_tasks_sent else R.string.bot_tasks_received) +
                                    " · " + peer.name, style = MaterialTheme.typography.titleMedium)
                                Text(stringResource(row.phase.title), color = MaterialTheme.colorScheme.primary)
                                Text(DateFormat.getDateTimeInstance().format(Date(row.created)) + " · " +
                                    stringResource(R.string.bot_tasks_turns) + " " + (row.request.history.size + 1),
                                    style = MaterialTheme.typography.bodySmall)
                                Text(row.request.task, maxLines = if (detail == row.id) Int.MAX_VALUE else 2)
                                if (row.active) LinearProgressIndicator(Modifier.fillMaxWidth())
                                if (detail == row.id) {
                                    row.files.forEach { Text(it.path + " · " + it.size + " B") }
                                    row.reply?.let { SelectionContainer { Text(it) } }
                                    row.privateSummary(botID)?.let { DelegateAnswer(R.string.local_bot_delegate_result, it) }
                                    if (!row.active && sent && row.reply != null) {
                                        Button(onClick = {
                                            if (row.visible(auth.currentUser?.uid.orEmpty(), botID, store.state.value)) {
                                                open = false
                                                resume(row)
                                            }
                                        }) { Text(stringResource(R.string.local_bot_archive_resume)) }
                                    }
                                    if (!row.active) TextButton(onClick = { board.discard(row.id) }) { Text(stringResource(R.string.common_delete)) }
                                }
                                if (row.active) TextButton(onClick = { stopping = row.id }) {
                                    Text(stringResource(R.string.local_bot_delegate_cancel))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    val target = rows.firstOrNull { it.id == stopping && it.active }
    if (target != null) AlertDialog(onDismissRequest = { stopping = null },
        title = { Text(stringResource(R.string.bot_tasks_stop)) }, text = { Text(target.request.task, maxLines = 4) },
        confirmButton = { TextButton(onClick = { stopping = null; board.cancel(target.id) }) {
            Text(stringResource(R.string.local_bot_delegate_cancel))
        } }, dismissButton = { TextButton(onClick = { stopping = null }) { Text(stringResource(R.string.common_cancel)) } })
}
