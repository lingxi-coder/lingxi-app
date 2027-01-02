package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.project.ProjectSessionSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.withContext

/** No URI or document provider object is kept in the conversation list. */
internal data class BotHistoryFolder(val reference: BotChatFolder, val name: String, val writable: Boolean)
internal data class BotHistoryGroup(
    val folder: BotHistoryFolder?,
    val chats: List<ProjectSessionSummary>,
    val removed: Boolean = false,
)

internal fun botChatGroups(
    chats: List<ProjectSessionSummary>, folders: List<BotHistoryFolder>, binding: (String) -> String?,
): List<BotHistoryGroup> {
    val valid = folders.associateBy { it.reference.id }
    val active = mutableMapOf<String?, MutableList<ProjectSessionSummary>>()
    val removed = mutableListOf<ProjectSessionSummary>()
    for (chat in chats) {
        val id = binding(chat.sessionId)
        if (id != null && id !in valid) removed += chat
        else active.getOrPut(id) { mutableListOf() }.add(chat)
    }
    return buildList {
        add(BotHistoryGroup(null, active[null].orEmpty()))
        for (folder in folders) add(BotHistoryGroup(folder, active[folder.reference.id].orEmpty()))
        if (removed.isNotEmpty()) add(BotHistoryGroup(null, removed, removed = true))
    }
}

internal data class BotHistoryWindow(val groups: List<BotHistoryGroup>, val hidden: Int, val expandable: Boolean)

/** Filter the in-memory snapshot. Typing must never enumerate folders or reopen a document provider. */
internal fun botHistoryWindow(groups: List<BotHistoryGroup>, query: String, expanded: Boolean): BotHistoryWindow {
    val term = query.trim()
    var extra = 0
    val visible = groups.mapNotNull { group ->
        if (term.isNotEmpty()) {
            val matches = if (group.folder?.name?.contains(term, true) == true) group.chats
                else group.chats.filter { it.title.contains(term, true) }
            if (matches.isEmpty()) null else group.copy(chats = matches)
        } else if (!group.removed && group.chats.size > 5) {
            extra += group.chats.size - 5
            if (expanded) group else group.copy(chats = group.chats.take(5))
        } else group
    }
    return BotHistoryWindow(visible, if (expanded) 0 else extra, extra > 0)
}

internal val botFolderChanges = MutableStateFlow(0L)

@Composable
internal fun botAccountUid(): String? {
    val auth = remember { runCatching { FirebaseAuth.getInstance() }.getOrNull() }
    var uid by remember(auth) { mutableStateOf(auth?.currentUser?.uid) }
    DisposableEffect(auth) {
        val listener = FirebaseAuth.AuthStateListener { uid = it.currentUser?.uid }
        auth?.addAuthStateListener(listener)
        onDispose { auth?.removeAuthStateListener(listener) }
    }
    return uid
}

internal data class BotHistory(val groups: List<BotHistoryGroup> = emptyList(), val failed: Boolean = false)

@Composable
internal fun rememberBotHistory(bot: PersonalBotRow, enabled: Boolean): BotHistory {
    if (!enabled) return BotHistory(listOf(BotHistoryGroup(null, bot.chats)))
    val uid = botAccountUid()
    val context = LocalContext.current.applicationContext
    val changes by botFolderChanges.collectAsState()
    var resumed by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resumed++ }
    val owner = remember(uid, bot.record.id, bot.record.createdAtEpochMillis) {
        BotFolder.owner(uid, bot.record.id, bot.record.createdAtEpochMillis)
    }
    return key(owner, changes, resumed) {
        val result by produceState(BotHistory(), bot.chats) {
            value = try {
                withContext(Dispatchers.IO) {
                    val workspace = BotWorkspace(context, owner) { FirebaseAuth.getInstance().currentUser?.uid == uid }
                    val folders = workspace.availableFolders().map {
                        BotHistoryFolder(BotChatFolder(owner, it.id), it.label ?: it.name, it.writable)
                    }
                    BotHistory(botChatGroups(bot.chats, folders) { BotChatFolder.lookup(context, owner, it) })
                }
            } catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { BotHistory(failed = true) }
        }
        result
    }
}

@Composable
internal fun BotHistoryHeader(group: BotHistoryGroup, open: ((BotChatFolder) -> Unit)?) {
    val folder = group.folder
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(folder?.name ?: stringResource(if (group.removed) R.string.bot_groups_removed else R.string.bot_groups_home),
                style = MaterialTheme.typography.titleSmall)
            if (folder != null) Text(stringResource(if (folder.writable) R.string.bot_access_rw else R.string.bot_access_ro),
                style = MaterialTheme.typography.bodySmall)
            if (group.removed) Text(stringResource(R.string.bot_groups_hint), style = MaterialTheme.typography.bodySmall)
        }
        if (folder != null && open != null) {
            TextButton(onClick = { open(folder.reference) }, modifier = Modifier.testTag("bots.folder.new.${folder.reference.id}")) {
                Text(stringResource(R.string.remote_bot_new_chat))
            }
        }
    }
}
