package com.lingxi.code.bots

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.TabShellState
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Assistant text is a suggestion. The host supplies the account, project and revision.
 * No URL, workspace handle, account or executable action comes from the message. */
internal data class BotSuggestion(val action: String, val label: String, val text: String) {
    val delegate get() = action == "delegate"
    val title get() = when (action) {
        "delegate" -> R.string.local_bot_delegate_action
        "write" -> R.string.bot_access_write
        else -> R.string.bot_access_read
    }

    companion object {
        fun parse(raw: String): BotSuggestion? {
            if (raw.length > 8500 || '\u0000' in raw) return null
            val parts = raw.replace("\r\n", "\n").split('\n', limit = 3)
            if (parts.size != 3) return null
            val (action, label, body) = parts
            val text = body.trim()
            if (action !in setOf("read", "write", "delegate") || !BotWorkspaceText.name(label) ||
                text.isEmpty() || text.length > (if (action == "delegate") 8000 else 300) ||
                text.any { it.isISOControl() && it != '\n' && it != '\t' }) return null
            return BotSuggestion(action, label, text)
        }
    }
}

internal class BotRequestInbox(private val clock: () -> Long = System::currentTimeMillis) {
    data class Entry(val id: String, val owner: String, val revision: Long, val suggestion: BotSuggestion, val created: Long)
    private val pending = mutableStateListOf<Entry>()
    private val refused = mutableListOf<Entry>()

    private fun matches(a: BotSuggestion, b: BotSuggestion) =
        if (a.delegate || b.delegate) a == b else a.label.equals(b.label, ignoreCase = true)

    fun list(owner: String, revision: Long): List<Entry> {
        val now = clock()
        return pending.filter { it.owner == owner && it.revision == revision && now - it.created in 0L until 86_400_000L }
    }

    fun offer(owner: String, revision: Long, suggestion: BotSuggestion): Boolean {
        val now = clock()
        pending.removeAll { now - it.created !in 0L until 86_400_000L || it.owner == owner && it.revision != revision }
        refused.removeAll { now - it.created !in 0L until 600_000L }
        if (refused.any { it.owner == owner && matches(it.suggestion, suggestion) }) return false
        val existing = list(owner, revision)
        if (existing.any { it.suggestion == suggestion }) return true
        if (existing.size >= 8 || pending.size >= 64) return false
        pending.add(Entry(UUID.randomUUID().toString(), owner, revision, suggestion, now))
        return true
    }

    fun resolve(entry: Entry, deny: Boolean = false): Boolean {
        if (entry !in list(entry.owner, entry.revision) || !pending.remove(entry)) return false
        if (deny) {
            if (refused.size == 64) refused.removeAt(0)
            refused.add(entry.copy(created = clock()))
        }
        return true
    }

    companion object { val shared = BotRequestInbox() }
}

internal val LocalBotSuggestionReview = compositionLocalOf<((BotSuggestion) -> Boolean)?> { null }

@Composable
internal fun BotChatHost(
    active: Boolean, record: ProjectRecord?, shell: TabShellState, store: ProjectStore,
    content: @Composable () -> Unit,
) {
    val profile = record?.personalBot
    val action: ((BotSuggestion) -> Boolean)? = if (active && record != null && profile != null) {
        val screen: PersonalBotsModel = viewModel()
        val auth = remember { FirebaseAuth.getInstance() }
        val user = remember(record.id) { auth.currentUser }
        val key = remember(record, user) { BotFolder.owner(user?.uid, record.id, record.createdAtEpochMillis) }
        remember(record, screen, store, shell, user) {
            { proposal: BotSuggestion ->
                val state = store.state.value
                val current = state.projects.singleOrNull { it.record.id == record.id }?.record
                if (!shell.conversationVisible || auth.currentUser !== user || state.loading || state.storageUnavailable ||
                    current?.createdAtEpochMillis != record.createdAtEpochMillis || current.personalBot != profile ||
                    screen.draft != null || screen.busy || !BotRequestInbox.shared.offer(key, profile.revision, proposal)) false
                else {
                    screen.selectedId = record.id
                    screen.query = ""
                    shell.openDeviceBots()
                    shell.select(AppTab.Bots)
                    true
                }
            }
        }
    } else null
    com.lingxi.code.tabs.SessionHostLayer(active = active) {
        CompositionLocalProvider(LocalBotSuggestionReview provides action, content = content)
    }
}

@Composable
internal fun BotSuggestionCard(value: BotSuggestion, review: (BotSuggestion) -> Boolean) {
    var rejected by remember(value) { mutableStateOf(false) }
    OutlinedCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(stringResource(value.title), style = MaterialTheme.typography.titleSmall)
            Text(value.label, style = MaterialTheme.typography.titleMedium)
            Text(value.text, maxLines = 5)
            if (rejected) Text(stringResource(R.string.bot_request_unavailable), color = MaterialTheme.colorScheme.error)
            Button(onClick = { rejected = !review(value) }, modifier = Modifier.testTag("bots.request.review")) {
                Text(stringResource(R.string.bot_request_review))
            }
        }
    }
}

@Composable
internal fun BotPendingRequests(record: ProjectRecord, store: ProjectStore, delegate: (BotSuggestion) -> Unit) {
    val auth = remember { FirebaseAuth.getInstance() }
    var user by remember { mutableStateOf(auth.currentUser) }
    DisposableEffect(auth) {
        val listener = FirebaseAuth.AuthStateListener { user = it.currentUser }
        auth.addAuthStateListener(listener)
        onDispose { auth.removeAuthStateListener(listener) }
    }
    val account = user
    val owner = remember(account, record) { BotFolder.owner(account?.uid, record.id, record.createdAtEpochMillis) }
    val inbox = BotRequestInbox.shared
    val requests = inbox.list(owner, record.personalBot?.revision ?: return)
    if (requests.isEmpty() || auth.currentUser !== account) return
    val context = LocalContext.current.applicationContext
    key(owner, record.personalBot.revision) {
        var selected by remember { mutableStateOf<Pair<BotRequestInbox.Entry, Boolean>?>(null) }
        var failed by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()
        fun live(entry: BotRequestInbox.Entry): Boolean {
            val state = store.state.value
            val current = state.projects.singleOrNull { it.record.id == record.id }?.record
            return auth.currentUser === account && !state.storageUnavailable && !state.loading &&
                current?.createdAtEpochMillis == record.createdAtEpochMillis && current.personalBot == record.personalBot &&
                entry in inbox.list(owner, entry.revision)
        }
        val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
            val pending = selected
            if (uri == null || pending == null) selected = null
            else scope.launch {
                val (entry, write) = pending
                try {
                    check(live(entry) && !entry.suggestion.delegate && (!write || entry.suggestion.action == "write"))
                    BotWorkspace(context, owner) { live(entry) }.attach(uri, write)
                    inbox.resolve(entry)
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
                finally { selected = null }
            }
        }
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.bot_request_title), style = MaterialTheme.typography.titleMedium)
            if (failed) Text(stringResource(R.string.bot_access_error), color = MaterialTheme.colorScheme.error)
            for (entry in requests) {
                val proposal = entry.suggestion
                OutlinedCard(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp)) {
                        Text(stringResource(proposal.title) + " · " + proposal.label, style = MaterialTheme.typography.titleSmall)
                        Text(proposal.text)
                        if (proposal.delegate) {
                            TextButton(enabled = selected == null, onClick = {
                                if (live(entry) && inbox.resolve(entry)) delegate(proposal) else failed = true
                            }) { Text(stringResource(R.string.local_bot_delegate_review)) }
                        } else {
                            Text(stringResource(R.string.bot_request_hint), style = MaterialTheme.typography.bodySmall)
                            for (write in if (proposal.action == "write") listOf(false, true) else listOf(false)) {
                                TextButton(enabled = selected == null, onClick = {
                                    failed = false
                                    if (live(entry)) { selected = entry to write; picker.launch(null) } else failed = true
                                }) { Text(stringResource(if (write) R.string.bot_access_write else R.string.bot_access_read)) }
                            }
                        }
                        TextButton(enabled = selected == null, onClick = { inbox.resolve(entry, deny = true) }) {
                            Text(stringResource(R.string.bot_request_deny), color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            }
        }
    }
}
