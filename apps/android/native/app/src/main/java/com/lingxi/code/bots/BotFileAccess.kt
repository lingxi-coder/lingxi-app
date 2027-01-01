package com.lingxi.code.bots

import android.content.Context
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.documentfile.provider.DocumentFile
import com.lingxi.code.R
import com.lingxi.code.bindings.android.*
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.project.MobileUserStorage
import com.lingxi.code.project.ProjectRecord
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.util.UUID

internal const val BOT_MIB = 1024 * 1024

internal fun checkedBotFiles(entries: List<BotPayloadFile>, skill: Boolean): List<BotPayloadFile> {
    require(entries.size in 1..(if (skill) 512 else 16))
    require(entries.sumOf { it.bytes.size.toLong() } <= (if (skill) 16 else 64) * BOT_MIB)
    val seen = HashSet<String>()
    for (file in entries) {
        require(file.bytes.size <= 32 * BOT_MIB && file.path.toByteArray().size <= 1024)
        val parts = file.path.split('/')
        require(parts.size <= 9 && parts.all { name ->
            name.length in 1..200 && name.trim() == name && name !in setOf(".", "..") &&
                name.none { it.isISOControl() || it == '\\' || it == ':' }
        } && seen.add(file.path.lowercase()))
    }
    if (skill) require(entries.any { it.path == "SKILL.md" })
    return entries
}

/** Read the OS selection now. Neither a file URI nor a persistent permission is saved. */
internal suspend fun readBotDocuments(
    context: Context, uris: List<Uri>, folder: Boolean,
    skill: Boolean = folder, selected: List<BotPayloadFile> = emptyList(),
    maxFileBytes: Int = 32 * BOT_MIB,
): List<BotPayloadFile> =
    withContext(Dispatchers.IO) {
        val result = selected.toMutableList()
        var budget = (if (skill) 16 else 64) * BOT_MIB - result.sumOf { it.bytes.size }
        var nodes = 0
        suspend fun collect(document: DocumentFile, parent: String, depth: Int) {
            currentCoroutineContext().ensureActive()
            require(++nodes <= 1024 && depth <= 8 && document.uri.scheme == "content")
            val name = checkNotNull(document.name)
            require(name !in setOf("", ".", "..") && '/' !in name && '\\' !in name)
            if (!skill && folder && name.startsWith(".")) return
            val path = parent + name
            if (document.isDirectory) {
                require(folder)
                document.listFiles().forEach { collect(it, "$path/", depth + 1) }
            } else {
                require(document.isFile && result.size < (if (skill) 512 else 16))
                val cap = minOf(maxFileBytes, budget)
                require(document.length() <= cap)
                val data = ByteArrayOutputStream()
                checkNotNull(context.contentResolver.openInputStream(document.uri)).use { input ->
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = input.read(buffer)
                        if (n < 0) break
                        require(n > 0 && data.size() + n <= cap)
                        data.write(buffer, 0, n)
                    }
                }
                budget -= data.size()
                result += BotPayloadFile(path, data.toByteArray())
            }
        }
        for (uri in uris) {
            require(uri.scheme == "content")
            if (folder) checkNotNull(DocumentFile.fromTreeUri(context, uri)).listFiles().forEach { collect(it, "", 0) }
            else collect(checkNotNull(DocumentFile.fromSingleUri(context, uri)), "", 0)
        }
        require(result.size > selected.size)
        checkedBotFiles(result, skill)
    }

internal fun botFileScope(context: Context, record: ProjectRecord?, owner: String = "") =
    BotLibraryScope(MobileUserStorage.directories(context).configHome, record?.id.orEmpty(),
        record?.personalBot?.revision ?: 0L, owner)

internal suspend fun deliverAttachments(context: Context, from: ProjectRecord, to: ProjectRecord, owner: String,
                                        files: List<BotPayloadFile>, task: String): String = withContext(Dispatchers.IO) {
    deliverBotAttachments(botFileScope(context, to, owner), botFileScope(context, from, owner), files,
        UUID.randomUUID().toString(), task)
}

@Composable
internal fun BotAttachmentPicker(
    record: ProjectRecord, files: List<BotPayloadFile>, onBusy: (Boolean) -> Unit, returning: Boolean = false,
    onChange: (List<BotPayloadFile>) -> Unit,
) {
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var listing by remember { mutableStateOf<List<BotLibraryEntry>?>(null) }
    fun perform(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        onBusy(true)
        failed = false
        scope.launch {
            try { block() } catch (e: CancellationException) { throw e }
            catch (_: Exception) { failed = true }
            finally { busy = false; onBusy(false) }
        }
    }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { selected ->
        if (selected.isNotEmpty()) perform { onChange(readBotDocuments(context, selected, false, selected = files)) }
    }
    val folder = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { selected ->
        if (selected != null) perform {
            onChange(readBotDocuments(context, listOf(selected), folder = true, skill = false, selected = files))
        }
    }
    val workspaceTitle = if (returning) R.string.bot_return_choose else R.string.bot_transfer_workspace
    Text(stringResource(if (returning) R.string.bot_return_hint else R.string.bot_transfer_hint),
        style = MaterialTheme.typography.bodySmall)
    files.forEach { file ->
        Row(Modifier.fillMaxWidth()) {
            Text(file.path + " · " + file.bytes.size + " B", Modifier.weight(1f))
            TextButton(onClick = { onChange(files - file) }, enabled = !busy) { Text(stringResource(R.string.common_delete)) }
        }
    }
    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (failed) Text(stringResource(R.string.bot_transfer_error), color = MaterialTheme.colorScheme.error)
    if (!returning) TextButton(enabled = !busy, onClick = { folder.launch(null) }) {
        Text(stringResource(R.string.bot_transfer_folder))
    }
    if (!returning) TextButton(enabled = !busy, onClick = { picker.launch(arrayOf("*/*")) }, modifier = Modifier.testTag("bots.files.add")) {
        Text(stringResource(R.string.bot_transfer_add))
    }
    TextButton(enabled = !busy, onClick = { perform {
        listing = withContext(Dispatchers.IO) { personalBotWorkspaceFiles(botFileScope(context, record)) }
    } }, modifier = Modifier.testTag("bots.files.workspace")) { Text(stringResource(workspaceTitle)) }
    listing?.let { rows ->
        ModelSelectionSheet(stringResource(workspaceTitle), { listing = null }) {
            LazyColumn(Modifier.weight(1f)) {
                if (rows.isEmpty()) item { Text(stringResource(R.string.bot_transfer_empty), Modifier.padding(16.dp)) }
                items(rows, key = { it.name }) { row ->
                    TextButton(enabled = !busy, onClick = {
                        listing = null
                        perform {
                            require(files.sumOf { it.bytes.size } + row.size <= 64L * BOT_MIB)
                            val file = withContext(Dispatchers.IO) { personalBotWorkspaceFile(botFileScope(context, record), row.name) }
                            onChange(checkedBotFiles(files + file, false))
                        }
                    }) { Text(row.name + " · " + row.size + " B") }
                }
            }
        }
    }
}

/** No returning text or file is written to the requester until the owner approves this list. */
@Composable
internal fun BotReturnFiles(
    requester: ProjectRecord, recipient: ProjectRecord, owner: String, reply: String, current: () -> Boolean,
) {
    var open by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var writing by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var path by remember { mutableStateOf<String?>(null) }
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var files by remember { mutableStateOf(listOf(BotPayloadFile("reply.md", reply.toByteArray()))) }
    if (path != null) {
        Text(requester.name + " · " + path)
    } else if (!open) {
        TextButton(onClick = { open = true }, modifier = Modifier.testTag("bots.return.open")) {
            Text(stringResource(R.string.bot_return_title))
        }
    } else if (writing) {
        LinearProgressIndicator(Modifier.fillMaxWidth())
    } else {
        BotAttachmentPicker(recipient, files, { busy = it }, returning = true) { files = it }
        if (failed) Text(stringResource(R.string.bot_transfer_error), color = MaterialTheme.colorScheme.error)
        Button(enabled = files.isNotEmpty() && !busy, modifier = Modifier.testTag("bots.return.allow"), onClick = {
            val approved = files
            writing = true
            failed = false
            scope.launch {
                try {
                    check(current())
                    path = withContext(Dispatchers.IO) {
                        returnBotArtifacts(botFileScope(context, requester, owner), botFileScope(context, recipient, owner),
                            approved, UUID.randomUUID().toString())
                    }
                    files = emptyList()
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
                finally { writing = false }
            }
        }) { Text(stringResource(R.string.bot_return_allow) + " · " + requester.name) }
        TextButton(enabled = !busy, onClick = {
            files = listOf(BotPayloadFile("reply.md", reply.toByteArray()))
            open = false
        }) { Text(stringResource(R.string.common_cancel)) }
    }
}
