package com.lingxi.code.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import com.lingxi.code.theme.lingxiOutlinedColors

internal fun mcpServersForScope(row: JSONObject): JSONObject {
    val root = JSONObject(row.optString("raw_json", "{}"))
    return root.optJSONObject("mcpServers")
        ?: if (row.optString("scope") == "project" && !root.has("mcpServers")) root else JSONObject()
}

@Composable
internal fun rememberSettingsExitGuard(dirty: Boolean): (() -> Unit) -> Unit {
    var pending by remember { mutableStateOf<(() -> Unit)?>(null) }
    pending?.let { exit ->
        AlertDialog(
            onDismissRequest = { pending = null },
            title = { Text(stringResource(R.string.cron_discard_title)) },
            confirmButton = { TextButton(onClick = { pending = null; exit() }) { Text(stringResource(R.string.cron_discard)) } },
            dismissButton = { TextButton(onClick = { pending = null }) { Text(settingsLabel("Cancel")) } },
        )
    }
    return { exit -> if (dirty) pending = exit else exit() }
}

internal fun JSONArray.records(): List<JSONObject> = (0 until length()).mapNotNull { optJSONObject(it) }

@Composable
internal fun McpConfigurationPage(
    bridge: SettingsEngineBridge,
    initialName: String? = null,
    initialScope: String? = null,
    initialConfigJson: String? = null,
    directoryConfigJson: String? = null,
    onDraftChanged: (Boolean) -> Unit = {},
) {
    val state by bridge.state.collectAsState()
    val coroutine = rememberCoroutineScope()
    var scope by remember(state.generation, initialScope) { mutableStateOf(initialScope ?: "user") }
    var name by remember(state.generation, initialName, initialScope, directoryConfigJson) { mutableStateOf(initialName.orEmpty()) }
    var config by remember(state.generation, initialName, initialScope, initialConfigJson, directoryConfigJson) { mutableStateOf(initialConfigJson ?: "{}") }
    var error by remember { mutableStateOf<String?>(null) }
    var deleteRequested by remember { mutableStateOf(false) }
    val document = state.catalogs["mcp"]
    val snapshot = remember(state.generation, document) {
        runCatching { JSONObject(document ?: "{}") }.getOrDefault(JSONObject())
    }
    val scopes = remember(snapshot) { snapshot.optJSONArray("scopes")?.records().orEmpty() }
    val current = remember(snapshot, scope) { scopes.firstOrNull { it.optString("scope") == scope } }
    val servers = remember(current) {
        runCatching { current?.let(::mcpServersForScope) }
            .getOrNull() ?: JSONObject()
    }
    val serverNames = remember(servers) { servers.keys().asSequence().toList().sorted() }
    val saveName = canonicalMcpName(name)
    val publicNameCollision = publicMcpNameConflicts(
        name = saveName,
        scope = scope,
        initialName = initialName,
        initialScope = initialScope,
        initialConfigJson = initialConfigJson,
        directoryConfigJson = directoryConfigJson,
        existingConfigJson = servers.optJSONObject(saveName)?.toString(),
    )
    var initialServerLoaded by remember(state.generation, initialName, initialScope, initialConfigJson, directoryConfigJson) {
        mutableStateOf(initialName == null || initialConfigJson != null)
    }
    var deepLinkMissing by remember(state.generation, initialName, initialScope, directoryConfigJson) { mutableStateOf(false) }
    LaunchedEffect(state.catalogs["mcp"], initialName, initialScope, directoryConfigJson, scope) {
        if (!initialServerLoaded && initialConfigJson == null && initialName != null && state.catalogs["mcp"] != null) {
            val destination = runCatching { resolveMcpDeepLinkScope(scopes, initialName, initialScope) }.getOrElse {
                error = it.message; deepLinkMissing = true; initialServerLoaded = true; return@LaunchedEffect
            }
            if (scope != destination.optString("scope")) { scope = destination.optString("scope"); return@LaunchedEffect }
            name = initialName
            config = prettyJsonValue(mcpServersForScope(destination).get(initialName))
            initialServerLoaded = true
        }
    }
    val matchesStored = runCatching { jsonEquivalent(JSONObject(config),servers.optJSONObject(saveName)) }.getOrDefault(false)
    val dirty = (name.isNotBlank() || config != "{}") && !matchesStored
    ReportSettingsDraft("mcp/$scope", dirty)
    SideEffect { onDraftChanged(dirty) }
    var selectedServer by remember(state.generation, scope, initialName) { mutableStateOf(initialName) }
    var pendingScope by remember(state.generation, scope, initialName, initialScope) { mutableStateOf<String?>(null) }
    fun switchScope(destination: String) {
        initialServerLoaded = true
        name = ""
        config = "{}"
        deleteRequested = false
        error = null
        pendingScope = null
        scope = destination
    }
    pendingScope?.let { destination ->
        AlertDialog(
            onDismissRequest = { pendingScope = null },
            title = { Text(stringResource(R.string.cron_discard_title)) },
            confirmButton = { TextButton(onClick = { switchScope(destination) }) { Text(stringResource(R.string.cron_discard)) } },
            dismissButton = { TextButton(onClick = { pendingScope = null }) { Text(settingsLabel("Cancel")) } },
        )
    }
    var revisionAtEdit by remember(state.generation, scope) { mutableStateOf<String?>(null) }
    val currentRevision = current?.optString("revision_sha256")?.takeIf(String::isNotBlank)
    var pendingServer by remember(state.generation, scope) { mutableStateOf<String?>(null) }
    fun selectServer(server: String) {
        selectedServer = server.takeIf { it.isNotEmpty() }
        name = server
        config = if (server.isEmpty()) "{}" else prettyJsonValue(servers.opt(server))
        revisionAtEdit = currentRevision
        deleteRequested = false
        pendingServer = null
        error = null
    }
    fun requestServer(server: String) {
        if (dirty) pendingServer = server else selectServer(server)
    }
    pendingServer?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingServer = null },
            title = { Text(stringResource(R.string.cron_discard_title)) },
            confirmButton = { TextButton(onClick = { selectServer(target) }) { Text(stringResource(R.string.cron_discard)) } },
            dismissButton = { TextButton(onClick = { pendingServer = null }) { Text(settingsLabel("Cancel")) } },
        )
    }
    LaunchedEffect(state.generation, scope, currentRevision) {
        val confirmedDraft = runCatching { jsonEquivalent(JSONObject(config), servers.optJSONObject(saveName)) }.getOrDefault(false)
        if (revisionAtEdit == null || confirmedDraft) revisionAtEdit = currentRevision
    }
    fun load() { coroutine.launch { runCatching { bridge.admin("mcp", "get_snapshot") }.onFailure { error = it.message } } }
    LaunchedEffect(state.connected) { if (state.connected) runCatching { bridge.admin("mcp", "get_snapshot") } }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(settingsLabel("MCP storage scopes are independent of settings layers. Writes use the loaded revision to prevent overwriting external edits."))
        if (!state.connected) { Text(settingsLabel("Connect an engine to manage MCP servers.")); return@Column }
        if (deepLinkMissing) {
            Text(error?.let { settingsLabel(it) } ?: stringResource(R.string.settings_mcp_unavailable), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = { deepLinkMissing = false; name = ""; config = "{}"; scope = "user"; error = null }) { Text(settingsLabel("Back to servers")) }
            return@Column
        }
        TextButton(onClick = ::load) { Text(settingsLabel("Refresh servers")) }
        SingleChoiceRow(listOf("user", "project"), scope, { destination ->
            if (destination != scope) {
                if (dirty) pendingScope = destination else switchScope(destination)
            }
        })
        Text(settingsLabel("mcp_scope_${scope}_desc"))
        current?.optString("path")?.let { Text(it) }
        if (current == null) Text(settingsLabel("Waiting for this scope's configuration…"))
        serverNames.forEach { server ->
            TextButton(onClick = { requestServer(server) }) { Text(server) }
        }
        TextButton(onClick = { requestServer("") }) { Text(settingsLabel("New server")) }
        if (revisionAtEdit != null && currentRevision != revisionAtEdit) Text(settingsLabel("This layer changed while you were editing. Review your draft before saving."))
        OutlinedTextField(name, { name = it }, label = { Text(settingsLabel("Server name")) }, singleLine = true, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        McpServerFields(config, { config = it }, current == null)
        if (publicNameCollision) Text(stringResource(R.string.extension_directory_mcp_name_conflict), color = MaterialTheme.colorScheme.error)
        Text(settingsLabel("Use command/args for stdio or url for a remote server. Runtime support and approval are checked by the engine."))
        Button(enabled = revisionAtEdit != null && name.isNotBlank() && !publicNameCollision && state.pending == null, onClick = {
            coroutine.launch {
                runCatching {
                    val parsed = JSONObject(config)
                    require(parsed.has("command") || parsed.has("url")) { "Provide command or url" }
                    bridge.admin("mcp", "save_server", scope = scope, revision = revisionAtEdit,
                        payload = JSONObject().put("scope",scope).put("name",saveName).put("config",parsed).toString())
                }.onFailure { error = it.message }
            }
        }) { Text(settingsLabel("Save server")) }
        TextButton(enabled = servers.has(name) && state.pending == null, onClick = { deleteRequested = true }) { Text(settingsLabel("Remove server")) }
        val approval = snapshot.optJSONObject("approval")
        if (scope == "project" && selectedServer == name && servers.has(name) && approval?.optString("revision_sha256")?.isNotBlank() == true) {
            listOf("approve", "reject", "clear").forEach { decision ->
                TextButton(onClick = { coroutine.launch {
                    runCatching { bridge.admin("mcp", "set_approval", scope = "local", revision = approval.optString("revision_sha256"),
                        payload = JSONObject().put("name",name).put("decision",decision).toString()) }.onFailure { error = it.message }
                } }) { Text(settingsLabel("$decision project approval")) }
            }
        }
        error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
        state.notice?.let { Text(it) }
    }
    if (deleteRequested) AlertDialog(onDismissRequest = { deleteRequested = false }, title = { Text(stringResource(R.string.settings_mcp_remove_title_fmt, name)) },
        text = { Text(stringResource(R.string.settings_mcp_remove_body_fmt, settingsLabel(scope))) },
        confirmButton = { TextButton(onClick = {
            deleteRequested = false
            coroutine.launch { runCatching { bridge.admin("mcp", "remove_server", scope = scope, revision = revisionAtEdit,
                payload = JSONObject().put("scope",scope).put("name",name).toString()) }.onFailure { error = it.message } }
        }) { Text(settingsLabel("Remove")) } }, dismissButton = { TextButton(onClick = { deleteRequested = false }) { Text(settingsLabel("Cancel")) } })
}

@Composable
internal fun SkillManager(bridge: SettingsEngineBridge, initialId: String? = null, onBrowseSkills: (() -> Unit)? = null) {
    val state by bridge.state.collectAsState()
    val coroutine = rememberCoroutineScope()
    var selected by remember(state.generation, initialId) { mutableStateOf(initialId) }
    var name by remember(state.generation) { mutableStateOf("") }
    var markdown by remember(state.generation) { mutableStateOf("") }
    var scope by remember(state.generation) { mutableStateOf("user") }
    var error by remember { mutableStateOf<String?>(null) }
    val catalog = runCatching { JSONObject(state.catalogs["skills"] ?: "{}") }.getOrDefault(JSONObject())
    val document = runCatching { JSONObject(state.catalogs["document"] ?: "{}") }.getOrDefault(JSONObject())
    val loaded = selected != null && document.optString("id") == selected
    LaunchedEffect(state.connected) { if (state.connected) runCatching { bridge.admin("skills", "get_catalog") } }
    LaunchedEffect(state.connected, initialId) {
        if (state.connected && initialId != null) runCatching { bridge.admin("skills", "get_document", target = initialId) }.onFailure { error = it.message }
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
        catalog.optJSONArray("entries")?.records().orEmpty().forEach { entry ->
            TextButton(onClick = { selected = entry.optString("id"); coroutine.launch { runCatching { bridge.admin("skills", "get_document", target = selected) }.onFailure { error = it.message } } }) {
                Text("${entry.optString("name")} · ${settingsLabel(entry.optString("source"))}")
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
        catalog.optJSONArray("trash")?.records().orEmpty().forEach { entry ->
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

@Composable
internal fun PluginManager(bridge: SettingsEngineBridge, layer: String, onReconnect: (() -> Unit)?) {
    val state by bridge.state.collectAsState()
    val coroutine = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    val secrets = remember(context.applicationContext) { PluginSecretRepository(com.lingxi.code.secure.AndroidSecureStorageAdapter(context.applicationContext)) }
    val catalog = runCatching { JSONObject(state.catalogs["plugins"] ?: "{}") }.getOrDefault(JSONObject())
    var proposal by remember(state.generation, layer) { mutableStateOf<String?>(null) }
    var previewId by remember(state.generation, layer) { mutableStateOf<ULong?>(null) }
    var marketplace by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    val revision = catalog.optJSONObject("revisions")?.optString(layer)?.takeIf(String::isNotBlank)
    val writable = layer != "managed" && state.pending == null && state.snapshot?.locked.orEmpty().none { it in setOf("enabledPlugins", "pluginConfigs", "extraKnownMarketplaces") }
    fun preview(payload: JSONObject) {
        proposal = payload.put("scope",layer).toString()
        coroutine.launch { runCatching {
            bridge.admin("plugins", "preview_operation", scope = layer, revision = revision, payload = proposal)
            previewId = bridge.state.value.pending ?: bridge.state.value.operation?.operationId
        }.onFailure { error = it.message; proposal = null } }
    }
    ReportSettingsDraft("plugin-operation/$layer",proposal != null || marketplace.isNotBlank())
    LaunchedEffect(state.connected) { if (state.connected) runCatching { bridge.admin("plugins", "get_catalog") } }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(settingsLabel("Installed plugins & marketplaces"))
        if (proposal != null || marketplace.isNotBlank()) TextButton(onClick={proposal=null;marketplace=""}) {Text(settingsLabel("Discard draft and reload"))}
        TextButton(onClick = { coroutine.launch { runCatching { bridge.admin("plugins", "get_catalog") } } }) { Text(settingsLabel("Refresh catalog")) }
        catalog.optJSONArray("installed")?.records().orEmpty().forEach { plugin ->
            if (!com.lingxi.code.distribution.allowsExtension(plugin.optString("id"))) return@forEach
            val id = plugin.optString("id")
            SettingsSection(label = id) {
                Text(plugin.optString("description"))
                val schema = runCatching { JSONObject(plugin.optString("config_schema_json", "{}")) }.getOrDefault(JSONObject())
                val fields = schema.optJSONObject("fields") ?: JSONObject()
                androidx.compose.runtime.key(state.generation, id) { PluginSecretFields(id,fields,secrets,onReconnect) }
                (if (plugin.optString("source") == "builtin") listOf("enable","disable") else listOf("enable", "disable", "update", "uninstall")).forEach { action ->
                    TextButton(enabled = writable, onClick = { preview(JSONObject().put("action",action).put("plugin",id)) }) { Text(stringResource(R.string.settings_plugins_preview_fmt, pluginActionLabel(action))) }
                }
            }
        }
        catalog.optJSONArray("available")?.records().orEmpty().forEach { plugin ->
            if (!com.lingxi.code.distribution.allowsExtension(plugin.optString("id"))) return@forEach
            TextButton(enabled = writable, onClick = { preview(JSONObject().put("action",if (plugin.optBoolean("installed")) "update" else "install").put("plugin",plugin.optString("id"))) }) {
                Text("${plugin.optString("name")} · ${plugin.optString("marketplace")} · ${stringResource(R.string.settings_plugins_preview_install_update)}")
            }
        }
        catalog.optJSONArray("marketplaces")?.records().orEmpty().forEach { market ->
            Text(market.optString("name"))
            listOf("marketplace_update", "marketplace_remove").forEach { action ->
                TextButton(enabled = writable, onClick = { preview(JSONObject().put("action",action).put("name",market.optString("name"))) }) { Text(stringResource(R.string.settings_plugins_preview_fmt, pluginActionLabel(action))) }
            }
        }
        OutlinedTextField(marketplace, { marketplace = it }, label = { Text(settingsLabel("Marketplace source")) }, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        TextButton(enabled = writable && marketplace.isNotBlank(), onClick = { preview(JSONObject().put("action","marketplace_add").put("source",marketplace.trim())) }) { Text(settingsLabel("Preview adding marketplace")) }
        val result = state.operation
        if (proposal != null && result != null && result.operationId == previewId && result.status == com.lingxi.code.bindings.client.ConfigurationOperationStatusDto.SUCCEEDED) {
            Text(result.message ?: stringResource(R.string.settings_plugins_review))
            result.detailsJson?.let { SelectionContainer { Text(prettyJson(it)) } }
            Button(enabled = writable && revision != null, onClick = {
                coroutine.launch { runCatching {
                    bridge.admin("plugins", "apply_operation", scope = layer, revision = revision,
                        payload = JSONObject(proposal!!).put("confirmed",true).toString())
                    proposal = null
                }.onFailure { error = it.message } }
            }) { Text(settingsLabel("Confirm and apply")) }
        }
        error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
    }
}

@Composable
internal fun HookManager(bridge: SettingsEngineBridge, layer: String) {
    val state by bridge.state.collectAsState()
    val coroutine = rememberCoroutineScope()
    val document = runCatching { JSONObject(state.catalogs["hooks"] ?: "{}") }.getOrDefault(JSONObject())
    val loaded = document.optString("scope") == layer
    val raw = if (loaded) document.optString("own_json", "{}") else "{}"
    val draft = remember(state.generation, layer) { SettingsValueDraft(raw) }
    var draftRevision by remember(state.generation, layer) { mutableStateOf<String?>(null) }
    LaunchedEffect(raw, document.optString("revision_sha256")) {
        if (loaded) {
            draft.observe(raw)
            if (!draft.dirty) draftRevision = document.optString("revision_sha256")
        }
    }
    var error by remember(state.generation, layer) { mutableStateOf<String?>(null) }
    LaunchedEffect(state.generation, layer) { if (state.connected) runCatching { bridge.admin("hooks", "get_document", scope = layer) } }
    ReportSettingsDraft("hooks/$layer",draft.dirty)
    val locked = layer == "managed" || "hooks" in state.snapshot?.locked.orEmpty()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.settings_hooks_document_fmt, settingsLabel(layer)))
        if (!loaded) Text(settingsLabel("Waiting for this layer's hook document…"))
        if (locked) Text(settingsLabel("Managed policy: read-only"))
        OutlinedTextField(draft.value, { draft.edit(it) }, label = { Text(settingsLabel("Hook event matchers and handlers JSON")) }, readOnly = locked || !loaded, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        listOf("validate_document" to "Validate hooks", "save_document" to "Save hooks").forEach { (action,label) ->
            Button(enabled = loaded && !locked && state.pending == null, onClick = { coroutine.launch {
                runCatching { bridge.admin("hooks", action, scope = layer, revision = draftRevision,
                    payload = JSONObject().put("scope",layer).put("hooks",JSONObject(draft.value)).toString()) }.onFailure { error = it.message }
            } }) { Text(settingsLabel(label)) }
        }
        if (loaded) { Text(settingsLabel("Effective hooks")); SelectionContainer { Text(prettyJson(document.optString("effective_json","{}"))) } }
        error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
    }
}

/** Never substitute a same-named definition from a different scope. */
internal fun resolveMcpDeepLinkScope(scopes: List<JSONObject>, name: String, requestedScope: String?): JSONObject {
    require(requestedScope == null || requestedScope in setOf("user", "project", "local")) { "Unsupported MCP scope." }
    val candidates = scopes.filter { entry ->
        (requestedScope == null || entry.optString("scope") == requestedScope) &&
            runCatching { mcpServersForScope(entry).has(name) }.getOrDefault(false)
    }
    require(candidates.isNotEmpty()) { "This MCP server does not exist in the requested workspace and scope." }
    require(candidates.size == 1) { "This MCP server exists in multiple scopes. Open a link with an explicit scope." }
    return candidates.single()
}

@Composable
private fun pluginActionLabel(action: String): String = stringResource(when (action) {
    "enable" -> R.string.settings_provider_enable
    "disable" -> R.string.settings_plugins_disable
    "install" -> R.string.plugins_action_install
    "update", "marketplace_update" -> R.string.plugins_action_update
    "uninstall" -> R.string.plugins_action_uninstall
    else -> R.string.settings_parity_remove
})
