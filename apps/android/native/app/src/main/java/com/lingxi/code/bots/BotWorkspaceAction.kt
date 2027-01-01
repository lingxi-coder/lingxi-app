package com.lingxi.code.bots

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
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
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.settings.SettingsRow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun BotWorkspaceAction(bot: PersonalBotRow, store: ProjectStore, turn: (suspend (String, String, String) -> String)?,
                                openChat: ((BotChatFolder) -> Unit)? = null) {
    var showing by remember(bot.record.id) { mutableStateOf(false) }
    SettingsRow(stringResource(R.string.bot_access_title), icon = LXIconName.Folder, onTap = { showing = true })
    if (!showing) return
    val context = LocalContext.current
    val auth = remember { FirebaseAuth.getInstance() }
    val owner = remember { auth.currentUser }
    val record = bot.record
    val participant = remember(record) { LocalDelegate.from(record) }
    fun valid() = auth.currentUser === owner && !store.state.value.storageUnavailable &&
        store.state.value.projects.singleOrNull { it.record.id == record.id }?.record?.let {
            it.personalBot == record.personalBot && it.createdAtEpochMillis == record.createdAtEpochMillis
        } == true
    DisposableEffect(auth, owner) {
        val listener = FirebaseAuth.AuthStateListener { if (it.currentUser !== owner) showing = false }
        auth.addAuthStateListener(listener)
        onDispose { auth.removeAuthStateListener(listener) }
    }
    val manager = remember(record, owner) {
        BotWorkspace(context, BotFolder.owner(owner?.uid, record.id, record.createdAtEpochMillis), ::valid)
    }
    key(manager) {
        val chat = openChat?.let { start ->
            { folder: BotFolder ->
                if (valid()) {
                    showing = false
                    start(BotChatFolder(folder.owner, folder.id))
                }
            }
        }
        BotWorkspaceDialog(manager, participant.takeIf { turn != null }, { showing = false }, chat) { model, role, prompt ->
            check(valid())
            checkNotNull(turn)(model, role, prompt).also { check(valid()) }
        }
    }
}

@Composable
private fun BotWorkspaceDialog(manager: BotWorkspace, bot: LocalDelegate?, close: () -> Unit,
                               chat: ((BotFolder) -> Unit)?,
                               invoke: suspend (String, String, String) -> String) {
    val scope = rememberCoroutineScope()
    var folders by remember { mutableStateOf(emptyList<BotFolder>()) }
    var folder by remember { mutableStateOf<BotFolder?>(null) }
    var renaming by remember { mutableStateOf<BotFolder?>(null) }
    var label by remember { mutableStateOf("") }
    var search by remember { mutableStateOf("") }
    var references by remember { mutableStateOf(emptyList<BotWorkspaceText.Reference>()) }
    var choosingReference by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf("") }
    var history by remember { mutableStateOf(emptyList<BotWorkspaceText.Exchange>()) }
    var files by remember { mutableStateOf(emptyList<String>()) }
    var path by remember { mutableStateOf<String?>(null) }
    var input by remember { mutableStateOf("") }
    var question by remember { mutableStateOf("") }
    var answer by remember { mutableStateOf<String?>(null) }
    var edit by remember { mutableStateOf(false) }
    var writable by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf(false) }
    var saved by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf(false) }
    fun work(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = false
        scope.launch {
            try { block() } catch (e: CancellationException) { throw e }
            catch (_: Exception) { error = true }
            finally { busy = false }
        }
    }
    LaunchedEffect(manager) { work { folders = manager.list() } }
    val choose = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) work { manager.attach(uri, writable); folders = manager.list() }
    }
    fun back() {
        error = false
        when {
            busy -> close()
            choosingReference -> choosingReference = false
            path != null -> {
                path = null; input = ""; question = ""; answer = null; saved = false
                history = emptyList(); references = emptyList()
            }
            folder != null -> { folder = null; files = emptyList(); search = "" }
            else -> close()
        }
    }
    Dialog(onDismissRequest = ::back, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding()) {
                PageTopBar(path ?: folder?.label ?: folder?.name ?: stringResource(R.string.bot_access_title), ::back) {}
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (error) Text(stringResource(R.string.bot_access_error), Modifier.padding(16.dp), color = MaterialTheme.colorScheme.error)
                val selected = folder
                val document = path
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (selected == null) {
                        item { Text(stringResource(R.string.bot_access_hint)) }
                        item {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                for (mode in listOf(false, true)) {
                                    OutlinedButton(enabled = !busy, onClick = {
                                        writable = mode
                                        choose.launch(null)
                                    }, modifier = Modifier.weight(1f)) {
                                        Text(stringResource(if (mode) R.string.bot_access_write else R.string.bot_access_read))
                                    }
                                }
                            }
                        }
                        items(folders, key = { it.id }) { grant ->
                            Row {
                                TextButton(modifier = Modifier.weight(1f), enabled = !busy, onClick = { work {
                                    files = manager.files(grant)
                                    folder = grant
                                } }) {
                                    Column {
                                        Text(grant.label ?: grant.name, style = MaterialTheme.typography.titleMedium)
                                        if (grant.label != null) Text(grant.name, style = MaterialTheme.typography.bodySmall)
                                        Text(stringResource(if (grant.writable) R.string.bot_access_rw else R.string.bot_access_ro))
                                    }
                                }
                                Column {
                                    TextButton(enabled = !busy, onClick = {
                                        label = grant.label.orEmpty()
                                        renaming = grant
                                    }) { Text(stringResource(R.string.bot_access_label)) }
                                    if (grant.writable) TextButton(enabled = !busy, onClick = { work {
                                        manager.restrict(grant, remove = false)
                                        folders = manager.list()
                                    } }) { Text(stringResource(R.string.bot_access_downgrade)) }
                                    TextButton(enabled = !busy, onClick = { work {
                                        manager.restrict(grant, remove = true)
                                        folders = manager.list()
                                    } }) { Text(stringResource(R.string.bot_access_revoke)) }
                                }
                            }
                        }
                    } else if (document == null) {
                        if (chat != null) item {
                            Button(onClick = { chat(selected) }, enabled = !busy) {
                                Text(stringResource(R.string.bot_scope_chat))
                            }
                        }
                        item {
                            OutlinedTextField(search, { search = it }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                                label = { Text(stringResource(R.string.bot_access_find)) })
                        }
                        val matches = files.filter { it.contains(search.trim(), ignoreCase = true) }
                        if (matches.isEmpty()) item { Text(stringResource(R.string.bot_transfer_empty)) }
                        items(matches) { name ->
                            TextButton(enabled = !busy, onClick = { work {
                                input = manager.read(selected, name)
                                path = name
                            } }) { Text(name) }
                        }
                    } else if (choosingReference) {
                        item {
                            Text(stringResource(R.string.bot_access_references_hint))
                            OutlinedTextField(filter, { filter = it }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                                label = { Text(stringResource(R.string.bot_access_find)) })
                        }
                        val matches = files.filter { name ->
                            name != document && name.contains(filter.trim(), ignoreCase = true) && references.none { it.file == name }
                        }
                        if (matches.isEmpty()) item { Text(stringResource(R.string.bot_transfer_empty)) }
                        items(matches) { name ->
                            TextButton(enabled = !busy, onClick = { work {
                                val next = references + BotWorkspaceText.Reference(name, manager.read(selected, name))
                                BotWorkspaceText.validate(document, input, next)
                                references = next
                                choosingReference = false
                                answer = null
                                saved = false
                            } }) { Text(name) }
                        }
                    } else {
                        item { SelectionContainer { Text(input) } }
                        if (files.size > 1) item {
                            Text(stringResource(R.string.bot_access_references_hint), style = MaterialTheme.typography.bodySmall)
                            if (history.isEmpty() && references.size < BotWorkspaceText.MAX_REFERENCES) {
                                TextButton(enabled = !busy, onClick = { filter = ""; choosingReference = true },
                                    modifier = Modifier.testTag("bots.workspace.reference")) {
                                    Text(stringResource(R.string.bot_access_reference))
                                }
                            }
                        }
                        items(references, key = { it.file }) { ref ->
                            var expanded by remember { mutableStateOf(false) }
                            Row {
                                TextButton(modifier = Modifier.weight(1f), onClick = { expanded = !expanded }) { Text(ref.file) }
                                if (history.isEmpty()) TextButton(enabled = !busy, onClick = {
                                    references = references - ref; answer = null; saved = false; error = false
                                }) { Text(stringResource(R.string.bot_access_unlink)) }
                            }
                            if (expanded) SelectionContainer { Text(ref.contents) }
                        }
                        if (history.isNotEmpty()) {
                            item {
                                Text(stringResource(R.string.bot_access_history), style = MaterialTheme.typography.bodySmall)
                                TextButton(enabled = !busy, onClick = { history = emptyList(); answer = null }) {
                                    Text(stringResource(R.string.bot_access_clear))
                                }
                            }
                            items(history) { previous ->
                                SelectionContainer {
                                    Column {
                                        Text(previous.task, style = MaterialTheme.typography.titleSmall)
                                        Text(previous.reply)
                                    }
                                }
                            }
                        }
                        item { Text(bot?.model?.takeIf(::qualifiedTeamModel) ?: stringResource(R.string.local_bot_invalid_model),
                            style = MaterialTheme.typography.bodySmall) }
                        item {
                            OutlinedTextField(question, { question = it; answer = null; saved = false },
                                label = { Text(stringResource(R.string.bot_access_task)) }, enabled = !busy, modifier = Modifier.fillMaxWidth())
                        }
                        item {
                            Row {
                                for (change in if (selected.writable) listOf(false, true) else listOf(false)) {
                                    Button(enabled = !busy && qualifiedTeamModel(bot?.model.orEmpty()) && question.isNotBlank(),
                                        onClick = { work {
                                            val agent = checkNotNull(bot)
                                            answer = null
                                            manager.verify(selected, document, input, references)
                                            val prompt = BotWorkspaceText.prompt(question, document, input, change, history, references)
                                            val result = invoke(agent.model, agent.role, prompt)
                                            manager.verify(selected, document, input, references)
                                            require(result.isNotBlank() && BotWorkspaceText.text(result.toByteArray()) == result)
                                            edit = change; answer = result; saved = false
                                        } }, modifier = Modifier.weight(1f)) {
                                        Text(stringResource(if (change) R.string.bot_access_edit else R.string.bot_access_ask))
                                    }
                                }
                            }
                        }
                        answer?.let { text ->
                            item { SelectionContainer { Text(text) } }
                            item {
                                TextButton(enabled = !busy && history.size < 8, onClick = {
                                    val turns = history + BotWorkspaceText.Exchange(question, text)
                                    if (runCatching { BotWorkspaceText.prompt("?", document, input, false, turns, references) }.isSuccess) {
                                        history = turns
                                        question = ""; answer = null; saved = false; error = false
                                    } else error = true
                                }) { Text(stringResource(R.string.bot_access_continue)) }
                                if (history.size >= 8) Text(stringResource(R.string.local_bot_delegate_context_limit))
                            }
                            if (edit && selected.writable) item {
                                Button(enabled = !busy && !saved, onClick = { confirm = true }, modifier = Modifier.testTag("bots.workspace.write")) {
                                    Text(stringResource(if (saved) R.string.bot_access_saved else R.string.bot_access_apply))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    renaming?.let { grant ->
        AlertDialog(onDismissRequest = { renaming = null }, title = { Text(stringResource(R.string.bot_access_label)) },
            text = {
                OutlinedTextField(label, { label = it }, singleLine = true, label = { Text(grant.name) },
                    supportingText = { Text(stringResource(R.string.bot_access_label_hint)) })
            }, confirmButton = {
                TextButton(enabled = !busy && runCatching { grant.labeled(label) }.isSuccess, onClick = {
                    renaming = null
                    work { manager.rename(grant, label); folders = manager.list() }
                }) { Text(stringResource(R.string.common_save)) }
            }, dismissButton = { TextButton(onClick = { renaming = null }) { Text(stringResource(R.string.common_cancel)) } })
    }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false },
        title = { Text(stringResource(R.string.bot_access_apply)) }, text = { Text(path.orEmpty()) },
        confirmButton = { TextButton(onClick = {
            confirm = false
            work {
                val output = checkNotNull(answer)
                manager.write(checkNotNull(folder), checkNotNull(path), input, output, references)
                saved = true; input = output
            }
        }) { Text(stringResource(R.string.common_save)) } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text(stringResource(R.string.common_cancel)) } })
}
