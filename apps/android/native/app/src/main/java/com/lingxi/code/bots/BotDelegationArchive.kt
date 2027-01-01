package com.lingxi.code.bots

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import com.lingxi.code.project.ProjectRecord
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date
import java.util.UUID

/** Rank locally. Nothing is sent to a provider until the review is confirmed. */
internal fun recommendDelegate(source: String, task: String, records: List<ProjectRecord>): String? {
    val text = task.lowercase()
    val candidates = records.mapNotNull { record ->
        val bot = LocalDelegate.from(record) ?: return@mapNotNull null
        if (bot.id == source || !bot.accepts(source) || !qualifiedTeamModel(bot.model)) return@mapNotNull null
        fun hits(value: String): Int = value.lowercase().split(Regex("""[^\p{L}\p{N}]+"""))
            .filter { it.length > 1 }.distinct().sumOf { term ->
                when {
                    term in text -> 8 + term.length.coerceAtMost(16)
                    term.any { it.code >= 0x3000 } -> term.windowed(2).distinct().count { it in text }
                    else -> 0
                }
            }
        bot.id to (hits(bot.name) * 3 + hits(record.personalBot!!.description))
    }.sortedByDescending { it.second }
    val best = candidates.firstOrNull() ?: return null
    return best.first.takeIf { candidates.size == 1 || best.second > candidates[1].second }
}

/** Explicitly saved text only. Rebuild participants from the live catalog, never persisted roles. */
internal data class BotDelegationArchive(
    val sourceId: String, val sourceRevision: Long,
    val targetId: String, val targetRevision: Long, val targetName: String,
    val turns: List<LocalDelegation.Exchange>,
) {
    companion object {
        fun snapshot(request: LocalDelegation, reply: String, summary: String?) =
            BotDelegationArchive(request.source.id, request.source.revision, request.target.id, request.target.revision,
                request.target.name, request.history + LocalDelegation.Exchange(request.task, reply, summary))

        fun decode(text: String): BotDelegationArchive {
            val data = JSONObject(text)
            require(data.getInt("version") == 1)
            val rows = data.getJSONArray("turns")
            require(rows.length() in 1..21)
            return BotDelegationArchive(data.getString("sourceId"), data.getLong("sourceRevision"),
                data.getString("targetId"), data.getLong("targetRevision"), data.getString("targetName"),
                List(rows.length()) { index ->
                    val row = rows.getJSONObject(index)
                    LocalDelegation.Exchange(row.getString("task"), row.getString("reply"),
                        if (row.has("summary")) row.getString("summary") else null)
                })
        }
    }

    fun encode(): String = JSONObject().put("version", 1).put("sourceId", sourceId)
        .put("sourceRevision", sourceRevision).put("targetId", targetId)
        .put("targetRevision", targetRevision).put("targetName", targetName)
        .put("turns", JSONArray(turns.map { JSONObject().put("task", it.task).put("reply", it.reply).put("summary", it.summary) }))
        .toString()

    fun resume(source: LocalDelegate, targets: List<LocalDelegate>): LocalDelegation? {
        val target = targets.singleOrNull { it.id == targetId } ?: return null
        if (source.id != sourceId || source.revision != sourceRevision || target.revision != targetRevision ||
            !target.accepts(sourceId) || turns.isEmpty()) return null
        return runCatching {
            var request = LocalDelegation(source, target, turns.first().task)
            turns.forEachIndexed { i, turn ->
                LocalDelegation.validateReply(turn.reply)
                turn.summary?.let(LocalDelegation::validateReply)
                if (i < turns.lastIndex) request = request.followUp(turns[i + 1].task, turn.reply, turn.summary)
            }
            request
        }.getOrNull()
    }
}

@Composable
internal fun SaveDelegation(library: PersonalBotLibrary, request: LocalDelegation, reply: String, summary: String?) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var saved by remember(request, reply, summary) { mutableStateOf(false) }
    if (failed) Text(stringResource(R.string.local_bot_library_error), color = MaterialTheme.colorScheme.error)
    TextButton(enabled = !busy && !saved, modifier = Modifier.testTag("bots.delegate.save"), onClick = {
        busy = true
        failed = false
        scope.launch {
            try {
                val archive = BotDelegationArchive.snapshot(request, reply, summary)
                library.save(UUID.randomUUID().toString(), null, archive.encode())
                saved = true
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { failed = true }
            finally { busy = false }
        }
    }) { Text(stringResource(if (saved) R.string.local_bot_archive_saved else R.string.local_bot_archive_save)) }
}

@Composable
internal fun DelegationArchiveList(
    library: PersonalBotLibrary, source: LocalDelegate, others: List<LocalDelegate>,
    resume: (LocalDelegation, LocalDelegation.Exchange) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("bots.delegate.archives")) {
        Text(stringResource(R.string.local_bot_archives))
    }
    if (!expanded) return
    var files by remember { mutableStateOf<List<com.lingxi.code.bindings.android.BotLibraryEntry>>(emptyList()) }
    var active by remember { mutableStateOf<String?>(null) }
    var raw by remember { mutableStateOf<String?>(null) }
    var deleting by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun operate(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        failed = false
        scope.launch {
            try { block() }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { failed = true }
            finally { busy = false }
        }
    }
    LaunchedEffect(library) { operate { files = library.entries() } }
    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (failed) Text(stringResource(R.string.local_bot_library_error), color = MaterialTheme.colorScheme.error)
    val archive = remember(raw) { raw?.let { runCatching { BotDelegationArchive.decode(it) }.getOrNull() } }
    if (active == null) {
        if (files.isEmpty() && !busy && !failed) Text(stringResource(R.string.local_bot_archive_empty))
        files.forEach { file ->
            TextButton(enabled = !busy, onClick = { operate { raw = library.read(file.name); active = file.name } }) {
                Text(DateFormat.getDateTimeInstance().format(Date(file.modifiedMs)) + " · " + file.size + " B")
            }
        }
    } else {
        if (archive != null) {
            Text(archive.targetName, style = MaterialTheme.typography.titleMedium)
            for (turn in archive.turns) {
                SelectionContainer { Text(turn.task) }
                DelegateAnswer(R.string.local_bot_delegate_reply, turn.reply)
                turn.summary?.let { DelegateAnswer(R.string.local_bot_delegate_result, it) }
            }
        }
        val allowed = remember(archive, source, others) { archive?.resume(source, others) }
        if (allowed != null && archive != null) Button(enabled = !busy, onClick = { resume(allowed, archive.turns.last()) }) {
            Text(stringResource(R.string.local_bot_archive_resume))
        } else Text(stringResource(R.string.local_bot_delegate_changed))
        TextButton(enabled = !busy, onClick = { active = null; raw = null }) { Text(stringResource(R.string.remote_back)) }
        TextButton(enabled = !busy, onClick = { deleting = true }) { Text(stringResource(R.string.common_delete)) }
        if (deleting) AlertDialog(onDismissRequest = { deleting = false }, title = { Text(stringResource(R.string.common_delete)) },
            text = { Text(stringResource(R.string.local_bot_archive_delete)) },
            confirmButton = { TextButton(onClick = {
                deleting = false
                operate {
                    library.save(checkNotNull(active), checkNotNull(raw), null)
                    files = files.filterNot { it.name == active }
                    active = null; raw = null
                }
            }) { Text(stringResource(R.string.common_delete)) } },
            dismissButton = { TextButton(onClick = { deleting = false }) { Text(stringResource(R.string.common_cancel)) } })
    }
}
