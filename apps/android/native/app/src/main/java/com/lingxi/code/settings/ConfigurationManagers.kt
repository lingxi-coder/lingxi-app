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
    return root.optJSONObject("mcpServers") ?: JSONObject()
}

internal fun mcpSavePayload(scope: String, name: String, selectedServer: String?, config: JSONObject): JSONObject {
    val canonical = canonicalMcpName(name)
    return JSONObject().put("scope", scope).put("name", canonical).put("config", config)
        .put("create_only", selectedServer != canonical)
}

// Mirror mcp::server_gate::mcp_names_match, including exact plugin names.
internal fun mcpApprovalName(name: String): String {
    if (name.startsWith("plugin:")) return name
    val normalized = name.replace(Regex("[^a-zA-Z0-9_-]"), "_")
    return if (name.startsWith("claude.ai ")) normalized.replace(Regex("_+"), "_").trim('_') else normalized
}

internal data class McpProjectAccess(val allowed: Boolean, val automatic: Boolean, val collision: Boolean) {
    // Clearing a denial under blanket approval would silently re-enable the server.
    fun permits(decision: String): Boolean = !collision && when (decision) {
        "approve", "reject" -> true
        "clear", "approve_all" -> !automatic
        else -> false
    }
}

internal fun mcpProjectAccess(approval: JSONObject, name: String, names: List<String> = emptyList()): McpProjectAccess {
    fun contains(key: String): Boolean {
        val servers = approval.optJSONArray(key) ?: return false
        return (0 until servers.length()).any { servers.optString(it) == name }
    }
    val automatic = approval.optBoolean("enable_all_project_servers")
    val normalized = mcpApprovalName(name)
    val collision = names.any { it != name && mcpApprovalName(it) == normalized }
    return McpProjectAccess(!contains("disabled_servers") && (automatic || contains("enabled_servers")), automatic, collision)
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
    var selectedServer by remember(state.generation, scope, initialName, initialScope, initialConfigJson, directoryConfigJson) {
        mutableStateOf<String?>(null)
    }
    LaunchedEffect(state.generation, document, initialName, initialScope, initialConfigJson, directoryConfigJson, scope) {
        if (!initialServerLoaded && initialConfigJson == null && initialName != null && state.catalogs["mcp"] != null) {
            val destination = runCatching { resolveMcpDeepLinkSelection(scopes, initialName, initialScope) }.getOrElse {
                selectedServer = null
                error = it.message; deepLinkMissing = true; initialServerLoaded = true; return@LaunchedEffect
            }
            if (scope != destination.scope) { scope = destination.scope; return@LaunchedEffect }
            selectedServer = destination.name
            name = destination.name
            config = destination.config
            initialServerLoaded = true
        }
    }
    val matchesStored = runCatching { jsonEquivalent(JSONObject(config),servers.optJSONObject(saveName)) }.getOrDefault(false)
    val dirty = (name.isNotBlank() || config != "{}") && !matchesStored
    ReportSettingsDraft("mcp/$scope", dirty)
    SideEffect { onDraftChanged(dirty) }
    var pendingCreation by remember(state.generation, scope) { mutableStateOf<String?>(null) }
    val currentRevision = current?.optString("revision_sha256")?.takeIf(String::isNotBlank)
    var deleteRequested by remember(state.generation, scope, name, selectedServer, currentRevision) {
        mutableStateOf<McpRemoval?>(null)
    }
    var pendingScope by remember(state.generation, scope, initialName, initialScope) { mutableStateOf<String?>(null) }
    fun switchScope(destination: String) {
        selectedServer = null
        pendingCreation = null
        initialServerLoaded = true
        name = ""
        config = "{}"
        deleteRequested = null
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
    var revisionAtEdit by remember(state.generation, scope, initialName, initialScope, initialConfigJson) { mutableStateOf<String?>(null) }
    var pendingServer by remember(state.generation, scope) { mutableStateOf<String?>(null) }
    fun selectServer(server: String) {
        pendingCreation = null
        selectedServer = server.takeIf { it.isNotEmpty() }
        name = server
        config = if (server.isEmpty()) "{}" else prettyJsonValue(servers.opt(server))
        revisionAtEdit = currentRevision
        deleteRequested = null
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
        if (confirmedDraft && pendingCreation == saveName) {
            selectedServer = saveName
            pendingCreation = null
        }
    }
    fun load() { coroutine.launch { runCatching { bridge.admin("mcp", "get_snapshot") }.onFailure { error = it.message } } }
    LaunchedEffect(state.generation, state.connected) { if (state.connected) runCatching { bridge.admin("mcp", "get_snapshot") } }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(settingsLabel("MCP storage scopes are independent of settings layers. Writes use the loaded revision to prevent overwriting external edits."))
        if (!state.connected) { Text(settingsLabel("Connect an engine to manage MCP servers.")); return@Column }
        if (deepLinkMissing) {
            Text(error?.let { settingsLabel(it) } ?: stringResource(R.string.settings_mcp_unavailable), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = { deepLinkMissing = false; switchScope("user") }) { Text(settingsLabel("Back to servers")) }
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
            val generation = state.generation
            val destination = scope
            val revision = revisionAtEdit
            val selection = selectedServer
            val submitted = config
            coroutine.launch {
                if (generation != bridge.state.value.generation) return@launch
                runCatching {
                    val parsed = JSONObject(submitted)
                    require(parsed.has("command") || parsed.has("url")) { "Provide command or url" }
                    val payload = mcpSavePayload(destination, saveName, selection, parsed)
                    pendingCreation = saveName.takeIf { payload.getBoolean("create_only") }
                    bridge.admin("mcp", "save_server", scope = destination, revision = revision, payload = payload.toString())
                }.onFailure { pendingCreation = null; error = it.message }
            }
        }) { Text(settingsLabel("Save server")) }
        TextButton(enabled = selectedServer == name && servers.has(name) && state.pending == null &&
            currentRevision != null && revisionAtEdit == currentRevision, onClick = {
            currentRevision?.let { deleteRequested = McpRemoval(state.generation, scope, name, it) }
        }) { Text(settingsLabel("Remove server")) }
        val approval = snapshot.optJSONObject("approval")
        if (scope == "project" && selectedServer == name && servers.has(name) && approval?.optString("revision_sha256")?.isNotBlank() == true) {
            val serverName = name
            val generation = state.generation
            val revision = approval.optString("revision_sha256")
            val access = mcpProjectAccess(approval, serverName, serverNames)
            val allowed = access.allowed
            val canChange = !dirty && state.canEditMcpApproval() && currentRevision != null && revisionAtEdit == currentRevision
            val canDecide = canChange && !access.collision
            fun stillWritable(): Boolean {
                val latest = bridge.state.value
                return latest.generation == generation && latest.catalogs["mcp"] == document && latest.canEditMcpApproval()
            }
            if (access.collision) Text(stringResource(R.string.settings_mcp_approval_collision), color = MaterialTheme.colorScheme.error)
            fun decide(decision: String) {
                if (!canChange || !access.permits(decision)) return
                coroutine.launch {
                    if (!stillWritable()) return@launch
                    runCatching { bridge.admin("mcp", "set_approval", scope = "local", revision = revision,
                        payload = JSONObject().put("name",serverName).put("decision",decision).toString()) }.onFailure { error = it.message }
                }
            }
            TextButton(enabled = canDecide, onClick = { decide(if (allowed) "reject" else "approve") }) {
                Text(stringResource(if (allowed) R.string.settings_mcp_approval_reject else R.string.settings_mcp_approval_allow))
            }
            if (access.automatic) {
                TextButton(enabled = canChange, onClick = {
                    coroutine.launch {
                        if (!stillWritable()) return@launch
                        runCatching { bridge.disableAutomaticMcpApproval() }.onFailure { error = it.message }
                    }
                }) { Text(stringResource(R.string.settings_mcp_approval_disable_all)) }
            } else {
                TextButton(enabled = canDecide, onClick = { decide("clear") }) { Text(stringResource(R.string.settings_mcp_approval_clear)) }
                var confirmAll by remember(generation, serverName, document) { mutableStateOf(false) }
                TextButton(enabled = canDecide, onClick = { confirmAll = true }) { Text(stringResource(R.string.settings_mcp_approval_all)) }
                if (confirmAll) AlertDialog(
                    onDismissRequest = { confirmAll = false },
                    title = { Text(stringResource(R.string.settings_mcp_approval_all)) },
                    text = { Text(stringResource(R.string.settings_mcp_approval_all_detail) + "\n" + current?.optString("path").orEmpty() + "\n" + serverNames.joinToString(", ")) },
                    confirmButton = { TextButton(enabled = canDecide, onClick = { confirmAll = false; decide("approve_all") }) { Text(stringResource(R.string.settings_mcp_approval_all)) } },
                    dismissButton = { TextButton(onClick = { confirmAll = false }) { Text(stringResource(R.string.common_cancel)) } },
                )
            }
        }
        error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
        state.notice?.let { Text(it) }
    }
    deleteRequested?.let { removal ->
        AlertDialog(onDismissRequest = { deleteRequested = null },
            title = { Text(stringResource(R.string.settings_mcp_remove_title_fmt, removal.name)) },
            text = { Text(stringResource(R.string.settings_mcp_remove_body_fmt, settingsLabel(removal.scope))) },
            confirmButton = { TextButton(onClick = {
                deleteRequested = null
                coroutine.launch {
                    if (!removal.matches(bridge.state.value, scope, selectedServer) || name != removal.name) return@launch
                    runCatching { bridge.admin("mcp", "remove_server", scope = removal.scope, revision = removal.revision,
                        payload = JSONObject().put("scope", removal.scope).put("name", removal.name).toString()) }
                        .onFailure { error = it.message }
                }
            }) { Text(settingsLabel("Remove")) } },
            dismissButton = { TextButton(onClick = { deleteRequested = null }) { Text(settingsLabel("Cancel")) } })
    }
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
internal data class McpRemoval(val generation: Long, val scope: String, val name: String, val revision: String) {
    fun matches(state: SettingsEngineBridge.State, currentScope: String, selection: String?): Boolean {
        if (!state.connected || state.pending != null || state.generation != generation || currentScope != scope || selection != name) return false
        return runCatching {
            val rows = JSONObject(state.catalogs.getValue("mcp")).getJSONArray("scopes").records()
            val row = rows.single { it.optString("scope") == scope }
            row.optString("revision_sha256") == revision && mcpServersForScope(row).has(name)
        }.getOrDefault(false)
    }
}

internal data class McpDeepLinkSelection(val scope: String, val name: String, val config: String)

internal fun resolveMcpDeepLinkSelection(scopes: List<JSONObject>, name: String, requestedScope: String?): McpDeepLinkSelection {
    val row = resolveMcpDeepLinkScope(scopes, name, requestedScope)
    return McpDeepLinkSelection(row.getString("scope"), name, prettyJsonValue(mcpServersForScope(row).getJSONObject(name)))
}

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
