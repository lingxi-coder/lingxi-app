package com.lingxi.code.bots

import android.content.Context
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lingxi.code.R
import com.lingxi.code.bindings.android.BotPayloadFile
import com.lingxi.code.bindings.android.installPersonalBotSkill
import com.lingxi.code.bindings.android.revisePersonalBotSkill
import com.lingxi.code.bindings.android.personalBotSkillFiles
import com.lingxi.code.bindings.android.BotLibraryArea
import com.lingxi.code.bindings.android.BotLibraryEntry
import com.lingxi.code.bindings.android.BotLibraryScope
import com.lingxi.code.bindings.android.editPersonalBotContent
import com.lingxi.code.bindings.android.personalBotContent
import com.lingxi.code.bindings.android.personalBotEntries
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.project.BotPrivateSkill
import com.lingxi.code.project.MobileUserStorage
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.InputStream
import java.text.DateFormat
import java.util.Date

/** One logical project throughout an edit. Resolve the host root off the UI thread. */
internal class PersonalBotLibrary(
    private val context: Context,
    private val area: BotLibraryArea,
    record: ProjectRecord?,
    private val owner: String = "",
) {
    private val project = record?.id.orEmpty()
    private val revision = record?.personalBot?.revision ?: 0L
    private val scope by lazy {
        BotLibraryScope(MobileUserStorage.directories(context).configHome, project, revision, owner)
    }
    suspend fun entries() = withContext(Dispatchers.IO) { personalBotEntries(scope, area) }
    suspend fun read(name: String) = withContext(Dispatchers.IO) { personalBotContent(scope, area, name) }
    suspend fun save(name: String, expected: String?, text: String?) = withContext(Dispatchers.IO) {
        editPersonalBotContent(scope, area, name, expected, text)
    }
}

internal fun readSkillDocument(input: InputStream): String {
    val buffer = ByteArray(128 * 1024 + 1)
    var count = 0
    while (count < buffer.size) {
        val size = input.read(buffer, count, buffer.size - count)
        if (size < 0) break
        require(size > 0)
        count += size
    }
    require(count < buffer.size)
    return buffer.decodeToString(0, count, throwOnInvalidSequence = true)
}

internal fun validMemoryFile(name: String, text: String): Boolean =
    name.matches(Regex("""[\p{L}\p{N}][\p{L}\p{N} _.-]{0,120}\.md""")) && ".." !in name &&
        text.length <= 128 * 1024 && '\u0000' !in text &&
        text.toByteArray().let { it.size <= 128 * 1024 && it.toString(Charsets.UTF_8) == text }

@Composable
internal fun BotMemoryAction(record: ProjectRecord) {
    var active by remember(record.id, record.personalBot?.revision) { mutableStateOf(false) }
    SettingsRow(stringResource(R.string.local_bot_memories), icon = LXIconName.Brain, onTap = { active = true })
    if (active) BotContentDialog(record, null, onClose = { active = false })
}

private data class EditorItem(val original: BotPrivateSkill?, val name: String, val text: String,
                              val files: List<BotPayloadFile> = emptyList())

@Composable
internal fun BotContentDialog(
    record: ProjectRecord?,
    skills: PersonalBotProfile?,
    onClose: () -> Unit,
    onChange: (PersonalBotProfile) -> Unit = {},
) {
    val context = LocalContext.current.applicationContext
    val memory = skills == null
    val library = remember(record?.id, record?.personalBot?.revision, memory) {
        PersonalBotLibrary(context, if (memory) BotLibraryArea.MEMORY else BotLibraryArea.IMPORT_SKILL, record)
    }
    val scope = rememberCoroutineScope()
    var importing by remember { mutableStateOf(false) }
    var search by remember(memory, importing) { mutableStateOf("") }
    var editingNote by remember { mutableStateOf(false) }
    var listing by remember { mutableStateOf<List<BotLibraryEntry>>(emptyList()) }
    var editor by remember { mutableStateOf<EditorItem?>(null) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var discard by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    fun perform(work: suspend () -> Unit) {
        if (busy) return
        busy = true
        failed = false
        scope.launch {
            try { work() }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { failed = true }
            finally { busy = false }
        }
    }
    fun refresh() = perform { listing = library.entries() }
    LaunchedEffect(library) { if (memory) refresh() }
    fun preview(files: List<BotPayloadFile>, suggestion: String = ""): EditorItem {
        val text = files.single { it.path == "SKILL.md" }.bytes.decodeToString(throwOnInvalidSequence = true)
        val name = text.lineSequence().take(32).firstOrNull { it.startsWith("name:") }
            ?.substringAfter(':')?.trim()?.trim('"', 39.toChar()) ?: suggestion
        return EditorItem(null, name, text, files)
    }
    val directory = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) perform { editor = preview(readBotDocuments(context, listOf(uri), true)) }
    }
    val file = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) perform {
            val text = withContext(Dispatchers.IO) {
                check(uri.scheme == "content")
                checkNotNull(context.contentResolver.openInputStream(uri)).use(::readSkillDocument)
            }
            val name = text.lineSequence().take(32).firstOrNull { it.startsWith("name:") }
                ?.substringAfter(':')?.trim()?.trim('"', '\'').orEmpty()
            editor = EditorItem(null, name, text)
        }
    }
    fun back() {
        if (busy) return
        failed = false
        val item = editor
        when {
            item != null -> {
                if (item.name != item.original?.name.orEmpty() || item.text != item.original?.text.orEmpty()) discard = true
                else editor = null
            }
            importing -> importing = false
            else -> onClose()
        }
    }
    fun save(item: EditorItem, remove: Boolean) = perform {
        val next = if (remove) null else {
            val original = item.original
            val bundle = when {
                item.files.isNotEmpty() -> withContext(Dispatchers.IO) {
                    installPersonalBotSkill(botFileScope(context, checkNotNull(record)), item.files.map {
                        if (it.path == "SKILL.md") BotPayloadFile(it.path, item.text.toByteArray()) else it
                    })
                }
                original?.bundle != null && original.text != item.text -> withContext(Dispatchers.IO) {
                    revisePersonalBotSkill(botFileScope(context, checkNotNull(record)), original.bundle, item.text)
                }
                else -> original?.bundle
            }
            BotPrivateSkill(item.name, item.text, bundle)
        }
        if (skills == null) library.save(item.name, item.original?.text, next?.text)
        else onChange(skills.changePrivateSkill(item.original, next))
        if (item.original?.name != next?.name) search = ""
        editor = null
        importing = false
        if (memory) listing = library.entries()
    }
    val title = when {
        importing && editor == null -> R.string.local_bot_import_skill
        memory -> R.string.local_bot_memories
        else -> R.string.local_bot_private_skills
    }
    Dialog(onDismissRequest = ::back, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.widthIn(max = 640.dp).fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding().testTag("bots.library")) {
                PageTopBar(stringResource(title), ::back)
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (failed) {
                    Text(stringResource(R.string.local_bot_library_error), Modifier.padding(16.dp), color = MaterialTheme.colorScheme.error)
                    if (editor == null && (memory || importing)) TextButton(onClick = ::refresh) {
                        Text(stringResource(R.string.common_retry))
                    }
                }
                val item = editor
                if (item != null) {
                    val preview = memory && item.original != null && !editingNote
                    val valid = remember(item, skills) {
                        if (skills == null) validMemoryFile(item.name, item.text)
                        else runCatching { skills.changePrivateSkill(item.original, BotPrivateSkill(item.name, item.text)) }.isSuccess
                    }
                    Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        OutlinedTextField(item.name, { editor = item.copy(name = it) }, readOnly = memory && item.original != null,
                            enabled = !busy, singleLine = true, colors = lingxiOutlinedColors(),
                            modifier = Modifier.fillMaxWidth().testTag("bots.library.name"),
                            label = { Text(stringResource(if (memory) R.string.local_bot_memory_file else R.string.local_bot_skill_name)) })
                        if (!memory && item.original != null && item.original.name != item.name) {
                            Text(stringResource(R.string.bot_catalog_rename_hint), style = MaterialTheme.typography.bodySmall)
                        }
                        if (preview) TextButton({ editingNote = true }, enabled = !busy,
                            modifier = Modifier.testTag("bots.library.editMemory")) { Text(stringResource(R.string.bot_note_edit)) }
                        OutlinedTextField(item.text, { editor = item.copy(text = it) }, enabled = !busy, readOnly = preview,
                            modifier = Modifier.fillMaxWidth().testTag("bots.library.text"), minLines = 8, maxLines = 20,
                            colors = lingxiOutlinedColors(), label = { Text(if (memory) "Markdown" else "SKILL.md") })
                        Text(stringResource(if (memory) R.string.local_bot_memory_rules else R.string.local_bot_skill_rules),
                            style = MaterialTheme.typography.bodySmall)
                        if (item.files.isNotEmpty()) {
                            Text(stringResource(R.string.bot_skill_folder_hint))
                            Text(item.files.joinToString("\n") { it.path + " · " + it.bytes.size + " B" },
                                style = MaterialTheme.typography.bodySmall)
                        }
                        if (!preview) Button(onClick = { save(item, false) }, enabled = !busy && valid,
                            modifier = Modifier.fillMaxWidth().testTag("bots.library.save")) {
                            Text(stringResource(if (memory) R.string.common_save else R.string.common_done))
                        }
                        if (item.original != null) TextButton(onClick = { deleting = true }, enabled = !busy,
                            modifier = Modifier.testTag("bots.library.delete")) {
                            Text(stringResource(R.string.common_delete), color = MaterialTheme.colorScheme.error)
                        }
                    }
                } else {
                    val term = search.trim()
                    val files = remember(listing, term) {
                        if (term.isEmpty()) listing else listing.filter {
                            it.name.contains(term, true) || it.detail.contains(term, true)
                        }
                    }
                    val local = remember(skills?.privateSkills, term) {
                        skills?.privateSkills.orEmpty().filter { term.isEmpty() || it.command.contains(term, true) || it.text.contains(term, true) }
                    }
                    val stored = memory || importing
                    if (search.isNotEmpty() || (if (stored) listing.size else skills?.privateSkills?.size ?: 0) > 1) {
                        OutlinedTextField(search, { search = it }, singleLine = true, label = { Text(stringResource(R.string.chat_tool_verb_search)) },
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).testTag("bots.library.search"))
                    }
                    LazyColumn(Modifier.fillMaxWidth().weight(1f), contentPadding = PaddingValues(16.dp)) {
                        if (term.isNotEmpty() && (if (stored) files.isEmpty() else local.isEmpty()))
                            item { Text(stringResource(R.string.drawer_no_match)) }
                        if (!importing) item {
                            Text(stringResource(if (memory) R.string.local_bot_memory_hint else R.string.local_bot_private_hint),
                                style = MaterialTheme.typography.bodyMedium)
                            Button(onClick = { editor = EditorItem(null, "", ""); failed = false }, enabled = !busy,
                                modifier = Modifier.fillMaxWidth().testTag("bots.library.new")) {
                                Text(stringResource(R.string.common_create))
                            }
                            if (!memory) {
                                if (record != null) {
                                    TextButton(onClick = { directory.launch(null) }, enabled = !busy) {
                                        Text(stringResource(R.string.bot_skill_folder))
                                    }
                                } else Text(stringResource(R.string.bot_skill_save_first))
                                TextButton(onClick = { importing = true; refresh() }, enabled = !busy) {
                                    Text(stringResource(R.string.local_bot_import_skill))
                                }
                                TextButton(onClick = { file.launch(arrayOf("text/*", "application/octet-stream")) }, enabled = !busy) {
                                    Text(stringResource(R.string.local_bot_import_file))
                                }
                            }
                        }
                        if (memory || importing) {
                            if (!busy && !failed && listing.isEmpty()) item {
                                Text(stringResource(if (memory) R.string.local_bot_memory_empty else R.string.skills_empty_state))
                            }
                            items(files, key = { it.name }) { entry ->
                                LibraryRow(entry, !busy) {
                                    perform {
                                        if (!memory && record != null) {
                                            val files = withContext(Dispatchers.IO) {
                                                personalBotSkillFiles(botFileScope(context, record), entry.name)
                                            }
                                            editor = preview(files, entry.name)
                                        } else {
                                            val text = library.read(entry.name)
                                            editingNote = false
                                            editor = EditorItem(if (memory) BotPrivateSkill(entry.name, text) else null, entry.name, text)
                                        }
                                    }
                                }
                            }
                        } else items(local, key = { it.name }) { skill ->
                            ListItem(headlineContent = { Text("/" + skill.command) },
                                supportingContent = { Text(skill.text, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                                modifier = Modifier.testTag("bots.library." + skill.name).clickable(enabled = !busy) {
                                    editor = EditorItem(skill, skill.name, skill.text)
                                })
                        }
                    }
                }
            }
        }
        if (discard || deleting) {
            val action = if (deleting) R.string.common_delete else R.string.connect_discard_action
            AlertDialog(onDismissRequest = { discard = false; deleting = false },
                title = { Text(stringResource(action)) },
                text = { Text(if (deleting) editor?.name.orEmpty() else stringResource(R.string.local_bot_discard_body)) },
                confirmButton = {
                    TextButton(onClick = {
                        if (deleting) editor?.let { save(it, true) } else editor = null
                        discard = false; deleting = false
                    }, modifier = Modifier.testTag("bots.library.confirm")) { Text(stringResource(action)) }
                }, dismissButton = {
                    TextButton(onClick = { discard = false; deleting = false }) { Text(stringResource(R.string.common_cancel)) }
                })
        }
    }
}

@Composable
internal fun LibraryRow(entry: BotLibraryEntry, enabled: Boolean, onClick: () -> Unit) {
    val modified = remember(entry.modifiedMs) { DateFormat.getDateTimeInstance().format(Date(entry.modifiedMs)) }
    ListItem(headlineContent = { Text(entry.name) }, supportingContent = {
        Text(listOf(entry.detail, "$modified · " + entry.size + " B").filter(String::isNotEmpty).joinToString("\n"), maxLines = 3)
    }, modifier = Modifier.clickable(enabled = enabled, onClick = onClick))
}
