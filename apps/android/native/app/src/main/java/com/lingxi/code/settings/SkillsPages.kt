package com.lingxi.code.settings

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.json.JSONObject
import com.lingxi.code.theme.lingxiOutlinedColors

@Composable
internal fun SkillManager(
    bridge: SettingsEngineBridge, initialId: String? = null, initialScope: String? = null,
    onBrowseSkills: (() -> Unit)? = null,
) {
    val state by bridge.state.collectAsState()
    val coroutine = rememberCoroutineScope()
    var selected by remember(state.generation, initialId, initialScope) { mutableStateOf<String?>(null) }
    var openedLink by remember(state.generation, initialId, initialScope) { mutableStateOf(false) }
    var name by remember(state.generation) { mutableStateOf("") }
    var markdown by remember(state.generation) { mutableStateOf("") }
    var scope by remember(state.generation) { mutableStateOf("user") }
    var error by remember(state.generation) { mutableStateOf<String?>(null) }
    val catalog = remember(state.catalogs["skills"]) { SkillAdminCatalog.parse(state.catalogs["skills"]) }
    val matches = if (initialId == null) emptyList() else catalog?.matching(initialId, initialScope).orEmpty()
    val document = runCatching { JSONObject(state.catalogs["document"] ?: "{}") }.getOrDefault(JSONObject())
    val loaded = selected != null && document.optString("id") == selected
    LaunchedEffect(state.connected, state.generation) {
        if (state.connected) runCatching { bridge.admin("skills", "get_catalog") }.onFailure { error = it.message }
    }
    LaunchedEffect(state.connected, state.generation, matches) {
        if (!state.connected || openedLink) return@LaunchedEffect
        val entry = matches.singleOrNull() ?: return@LaunchedEffect
        openedLink = true
        selected = entry.id
        runCatching { bridge.admin("skills", "get_document", target = entry.id) }.onFailure { error = it.message }
    }
    var loadedDocumentId by remember(state.generation) { mutableStateOf<String?>(null) }
    var documentRevision by remember(state.generation) { mutableStateOf<String?>(null) }
    var baselineMarkdown by remember(state.generation) { mutableStateOf("") }
    var confirmBrowse by remember(state.generation) { mutableStateOf(false) }
    LaunchedEffect(state.catalogs["document"], selected) {
        if (loaded && (loadedDocumentId != selected || markdown == baselineMarkdown || markdown == document.optString("markdown"))) {
            name = document.optString("name"); markdown = document.optString("markdown")
            baselineMarkdown = markdown; loadedDocumentId = selected; documentRevision = document.optString("revision")
        }
    }
    val hasSkillChanges = if (selected == null) name.isNotBlank() || markdown.isNotBlank() else loaded && (markdown != baselineMarkdown || name != document.optString("name"))
    ReportSettingsDraft("skill-document", hasSkillChanges)
    fun discardAndBrowse() {
        name = if (loaded) document.optString("name") else ""
        markdown = if (loaded) baselineMarkdown else ""
        confirmBrowse = false
        onBrowseSkills?.invoke()
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(settingsLabel("Skill documents"))
        if (onBrowseSkills != null) TextButton(onClick = { if (hasSkillChanges) confirmBrowse = true else onBrowseSkills() }) { Text(stringResource(R.string.skills_browse_store)) }
        TextButton(onClick = { coroutine.launch { runCatching { bridge.admin("skills", "get_catalog") } } }) { Text(settingsLabel("Refresh catalog")) }
        if (initialId != null && catalog != null && !openedLink && matches.size != 1) {
            Text(stringResource(if (matches.isEmpty()) R.string.skills_local_missing else R.string.skills_link_ambiguous),
                color = MaterialTheme.colorScheme.error)
        }
        catalog?.entries.orEmpty().forEach { entry ->
            TextButton(onClick = {
                selected = entry.id
                coroutine.launch { runCatching { bridge.admin("skills", "get_document", target = entry.id) }.onFailure { error = it.message } }
            }) {
                Text(entry.name + " · " + settingsLabel(entry.source))
            }
        }
        TextButton(onClick = { selected = null; name = ""; markdown = "" }) { Text(settingsLabel("Create skill")) }
        if (selected == null) SingleChoiceRow(listOf("user", "project"), scope, { scope = it })
        val writable = selected == null || (loaded && document.optBoolean("writable"))
        if (loaded && !writable) Text(document.optString("readonlyReason").ifBlank { stringResource(R.string.chat_agent_read_only) })
        OutlinedTextField(name, { name = it }, label = { Text(settingsLabel("Skill name")) }, readOnly = !writable, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        OutlinedTextField(markdown, { markdown = it }, label = { Text(settingsLabel("SKILL.md")) }, readOnly = !writable, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        Button(enabled = writable && name.isNotBlank() && state.pending == null, onClick = {
            coroutine.launch { runCatching {
                bridge.admin("skills", if (selected == null) "create_skill" else "save_document", target = selected,
                    scope = if (selected == null) scope else document.optString("source"),
                    revision = if (selected == null) "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" else documentRevision,
                    payload = JSONObject().put("name",name.trim()).put("markdown",markdown).toString())
            }.onFailure { error = it.message } }
        }) { Text(settingsLabel("Save skill")) }
        if (loaded && writable) {
            TextButton(enabled = state.pending == null, onClick = { coroutine.launch {
                runCatching { bridge.admin("skills", "trash_skill", target = selected, revision = documentRevision) }.onFailure { error = it.message }
            } }) { Text(settingsLabel("Move skill to trash")) }
            TextButton(enabled = state.pending == null, onClick = { coroutine.launch {
                runCatching { bridge.admin("skills", "move_skill", target = selected, scope = if (document.optString("source") == "user") "project" else "user",
                    revision = documentRevision, payload = JSONObject().put("name",name).toString()) }.onFailure { error = it.message }
            } }) { Text(stringResource(R.string.settings_skill_move_fmt, settingsLabel(if (document.optString("source") == "user") "project" else "user"))) }
        }
        catalog?.trash.orEmpty().forEach { entry ->
            TextButton(enabled = state.pending == null, onClick = { coroutine.launch {
                runCatching { bridge.admin("skills", "restore_skill", target = entry.optString("trashId"), scope = scope,
                    revision = entry.optString("revision"), payload = JSONObject().put("name",entry.optString("name")).toString()) }.onFailure { error = it.message }
            } }) { Text(stringResource(R.string.settings_skill_restore_fmt, entry.optString("name"), settingsLabel(scope))) }
        }
        error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
    }
    if (confirmBrowse) AlertDialog(
        onDismissRequest = { confirmBrowse = false },
        title = { Text(stringResource(R.string.cron_discard_title)) },
        confirmButton = { TextButton(onClick = ::discardAndBrowse) { Text(stringResource(R.string.cron_discard)) } },
        dismissButton = { TextButton(onClick = { confirmBrowse = false }) { Text(stringResource(R.string.common_cancel)) } },
    )
}
