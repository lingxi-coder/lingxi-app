package com.lingxi.code.settings

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import androidx.compose.ui.unit.dp
import com.lingxi.code.navigation.DeepLink
import com.lingxi.code.bindings.client.ConfigurationOperationStatusDto
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import com.lingxi.code.theme.ConfirmDialog
import com.lingxi.code.theme.lingxiOutlinedColors

/**
 * The import preview of a `lingxi://import/...` link: a full-screen page the shell shows above whichever
 * tab is selected (SPEC-mobile-team-bot-ui decision D17). It is not a Settings page and needs nothing
 * from [SettingsHost]: the caller owns the [bridge] (bound to the engine for as long as the page is
 * shown) and [onClose]; the page pads the system bars and the keyboard itself.
 *
 * External data is an editable proposal. Only the final confirmation can write configuration.
 */
@Composable
internal fun DeepLinkImportPage(link: DeepLink, bridge: SettingsEngineBridge, onClose: () -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    fun copy(id: Int, vararg args: Any): String = context.getString(id, *args)
    val state by bridge.state.collectAsState()
    val coroutine = rememberCoroutineScope()
    val kind = link.route.substringAfter('/')
    val kindLabel = settingsLabel(when (kind) { "mcp" -> "MCP servers"; "plugin" -> "Plugins & marketplace"; "skill" -> "Skills"; else -> "Custom providers & routing" })
    val initialDraft = remember(link) { JSONObject(link.payload).toString(2) }
    val initialScope = link.params["scope"] ?: "user"
    var draft by remember(link) { mutableStateOf(initialDraft) }
    var scope by remember(link) { mutableStateOf(initialScope) }
    var reviewed by remember(link, state.generation) { mutableStateOf<String?>(null) }
    var baseline by remember(link, state.generation) { mutableStateOf<String?>(null) }
    var revision by remember(link, state.generation) { mutableStateOf<String?>(null) }
    var previewId by remember(link, state.generation) { mutableStateOf<ULong?>(null) }
    var confirm by remember(link) { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var applied by remember(link) { mutableStateOf(false) }
    var conflicts by remember { mutableStateOf<List<String>>(emptyList()) }
    LaunchedEffect(kind, state.connected) {
        if (state.connected) runCatching {
            when (kind) {
                "mcp" -> bridge.admin("mcp", "get_snapshot")
                "plugin" -> bridge.admin("plugins", "get_catalog")
                "skill" -> bridge.admin("skills", "get_catalog")
                else -> bridge.refresh()
            }
        }.onFailure {
            if (it is kotlinx.coroutines.CancellationException) throw it
            error = it.message
        }
    }
    fun currentBaseline(): String? = when (kind) {
        "mcp" -> state.catalogs["mcp"]
        "plugin" -> state.catalogs["plugins"]
        "skill" -> state.catalogs["skills"]
        else -> state.snapshot?.layersJson
    }
    var confirmDiscard by remember(link) { mutableStateOf(false) }
    fun requestClose() {
        if (!applied && (draft != initialDraft || scope != initialScope)) confirmDiscard = true else onClose()
    }
    BackHandler(onBack = ::requestClose)
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().safeDrawingPadding()) {
            SettingsModalHeader(
                title = stringResource(R.string.settings_link_import_title_fmt, kindLabel),
                action = stringResource(if (applied) R.string.common_done else R.string.settings_link_import_cancel),
                onAction = ::requestClose,
                done = applied,
            )
            Column(
                Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()).padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(stringResource(R.string.settings_link_import_intro))
                SingleChoiceRow(listOf("user", "project"), scope, { scope = it; reviewed = null })
                OutlinedTextField(draft, { draft = it; reviewed = null }, label = { Text(stringResource(R.string.settings_link_import_proposal)) }, modifier = Modifier.fillMaxWidth(), minLines = 6, readOnly = applied, colors = lingxiOutlinedColors())
                Button(enabled = !applied && state.connected && state.pending == null && !state.savingSettings, onClick = {
                    coroutine.launch {
                        runCatching {
                            val parsed = prepareDeepLinkImportProposal(kind, draft, scope)
                            baseline = currentBaseline() ?: error(copy(R.string.settings_link_import_wait_catalog))
                            revision = when (kind) {
                                "mcp" -> JSONObject(baseline!!).optJSONArray("scopes")?.records()?.firstOrNull { it.optString("scope") == scope }?.optString("revision_sha256")?.takeIf(String::isNotBlank)
                                "plugin" -> JSONObject(baseline!!).optJSONObject("revisions")?.optString(scope)?.takeIf(String::isNotBlank)
                                "skill" -> "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                                else -> null
                            }
                            if (kind in setOf("mcp", "plugin")) check(revision != null) { copy(R.string.settings_link_import_wait_scope) }
                            conflicts = when (kind) {
                                "provider" -> {
                                    val existing = JSONObject(state.snapshot?.layersJson ?: "{}").optJSONObject(scope)?.optJSONObject("providers") ?: JSONObject()
                                    parseProviderImport(parsed.toString(), existing).entries.filter { it.conflict }.map { it.id }
                                }
                                "mcp" -> {
                                    val raw = JSONObject(baseline!!).optJSONArray("scopes")?.records()?.firstOrNull { it.optString("scope") == scope }?.optString("raw_json")
                                    val name = parsed.getString("name")
                                    if (JSONObject(raw ?: "{}").optJSONObject("mcpServers")?.has(name) == true) listOf(name) else emptyList()
                                }
                                else -> emptyList()
                            }
                            if (kind == "plugin") {
                                previewId = bridge.admin("plugins", "preview_operation", scope = scope, revision = revision, payload = parsed.put("scope",scope).toString())
                            }
                            reviewed = parsed.toString()
                            error = null
                        }.onFailure { error = it.message ?: copy(R.string.settings_link_import_invalid); reviewed = null }
                    }
                }) { Text(stringResource(R.string.settings_parity_import_preview)) }
                if (reviewed != null && !applied) {
                    Text(stringResource(R.string.settings_link_import_destination_fmt, settingsLabel(scope), kindLabel))
                    if (conflicts.isNotEmpty()) Text(stringResource(R.string.settings_link_import_conflicts_fmt, conflicts.joinToString(", ")), color = MaterialTheme.colorScheme.error)
                    Text(JSONObject(reviewed!!).toString(2))
                    val pluginPreview = state.operation?.takeIf { it.operationId == previewId && it.status == ConfigurationOperationStatusDto.SUCCEEDED }
                    pluginPreview?.detailsJson?.let { Text(it) }
                    Button(enabled = state.pending == null && (kind != "plugin" || pluginPreview != null), onClick = { confirm = true }) { Text(stringResource(R.string.settings_link_import_review_confirm)) }
                }
                if (applied) Text(stringResource(R.string.settings_link_import_saved))
                error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
                state.notice?.let { Text(it) }
            }
        }
    }
    if (confirmDiscard) ConfirmDialog(
        title = stringResource(R.string.cron_discard_title),
        confirm = stringResource(R.string.cron_discard),
        cancel = stringResource(R.string.cron_keep_editing),
        destructive = true,
        onConfirm = onClose,
        onDismiss = { confirmDiscard = false },
    )
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text(stringResource(R.string.settings_link_import_confirm_title_fmt, settingsLabel(scope))) }, text = { Text(stringResource(R.string.settings_link_import_confirm_body_fmt, kindLabel)) },
        confirmButton = { TextButton(onClick = {
            confirm = false
            coroutine.launch {
                runCatching {
                    check(baseline == currentBaseline()) { copy(R.string.settings_link_import_config_changed) }
                    val parsed = JSONObject(reviewed ?: error(copy(R.string.settings_link_import_preview_first)))
                    when (kind) {
                        "provider" -> {
                            val existing = JSONObject(state.snapshot?.layersJson ?: "{}").optJSONObject(scope)?.optJSONObject("providers") ?: JSONObject()
                            val entries = parseProviderImport(parsed.toString(), existing).entries
                            // Provider definitions are imported without setting or requesting credentials.
                            val providers = mergeProviderImport(existing, entries)
                            val generation = state.generation
                            bridge.update(scope, JSONObject().put("providers", providers))
                            val result = withTimeout(15_000) { bridge.state.first { it.generation != generation || !it.savingSettings } }
                            check(result.generation == generation) { copy(R.string.settings_link_import_workspace_changed) }
                            val stored = JSONObject(result.snapshot?.layersJson ?: "{}").optJSONObject(scope)?.optJSONObject("providers")
                            check(jsonEquivalent(stored, providers)) { copy(R.string.settings_link_import_not_confirmed) }
                        }
                        else -> {
                            val domain = when (kind) { "skill" -> "skills"; "plugin" -> "plugins"; else -> "mcp" }
                            val action = when (kind) { "skill" -> "create_skill"; "plugin" -> "apply_operation"; else -> "save_server" }
                            if (kind == "plugin") parsed.put("confirmed", true)
                            if (kind == "mcp") parsed.put("scope", scope)
                            val operation = bridge.admin(domain, action, scope = scope, revision = revision, payload = parsed.toString()) ?: error(copy(R.string.settings_link_import_no_operation))
                            val result = bridge.awaitOperation(operation)
                            check(result.status == ConfigurationOperationStatusDto.SUCCEEDED) { result.message ?: copy(R.string.settings_link_import_failed) }
                        }
                    }
                    applied = true
                    error = null
                }.onFailure { error = it.message ?: copy(R.string.settings_link_import_failed) }
            }
        }) { Text(stringResource(R.string.settings_link_import_confirm)) } }, dismissButton = { TextButton(onClick = { confirm = false }) { Text(stringResource(R.string.settings_link_import_keep_reviewing)) } })
}

internal fun prepareDeepLinkImportProposal(kind: String, draft: String, scope: String): JSONObject {
    require(scope in setOf("user", "project", "local")) { "Choose a writable scope." }
    if (kind == "skill") require(scope != "local") { "Skills support user or project scope." }
    val parsed = JSONObject(draft)
    // Reapply the credential and depth checks after edits as well as on incoming URLs.
    DeepLink.build("import/$kind", payload = parsed.keys().asSequence().associateWith { parsed.get(it) })
    when (kind) {
        "mcp" -> {
            require(parsed.keys().asSequence().all { it in setOf("name", "config") }) { "Use name and config for an MCP server." }
            require(parsed.getString("name").isNotBlank())
            val config = parsed.getJSONObject("config")
            require(config.has("command") || config.has("url")) { "Provide command or url." }
        }
        "skill" -> {
            require(parsed.keys().asSequence().all { it in setOf("name", "markdown") }) { "Use name and markdown for a skill." }
            require(parsed.getString("name").isNotBlank() && parsed.getString("markdown").isNotBlank())
        }
        "plugin" -> {
            require(parsed.keys().asSequence().all { it in setOf("plugin", "source") } && parsed.length() == 1) { "Use plugin or source for a marketplace." }
            if (parsed.has("plugin")) { require(parsed.getString("plugin").isNotBlank()); parsed.put("action", "install") }
            else { require(parsed.getString("source").isNotBlank()); parsed.put("action", "marketplace_add") }
        }
        "provider" -> {
            val entries = parseProviderImport(parsed.toString(), JSONObject()).entries
            require(entries.isNotEmpty() && entries.all { it.error == null }) { "Review valid provider definitions without credentials." }
        }
    }
    return parsed
}
