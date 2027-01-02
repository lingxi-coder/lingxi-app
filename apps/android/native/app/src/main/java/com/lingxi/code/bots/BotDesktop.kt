package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.R
import com.lingxi.code.bindings.android.BotDesktopGrantInterface
import com.lingxi.code.bindings.android.BotDesktopStateFfi
import com.lingxi.code.bindings.android.RemoteHostFfi
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.remote.RemoteControl
import com.lingxi.code.settings.SettingsRow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

internal fun validDesktopTask(text: String): Boolean = text.isNotBlank() && text.length <= 1200 &&
    text.codePoints().noneMatch { Character.isISOControl(it) || Character.getType(it) == Character.FORMAT.toInt() }

/** A confirmation is tied to this particular grant, even if a new pairing starts at the same sequence. */
internal class BotDesktopSession(val bot: String, val host: String, private val current: () -> Boolean) {
    var state by mutableStateOf<BotDesktopStateFfi?>(null)
        private set
    var pending by mutableStateOf(false)
        private set
    var failed by mutableStateOf(false)
        private set
    var ticket by mutableStateOf<Any?>(null)
        private set
    private var link: BotDesktopGrantInterface? = null
    val open get() = ticket != null

    suspend fun watch(connect: suspend () -> BotDesktopGrantInterface) {
        if (open || !current()) return
        val token = Any()
        ticket = token
        state = null
        pending = true
        failed = false
        var connection: BotDesktopGrantInterface? = null
        try {
            val grant = connect()
            connection = grant
            if (ticket !== token || !currentCoroutineContext().isActive || !current()) return
            link = grant
            var cursor = 0uL
            while (ticket === token && current()) {
                val next = grant.nextState(cursor)
                if (ticket !== token || !current()) return
                check(next.change > cursor)
                state = next
                pending = false
                cursor = next.change
                if (next.revoked && next.phase != "stopping") return
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            if (ticket === token) failed = true
        } finally {
            connection?.revoke()
            (connection as? AutoCloseable)?.close()
            if (ticket === token) {
                pending = false
                ticket = null
                link = null
            }
        }
    }

    fun revoke() {
        if (link == null) {
            ticket = null
            pending = false
        } else {
            pending = true
            link?.revoke()
        }
    }

    suspend fun start(expected: BotDesktopStateFfi, task: String, observe: Boolean): Boolean {
        val grant = link ?: return false
        if (pending || state !== expected || !expected.canStart || !validDesktopTask(task) || !current()) return false
        return grant.startTask(bot, host, expected.change, task, observe)
    }

    suspend fun stop(expectedTicket: Any, seq: ULong): Boolean {
        val grant = link ?: return false
        if (pending || ticket !== expectedTicket || state?.canStop != true || state?.seq != seq || !current()) return false
        return grant.stopTask(bot, host, seq)
    }
}

@Composable
internal fun BotDesktopAction(record: ProjectRecord, store: ProjectStore) {
    var showing by remember(record.id, record.createdAtEpochMillis, record.personalBot?.revision) { mutableStateOf(false) }
    SettingsRow(stringResource(R.string.bot_desktop_title), Modifier.testTag("bots.device.open"),
        icon = LXIconName.Computer, onTap = { showing = true })
    if (!showing) return
    val context = LocalContext.current.applicationContext
    val manager = remember(context) { RemoteControl.manager(context) }
    val owner by manager.uid.collectAsStateWithLifecycle()
    val uid = owner
    val projects by store.state.collectAsStateWithLifecycle()
    fun current(): Boolean {
        val saved = store.state.value
        val latest = saved.projects.firstOrNull { it.record.id == record.id }?.record
        return manager.uid.value == uid && uid != null && !saved.storageUnavailable &&
            latest?.createdAtEpochMillis == record.createdAtEpochMillis && latest.name == record.name &&
            latest.personalBot == record.personalBot
    }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { showing = false }
    if (projects.storageUnavailable) { LaunchedEffect(Unit) { showing = false }; return }
    Dialog(onDismissRequest = { showing = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().imePadding()) {
                PageTopBar(stringResource(R.string.bot_desktop_title), { showing = false })
                key(uid) {
                    if (uid == null) Text(stringResource(R.string.remote_signed_out_body), Modifier.padding(16.dp))
                    else BotDesktopPanel(record.id, record.name, ::current,
                        list = { manager.botComputers(uid) },
                        grant = { manager.grantBotDesktop(uid, record.id, record.name, it) })
                }
            }
        }
    }
}

@Composable
internal fun BotDesktopPanel(
    bot: String, name: String, current: () -> Boolean, list: suspend () -> List<RemoteHostFfi>,
    grant: suspend (RemoteHostFfi) -> BotDesktopGrantInterface,
) {
    var hosts by remember { mutableStateOf<List<RemoteHostFfi>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var generation by remember { mutableIntStateOf(0) }
    LaunchedEffect(generation) {
        loading = true
        failed = false
        try {
            val found = list()
            if (current()) hosts = found.distinctBy { it.hostId }.sortedBy { !it.online }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { failed = true }
        finally { loading = false }
    }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(name, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            TextButton(enabled = !loading, onClick = { generation++ }) { Text(stringResource(R.string.remote_decision_refresh)) }
        }
        Text(stringResource(R.string.bot_desktop_hint), style = MaterialTheme.typography.bodyMedium)
        Text(stringResource(R.string.bot_desktop_lifetime), style = MaterialTheme.typography.bodySmall)
        if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (failed) Text(stringResource(R.string.remote_hosts_error), color = MaterialTheme.colorScheme.error)
        if (hosts?.isEmpty() == true) Text(stringResource(R.string.remote_no_computers_help))
        // Keep authorized rows alive when scrolled offscreen. Removing a host retires its link.
        hosts.orEmpty().forEach { host ->
            key(bot, host.hostId, host.name, host.platform, host.online) {
                BotDesktopCard(bot, name, host, current) { grant(host) }
            }
        }
    }
}

private data class BotDesktopReview(val state: BotDesktopStateFfi, val task: String, val observe: Boolean)

@Composable
private fun BotDesktopCard(
    bot: String, name: String, host: RemoteHostFfi, current: () -> Boolean,
    grant: suspend () -> BotDesktopGrantInterface,
) {
    val session = remember { BotDesktopSession(bot, host.hostId, current) }
    val scope = rememberCoroutineScope()
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { session.revoke() }
    DisposableEffect(session) { onDispose { session.revoke() } }
    var consent by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf("") }
    var observe by remember { mutableStateOf(true) }
    var review by remember { mutableStateOf<BotDesktopReview?>(null) }
    var changed by remember { mutableStateOf(false) }
    val state = session.state
    val ticket = session.ticket
    val tag = "bots.device.${host.hostId}"
    OutlinedCard(Modifier.fillMaxWidth().testTag(tag)) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(host.name + " · " + host.hostId.takeLast(6), style = MaterialTheme.typography.titleMedium)
            val label = when {
                host.platform != "darwin" -> R.string.bot_desktop_device_unsupported
                !host.online -> R.string.remote_offline
                session.failed -> R.string.bot_desktop_interrupted
                state != null -> desktopLabel(state)
                session.pending -> R.string.bot_desktop_device_connecting
                else -> R.string.remote_online
            }
            Text(stringResource(label), modifier = Modifier.testTag("$tag.status"))
            if (session.failed || state?.phase in setOf("interrupted", "unconfirmed")) {
                Text(stringResource(R.string.bot_desktop_device_check), color = MaterialTheme.colorScheme.error)
            }
            if (changed) Text(stringResource(R.string.bot_desktop_changed), color = MaterialTheme.colorScheme.error)
            if (state != null && ticket != null && !state.revoked) {
                state.code?.let {
                    Text(it, style = MaterialTheme.typography.headlineMedium, modifier = Modifier.testTag("$tag.code"))
                    Text(stringResource(R.string.bot_desktop_pair))
                }
                if (state.executor.isNotEmpty()) Text(stringResource(R.string.bot_desktop_executor) + " · " + state.executor)
                if (state.blocked > 0uL) Text(stringResource(R.string.bot_desktop_blocked) + " · " + state.blocked)
                if (state.occupied && state.seq > 0uL) Text(stringResource(R.string.bot_desktop_device_busy))
                if (state.seq > 0uL && !state.canStart) {
                    Text(stringResource(if (state.observeOnly) R.string.bot_desktop_observe_only else R.string.bot_desktop_confirm_actions),
                        modifier = Modifier.testTag("$tag.runningMode"))
                }
                if (state.canStart && !session.pending) {
                    OutlinedTextField(task, { if (it.length <= 1200) task = it }, singleLine = true,
                        label = { Text(stringResource(R.string.local_bot_delegate_task)) },
                        supportingText = { Text(stringResource(R.string.bot_desktop_task_hint)) },
                        modifier = Modifier.fillMaxWidth().testTag("$tag.task"))
                    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                        SegmentedButton(selected = observe, onClick = { observe = true },
                            shape = SegmentedButtonDefaults.itemShape(0, 2), modifier = Modifier.testTag("$tag.observe")) {
                            Text(stringResource(R.string.bot_desktop_observe_only))
                        }
                        SegmentedButton(selected = !observe, onClick = { observe = false },
                            shape = SegmentedButtonDefaults.itemShape(1, 2), modifier = Modifier.testTag("$tag.confirm")) {
                            Text(stringResource(R.string.bot_desktop_confirm_actions))
                        }
                    }
                    Text(stringResource(if (observe) R.string.bot_desktop_observe_hint else R.string.bot_desktop_confirm_hint),
                        style = MaterialTheme.typography.bodySmall)
                    Button({ review = BotDesktopReview(state, task.trim(), observe) }, enabled = validDesktopTask(task),
                        modifier = Modifier.testTag("$tag.start")) {
                        Text(stringResource(R.string.common_start))
                    }
                }
                if (state.canStop && !session.pending) {
                    Button({ scope.launch { changed = !session.stop(ticket, state.seq) } }, modifier = Modifier.testTag("$tag.stop")) {
                        Text(stringResource(if (state.phase == "unconfirmed") R.string.bot_desktop_retry_stop else R.string.composer_stop))
                    }
                }
            }
            if (session.open) {
                TextButton(onClick = { session.revoke(); task = ""; review = null }, modifier = Modifier.testTag("$tag.revoke")) {
                    Text(stringResource(R.string.bot_access_revoke))
                }
            } else if (host.online && host.platform == "darwin") {
                Button(onClick = { consent = true }, modifier = Modifier.testTag("$tag.grant")) {
                    Text(stringResource(R.string.bot_desktop_allow_device))
                }
            }
        }
    }
    if (consent) AlertDialog(onDismissRequest = { consent = false },
        title = { Text(stringResource(R.string.bot_desktop_consent)) },
        text = { Text("$name → ${host.name} · ${host.hostId.takeLast(6)}\n\n" + stringResource(R.string.bot_desktop_lifetime)) },
        confirmButton = { TextButton(onClick = {
            consent = false
            changed = false
            observe = true
            scope.launch { session.watch(grant) }
        }, modifier = Modifier.testTag("$tag.allow")) { Text(stringResource(R.string.bot_desktop_allow_device)) } },
        dismissButton = { TextButton(onClick = { consent = false }) { Text(stringResource(R.string.common_cancel)) } })
    review?.let { expected ->
        AlertDialog(onDismissRequest = { review = null },
            title = { Text(stringResource(R.string.common_start)) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("$name → ${host.name} · ${host.hostId.takeLast(6)} · ${expected.state.executor}")
                    Text(stringResource(if (expected.observe) R.string.bot_desktop_observe_only else R.string.bot_desktop_confirm_actions))
                    Text(expected.task)
                    Text(stringResource(R.string.bot_desktop_warning))
                }
            },
            confirmButton = { TextButton(onClick = {
                review = null
                scope.launch {
                    changed = !session.start(expected.state, expected.task, expected.observe)
                    if (!changed) {
                        task = ""
                        observe = true
                    }
                }
            }, modifier = Modifier.testTag("$tag.send")) { Text(stringResource(R.string.common_start)) } },
            dismissButton = { TextButton(onClick = { review = null }) { Text(stringResource(R.string.common_cancel)) } })
    }
}

private fun desktopLabel(s: BotDesktopStateFfi) = when (s.phase) {
    "ready" -> if (s.occupied) R.string.bot_desktop_device_busy else R.string.bot_desktop_ready
    "connecting" -> R.string.bot_desktop_device_connecting
    "pairing" -> R.string.remote_pairing_title
    "confirm" -> R.string.bot_desktop_confirm
    "working" -> R.string.bot_desktop_working
    "observing" -> R.string.bot_desktop_observing
    "acting" -> R.string.bot_desktop_acting
    "approval" -> R.string.bot_desktop_approval
    "stopping" -> R.string.composer_stopping
    "unconfirmed" -> R.string.bot_desktop_unconfirmed
    "ended" -> R.string.bot_desktop_ended
    "stopped" -> R.string.remote_apps_phase_stopped
    "failed" -> R.string.bot_desktop_failed
    "revoked" -> R.string.bot_desktop_revoked
    else -> R.string.bot_desktop_interrupted
}
