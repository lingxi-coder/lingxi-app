package com.lingxi.code.conversation

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.project.MobileUserStorage
import com.lingxi.code.project.workspaceDirectoryRepository
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ListingKindDto
import com.lingxi.code.bindings.client.PluginAdminCommandDto
import com.lingxi.code.bindings.client.SkillAdminCommandDto
import com.lingxi.code.plugins.PluginCatalog
import com.lingxi.code.project.SessionWorkspaceState
import com.lingxi.code.project.WorkspaceDirectoryRepository
import java.net.URLEncoder
import java.nio.file.Files
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import com.lingxi.code.settings.SkillAdminCatalog

internal data class ActiveMention(val start: Int, val end: Int, val query: String)
internal enum class MentionKind { Files, Attach, Goal, Plan, Plugin, Skill, File }
internal data class MentionEntry(
    val kind: MentionKind, val name: String, val target: String = "", val detail: String = "",
    val enabled: Boolean = true,
) {
    fun matches(query: String) = query.isEmpty() || name.contains(query, true) || detail.contains(query, true)
}

private fun Char.mentionSpace() = isWhitespace() || this == '\u200b' || this == '\uFEFF'

/** Selection offsets on both mobile platforms and Desktop are UTF-16 offsets. */
internal fun activeMention(text: String, caret: Int): ActiveMention? {
    if (caret !in 1..text.length) return null
    for (start in caret - 1 downTo 0) {
        if (text[start] != '@' || (start > 0 && !text[start - 1].mentionSpace() && text[start - 1] !in "([{")) continue
        if (text.getOrNull(start + 1) == '"') {
            val query = StringBuilder()
            var pos = start + 2
            while (pos < caret) {
                val ch = text[pos++]
                if (ch in "\"\r\n") return null
                query.append(if (ch == '\\' && pos < caret) text[pos++] else ch)
            }
            pos = caret
            while (pos < text.length && text[pos] !in "\r\n") {
                if (text[pos] == '\\') pos += 2
                else if (text[pos++] == '"') return ActiveMention(start, pos, query.toString())
            }
            return ActiveMention(start, caret, query.toString())
        }
        val query = text.substring(start + 1, caret)
        if (query.any { it.mentionSpace() || it in "\"@" }) return null
        var end = caret
        while (end < text.length && !text[end].mentionSpace() && text[end] !in ")]}") end++
        return ActiveMention(start, end, query)
    }
    return null
}

private fun String.mentionSafe(max: Int = 4096) =
    isNotBlank() && length <= max && none { it < ' ' || it == '\u007f' }

private fun String.fileTokens(): List<String> {
    val prefix = substringBefore("\n\n").trim()
    if (!prefix.startsWith('@')) return emptyList()
    val result = mutableListOf<String>()
    var index = 0
    while (index < prefix.length) {
        val token = index
        if (prefix[index++] != '@' || index == prefix.length) return emptyList()
        if (prefix[index] == '"') {
            index++
            while (index < prefix.length && prefix[index] != '"') {
                index += if (prefix[index] == '\\') 2 else 1
            }
            if (index >= prefix.length || index == token + 2) return emptyList()
            index++
        } else {
            while (index < prefix.length && !prefix[index].mentionSpace()) index++
            if (index == token + 1) return emptyList()
        }
        if (index < prefix.length && !prefix[index].mentionSpace()) return emptyList()
        result += prefix.substring(token, index)
        while (index < prefix.length && prefix[index].mentionSpace()) index++
    }
    return result
}

/** Persist the engine's native wire text so history, draft restoration and queued sends retain references. */
internal fun ActiveMention.insert(text: String, item: MentionEntry): Pair<String, Int> {
    val before = text.take(start)
    val after = text.drop(end)
    val body = before + after
    fun escaped(value: String) = value.replace("\\", "\\\\").replace("\"", "\\\"")
    fun encoded(value: String) = URLEncoder.encode(value, "UTF-8")
    return when (item.kind) {
        MentionKind.File -> {
            val token = if (item.target.any { it.isWhitespace() } || item.target.startsWith('"'))
                "@\"" + escaped(item.target) + "\"" else "@" + item.target
            val paths = body.fileTokens()
            val prefix = (paths + token).distinct().joinToString(" ") + "\n\n"
            val bodyOffset = if (paths.isEmpty()) 0 else body.indexOf("\n\n").let { if (it < 0) body.length else it + 2 }
            val content = body.drop(bodyOffset)
            val trim = content.length - content.trimStart().length
            (prefix + content.drop(trim)) to (prefix.length + (start - bodyOffset - trim).coerceAtLeast(0))
        }
        MentionKind.Skill, MentionKind.Plugin -> {
            val label = item.name.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
            val href = "lingxi-mention://" + item.kind.name.lowercase() + "?name=" + encoded(item.name) + "&target=" + encoded(item.target)
            if (body.contains("](" + href + " \"")) return body to start
            val link = "[@" + label + "](" + href + " \"" + escaped(item.target) + "\")" + if (after.isEmpty()) " " else ""
            (before + link + after) to (start + link.length)
        }
        MentionKind.Goal -> ("/goal " + body.trimStart()).let { it to it.length }
        else -> body to start
    }
}

internal fun mentionCatalog(
    plugins: String?, skills: List<Pair<String, String>>, metadata: String?,
): List<MentionEntry> {
    // enabled_json is the effective enabledPlugins map supplied by configuration-admin.
    val catalog = PluginCatalog.parse(plugins)
    val details = mutableMapOf<String, String>()
    for (row in SkillAdminCatalog.parse(metadata)?.entries.orEmpty()) {
        val directory = row.modelDirectory ?: continue
        val description = listOfNotNull(row.description, row.whenToUse).firstOrNull { it.mentionSafe() } ?: directory
        details.putIfAbsent(directory, description)
    }
    return buildList {
        for (plugin in catalog.installed) {
            if (!catalog.isEnabled(plugin) || !plugin.id.mentionSafe()) continue
            val label = plugin.displayName.takeIf { it.mentionSafe(512) } ?: plugin.name.takeIf { it.mentionSafe(512) }
                ?: plugin.id.takeIf { it.mentionSafe(512) } ?: continue
            add(MentionEntry(MentionKind.Plugin, label, plugin.id, plugin.description.takeIf { it.mentionSafe() } ?: plugin.id))
        }
        // Administration metadata can contain disabled skills. Never use it as a discovery list.
        for ((name, directory) in skills) {
            val target = directory.trimEnd('/', '\\') + "/SKILL.md"
            if (!name.mentionSafe(512) || !directory.mentionSafe() || !target.mentionSafe() ||
                !com.lingxi.code.distribution.allowsExtension(name)) continue
            add(MentionEntry(MentionKind.Skill, name, target, details[directory] ?: directory))
        }
    }.distinctBy { it.kind to it.target }
}

internal suspend fun WorkspaceDirectoryRepository.mentionFiles(cwd: String, query: String): List<MentionEntry> {
    val root = canonical(cwd)
    val queue = ArrayDeque<String>()
    queue.add(root)
    val results = mutableListOf<MentionEntry>()
    var remaining = 4096
    while (queue.isNotEmpty() && remaining > 0) {
        currentCoroutineContext().ensureActive()
        val path = queue.removeFirst()
        val children = runCatching {
            val directory = resolve(path)
            if (guest(directory) != path || directory.toPath().startsWith(config.canonicalFile.toPath())) emptyList()
            else entries(path, hidden = false)
        }.getOrNull() ?: continue
        for (file in children) {
            if (--remaining < 0 || results.size == 64) return results
            if (Files.isSymbolicLink(file.toPath()) || !file.name.mentionSafe(512)) continue
            val folder = file.isDirectory
            if (!folder && !file.isFile) continue
            val absolute = path.trimEnd('/') + "/" + file.name
            val relative = absolute.removePrefix(root.trimEnd('/') + "/") + if (folder) "/" else ""
            if (!relative.mentionSafe()) continue
            if (relative.contains(query, ignoreCase = true)) results += MentionEntry(MentionKind.File, file.name, relative, relative)
            if (folder && file.name !in setOf("node_modules", "target", "build")) queue.add(absolute)
        }
    }
    return results
}

@Composable
internal fun rememberComposerMentionContext(
    owner: ChatViewModel, source: ConversationSource, workspace: SessionWorkspaceState?, state: ChatState,
    canChangePlan: Boolean,
): ComposerMentionContext? {
    if ((source as? BackgroundRetainableConversationSource)?.engineSourceForBackgroundRetention() == null ||
        workspace == null || workspace.cwd.isBlank() ||
        !state.sessionReady || state.sessionTransitioning || workspace.sessionId.isBlank() ||
        canonicalSessionId(workspace.sessionId) != canonicalSessionId(state.session.id)) return null
    val model by source.modelState.collectAsStateWithLifecycle()
    val context = LocalContext.current.applicationContext
    val canEnablePlan = canChangePlan && model.planActive == false
    return remember(owner, source, workspace, canEnablePlan, context) {
        ComposerMentionContext(owner, source, workspace, canEnablePlan) {
            MobileUserStorage.directories(context).workspaceDirectoryRepository(workspace.cwd)
        }
    }
}

class ComposerMentionContext internal constructor(
    private val owner: ChatViewModel,
    private val source: ConversationSource,
    private val workspace: SessionWorkspaceState,
    internal val canEnablePlan: Boolean,
    private val repository: () -> WorkspaceDirectoryRepository,
) {
    internal fun isCurrent(): Boolean {
        val chat = owner.state.value
        return owner.engineSource.value === source && source.workspaceState.value == workspace &&
            chat.sessionReady && !chat.sessionTransitioning &&
            canonicalSessionId(chat.session.id) == canonicalSessionId(workspace.sessionId)
    }

    internal fun enablePlan() {
        owner.viewModelScope.launch {
            if (isCurrent() && source.modelState.value.planActive == false &&
                owner.state.value.canChangePlan(owner.pendingPermission.value != null)) {
                runCatching { source.submitClientCommand(ClientCommand.SetPlanMode(enabled = true)) }
                    .onFailure { if (isCurrent() && it !is kotlinx.coroutines.CancellationException)
                        owner.reportHostError(it.message ?: it.javaClass.simpleName) }
            }
        }
    }

    internal suspend fun files(query: String): List<MentionEntry> = withContext(Dispatchers.IO) {
        if (!isCurrent()) return@withContext emptyList()
        runCatching { repository().mentionFiles(workspace.cwd, query) }.getOrDefault(emptyList())
            .takeIf { isCurrent() }.orEmpty()
    }

    internal suspend fun catalog(): List<MentionEntry> = coroutineScope {
        val responses = Channel<ClientEvent>(Channel.UNLIMITED)
        val listener = launch(start = CoroutineStart.UNDISPATCHED) {
            source.clientEvents.collect {
                if (it is ClientEvent.Skills || it is ClientEvent.SkillCatalog || it is ClientEvent.PluginCatalog) responses.send(it)
            }
        }
        var plugins: String? = null
        var skills: List<Pair<String, String>>? = null
        var metadata: String? = null
        try {
            withTimeoutOrNull(5000) {
                val commands = listOf(
                    ClientCommand.RefreshListings(listOf(ListingKindDto.SKILLS)),
                    ClientCommand.PluginAdmin(PluginAdminCommandDto("get_catalog", null, null, null, null, null)),
                    ClientCommand.SkillAdmin(SkillAdminCommandDto("get_catalog", null, null, null, null, null)),
                )
                for (command in commands) {
                    ensureActive()
                    if (!isCurrent()) return@withTimeoutOrNull
                    runCatching { source.submitClientCommand(command) }
                }
                while (isCurrent() && (plugins == null || skills == null || metadata == null)) {
                    when (val event = responses.receive()) {
                        is ClientEvent.Skills -> skills = event.skills.map { it.name to it.sourceDir }
                        is ClientEvent.PluginCatalog -> plugins = event.catalogJson
                        is ClientEvent.SkillCatalog -> metadata = event.catalogJson
                        else -> Unit
                    }
                }
            }
        } finally {
            listener.cancel()
        }
        if (isCurrent()) withContext(Dispatchers.Default) { mentionCatalog(plugins, skills.orEmpty(), metadata) }
        else emptyList()
    }
}
