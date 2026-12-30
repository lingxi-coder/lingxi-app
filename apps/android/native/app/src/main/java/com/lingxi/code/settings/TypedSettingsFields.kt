package com.lingxi.code.settings

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import androidx.compose.ui.unit.dp
import com.lingxi.code.bindings.client.ModelDetailsDto
import org.json.JSONArray
import org.json.JSONObject
import com.lingxi.code.theme.lingxiOutlinedColors

internal val booleanSettings = setOf("promptSuggestionEnabled", "disableArtifact", "disableAgentView", "disableAllHooks", "skipWebFetchPreflight", "alwaysThinkingEnabled", "showThinkingSummaries", "visionDelegationEnabled")

@Composable
internal fun TypedSettingField(key: String, value: String, onChange: (String) -> Unit, readOnly: Boolean, models: List<ModelDetailsDto>) {
    when {
        key in booleanSettings -> Row {
            Switch(checked = value == "true" || (key == "promptSuggestionEnabled" && value == "null"), onCheckedChange = { onChange(it.toString()) }, enabled = !readOnly)
            Text(settingsLabel(if (value == "null") "Inherited" else if (value == "true") "Enabled" else "Disabled"))
            TextButton(enabled = !readOnly, onClick = { onChange("null") }) { Text(settingsLabel("Inherit")) }
        }
        key == "enabledTools" || key == "trustedDirectories" -> StringListField(key, value, onChange, readOnly)
        key == "modelOverrides" -> ModelOverridesField(value, onChange, readOnly)
        key == "outputStyle" -> {
            val text = runCatching { JSONObject("{\"v\":$value}").optString("v", "") }.getOrDefault("")
            OutlinedTextField(if (value == "null") "" else text, { onChange(JSONObject.quote(it)) }, label = { Text(settingsLabel("Output style")) }, enabled = !readOnly, colors = lingxiOutlinedColors())
        }
        key == "providerRegion" -> Column {
            Text(settingsLabel("Model region"))
            listOf("international" to "International", "china_mainland" to "China mainland").forEach { (region, label) ->
                Row {
                    RadioButton(selected = value == JSONObject.quote(region), onClick = { onChange(JSONObject.quote(region)) }, enabled = !readOnly)
                    Text(settingsLabel(label))
                }
            }
            TextButton(enabled = !readOnly, onClick = { onChange("null") }) { Text(settingsLabel("Inherit")) }
            Text(settingsLabel("Defaults to international. Apply saved settings when idle to change the running region."))
        }
        key == "routing" -> RoutingFields(value, onChange, readOnly)
        key == "permissions" -> PermissionFields(value, onChange, readOnly)
        else -> OutlinedTextField(value, onChange, label = { Text(settingsLabel("$key JSON")) }, readOnly = readOnly, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
    }
}

internal fun settingListEntries(key: String, text: String): List<String> {
    val entries = if (key == "enabledTools") text.split(',', '\n', '\r') else text.lines()
    return entries.map(String::trim).filter(String::isNotEmpty).distinct()
}

@Composable
private fun StringListField(label: String, value: String, onChange: (String) -> Unit, readOnly: Boolean) {
    val array = runCatching { JSONArray(value) }.getOrDefault(JSONArray())
    val entries = (0 until array.length()).map { array.optString(it) }
    // Keep trailing newlines and spaces while typing. Only the JSON draft is normalized.
    var text by remember(label) { mutableStateOf(entries.joinToString("\n")) }
    LaunchedEffect(value) {
        if (settingListEntries(label, text) != entries) text = entries.joinToString("\n")
    }
    OutlinedTextField(text, { next ->
        text = next
        onChange(JSONArray(settingListEntries(label, next)).toString())
    }, label = { Text(stringResource(R.string.settings_list_one_per_line_fmt,
        if (label == "enabledTools") stringResource(R.string.settings_tools_enabled) else settingsLabel(label))) },
        readOnly = readOnly, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
    if (label == "enabledTools") Text(stringResource(R.string.settings_tools_merge_hint))
}

@Composable
private fun ModelOverridesField(value: String, onChange: (String) -> Unit, readOnly: Boolean) {
    val mappings = runCatching { JSONObject(value) }.getOrDefault(JSONObject())
    var from by remember { mutableStateOf("") }
    var to by remember { mutableStateOf("") }
    ReportSettingsDraft("modelOverrides/new", from.isNotBlank() || to.isNotBlank())
    mappings.keys().asSequence().toList().sorted().forEach { key ->
        Row {
            Text("$key → ${mappings.optString(key)}", modifier = Modifier.weight(1f))
            TextButton(enabled = !readOnly, onClick = {
                val next = mappings.shallowCopy()
                next.remove(key)
                onChange(next.toString())
            }) { Text(stringResource(R.string.settings_parity_remove)) }
        }
    }
    OutlinedTextField(from, { from = it }, label = { Text(stringResource(R.string.settings_model_original_id)) },
        singleLine = true, readOnly = readOnly, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
    OutlinedTextField(to, { to = it }, label = { Text(stringResource(R.string.settings_model_replacement_id)) },
        singleLine = true, readOnly = readOnly, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
    TextButton(enabled = !readOnly && from.isNotBlank() && to.isNotBlank(), onClick = {
        onChange(mappings.shallowCopy().put(from.trim(), to.trim()).toString())
        from = ""
        to = ""
    }) { Text(stringResource(R.string.settings_model_add_override)) }
    TextButton(enabled = !readOnly && value != "null", onClick = { onChange("null") }) {
        Text(stringResource(R.string.settings_parity_inherit))
    }
}

@Composable
private fun PermissionFields(value: String, onChange: (String) -> Unit, readOnly: Boolean) {
    val permissions = runCatching { JSONObject(value) }.getOrDefault(JSONObject())
    fun set(key: String, next: Any) { onChange(JSONObject(permissions.toString()).put(key, next).toString()) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("allow", "deny", "ask", "additionalDirectories").forEach { key ->
            StringListField(key, permissions.optJSONArray(key)?.toString() ?: "[]", { set(key, JSONArray(it)) }, readOnly)
        }
        Text(settingsLabel("Default permission mode"))
        val mode = permissions.optString("defaultMode", "default")
        if (mode !in PermissionModeOptions.persistable) {
            Text(com.lingxi.code.conversation.permissionModeLabel(mode) ?: mode)
        }
        PermissionModeOptions.persistable.forEach { mode ->
            Row {
                RadioButton(permissions.optString("defaultMode", "default") == mode, onClick = { set("defaultMode",mode) }, enabled = !readOnly)
                Text(com.lingxi.code.conversation.permissionModeLabel(mode) ?: mode)
            }
        }
    }
}
@Composable
internal fun ProviderFields(providers: JSONObject, onChange: (String, JSONObject?) -> Unit, readOnly: Boolean) {
    var selected by remember { mutableStateOf("") }
    var newId by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    ReportSettingsDraft("provider-new-profile",newId.isNotBlank())
    val current = providers.optJSONObject(selected)
    fun set(field: String, next: Any) {
        val provider = current?.shallowCopy() ?: JSONObject()
        onChange(selected, provider.put(field, next))
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        providers.keys().asSequence().toList().sorted().forEach { id -> TextButton(onClick = { selected = id }) { Text(id) } }
        OutlinedTextField(newId, { newId = it }, label = { Text(settingsLabel("New profile ID")) }, readOnly = readOnly, colors = lingxiOutlinedColors())
        TextButton(enabled = !readOnly && newId.isNotBlank(), onClick = {
            if (!Regex("[a-z0-9][a-z0-9._-]{0,63}").matches(newId) || newId in setOf("builtin","claude","prototype","constructor") || providers.has(newId)) error = "Use a unique lowercase profile ID (1–64 letters, digits, dots, underscores or hyphens)."
            else { selected = newId; onChange(newId, JSONObject().put("type","openai").put("models",JSONArray())); newId = "" }
        }) { Text(settingsLabel("Add profile")) }
        error?.let { Text(settingsLabel(it), color = MaterialTheme.colorScheme.error) }
        if (current != null) {
            Text(settingsLabel("Protocol"))
            listOf("openai", "openai-responses", "anthropic", "gemini", "azure-openai", "bedrock-claude", "vertex-claude", "vertex-gemini", "foundry-claude").forEach { type ->
                Row { RadioButton(current.optString("type") == type, { set("type",type) }, enabled = !readOnly); Text(type) }
            }
            listOf("baseUrl" to "Base URL").forEach { (key,label) ->
                OutlinedTextField(current.optString(key), { set(key,it) }, label = { Text(settingsLabel(label)) }, readOnly = readOnly, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
            }
            val models = current.optJSONArray("models") ?: JSONArray()
            Text(settingsLabel("Models"))
            for (index in 0 until models.length()) {
                val model = models.optJSONObject(index) ?: JSONObject().put("id",models.optString(index))
                OutlinedTextField(model.optString("id"), { id ->
                    set("models", models.replacingModel(index, id))
                }, label = { Text(settingsLabel("Model ID")) }, readOnly = readOnly, modifier = Modifier.fillMaxWidth(),
                colors = lingxiOutlinedColors())
            }
            TextButton(enabled = !readOnly, onClick = { set("models", models.replacingModel(models.length(), "")) }) { Text(settingsLabel("Add model")) }
            TextButton(enabled = !readOnly, onClick = { onChange(selected, null); selected = "" }) { Text(settingsLabel("Remove profile from this layer")) }
            var advanced by remember(selected) { mutableStateOf(false) }
            var editor by remember(selected) { mutableStateOf<SettingsValueDraft?>(null) }
            val advancedDraft = editor
            LaunchedEffect(current, advancedDraft) {
                if (advancedDraft != null) {
                    if (advanced || advancedDraft.dirty) advancedDraft.observe(current.toString(2))
                    else editor = null
                }
            }
            ReportSettingsDraft("provider-advanced/$selected", advancedDraft?.dirty == true)
            TextButton(onClick = {
                if (!advanced && editor == null) editor = SettingsValueDraft(current.toString(2))
                advanced = !advanced
                if (!advanced && editor?.dirty != true) editor = null
            }) { Text(settingsLabel("Advanced")) }
            if (advanced && advancedDraft != null) {
                OutlinedTextField(advancedDraft.value,{advancedDraft.edit(it)},label={Text(settingsLabel("Provider JSON · aliases, pricing, capabilities"))},readOnly=readOnly,modifier=Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
                TextButton(enabled=!readOnly,onClick={
                    runCatching {
                        val definition=JSONObject(advancedDraft.value)
                        validateProviderDefinitions(JSONObject().put(selected,definition))
                        onChange(selected, definition)
                        advancedDraft.reset(definition.toString(2));error=null
                    }.onFailure { error=it.message }
                }) {Text(settingsLabel("Use advanced configuration"))}
            }
        }
    }
}

internal fun routingWithRetryInput(routing: JSONObject, key: String, input: String): JSONObject? {
    val range = when (key) {
        "maxAttempts" -> 1L..4_294_967_295L
        "backoffMs" -> 0L..9_007_199_254_740_991L
        else -> return null
    }
    val result = routing.shallowCopy()
    val retry = routing.optJSONObject("retry")?.shallowCopy() ?: JSONObject()
    if (input.isBlank()) retry.remove(key)
    else retry.put(key, input.trim().toLongOrNull()?.takeIf { it in range } ?: return null)
    if (retry.length() == 0) result.remove("retry") else result.put("retry", retry)
    return result
}

@Composable
private fun RoutingFields(value: String, onChange: (String) -> Unit, readOnly: Boolean) {
    val routing = runCatching { JSONObject(value) }.getOrDefault(JSONObject())
    fun set(key: String, next: Any) { onChange(JSONObject(routing.toString()).put(key,next).toString()) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val aliases = routing.optJSONObject("aliases") ?: JSONObject()
        var alias by remember { mutableStateOf("") }
        var target by remember { mutableStateOf("") }
        ReportSettingsDraft("routing-alias",alias.isNotBlank() || target.isNotBlank())
        aliases.keys().asSequence().toList().sorted().forEach { name ->
            Row { Text(settingsLabel("$name → ${aliases.optString(name)}"), modifier = Modifier.weight(1f)); TextButton(enabled = !readOnly, onClick = { val next = JSONObject(aliases.toString()); next.remove(name); set("aliases",next) }) { Text(settingsLabel("Remove")) } }
        }
        OutlinedTextField(alias, { alias = it }, label = { Text(settingsLabel("Alias")) }, enabled = !readOnly, colors = lingxiOutlinedColors())
        OutlinedTextField(target, { target = it }, label = { Text(settingsLabel("Target profile/model")) }, enabled = !readOnly, colors = lingxiOutlinedColors())
        TextButton(enabled = !readOnly && alias.isNotBlank() && target.isNotBlank(), onClick = { set("aliases",JSONObject(aliases.toString()).put(alias.trim(),target.trim())); alias = ""; target = "" }) { Text(settingsLabel("Add alias")) }
        val retry = routing.optJSONObject("retry") ?: JSONObject()
        listOf("maxAttempts", "backoffMs").forEach { key ->
            OutlinedTextField(if (retry.has(key)) retry.optString(key) else "", { text ->
                routingWithRetryInput(routing, key, text)?.let { onChange(it.toString()) }
            }, label = { Text(stringResource(if (key == "maxAttempts") R.string.settings_retry_max_attempts else R.string.settings_retry_backoff_ms)) }, enabled = !readOnly,
            colors = lingxiOutlinedColors())
        }
        var fallbackDraft by remember(routing.optJSONObject("fallback")?.toString()) { mutableStateOf(routing.optJSONObject("fallback")?.toString(2) ?: "{}") }
        val parsedFallback = runCatching { JSONObject(fallbackDraft) }.getOrNull()
        ReportSettingsDraft("routing-fallback",!jsonEquivalent(parsedFallback,routing.optJSONObject("fallback") ?: JSONObject()))
        OutlinedTextField(fallbackDraft, { fallbackDraft = it }, label = { Text(settingsLabel("Fallback routes JSON")) }, readOnly = readOnly, isError = parsedFallback == null, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        TextButton(enabled = !readOnly && parsedFallback != null, onClick = { set("fallback",parsedFallback!!) }) { Text(settingsLabel("Use fallback routes")) }
    }
}

/**
 * Merge one connection over its provider's defaults.
 *
 * Shallow, matching the engine's desugaring: a connection that restates `models`
 * means "this endpoint serves exactly these", not "add to the provider's list".
 */
@Composable
internal fun McpServerFields(value: String, onChange: (String) -> Unit, readOnly: Boolean) {
    val config = runCatching { JSONObject(value) }.getOrDefault(JSONObject())
    val stdio = config.optString("type", if (config.has("url")) "http" else "stdio") == "stdio"
    fun update(key: String, next: Any) { onChange(JSONObject(config.toString()).put(key,next).toString()) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            listOf("stdio", "http", "sse").forEach { transport ->
                val current = config.optString("type").ifBlank { if (stdio) "stdio" else "http" }
                RadioButton(current == transport, onClick = {
                    val next = JSONObject(config.toString()).put("type", transport)
                    if (transport == "stdio") {
                        listOf("url", "headers", "headersHelper", "oauth").forEach { next.remove(it) }
                        if (!next.has("command")) next.put("command", "")
                    } else {
                        listOf("command", "args", "env").forEach { next.remove(it) }
                        if (!next.has("url")) next.put("url", "")
                    }
                    onChange(next.toString())
                }, enabled = !readOnly)
                Text(if (transport == "stdio") transport else transport.uppercase())
            }
        }
        val key = if (stdio) "command" else "url"
        OutlinedTextField(config.optString(key), { update(key,it) }, label = { Text(key) }, readOnly = readOnly, modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
        if (stdio) {
            val args = config.optJSONArray("args") ?: JSONArray()
            OutlinedTextField((0 until args.length()).joinToString("\n") { args.optString(it) },
                { text -> update("args",JSONArray(if (text.isEmpty()) emptyList<String>() else text.lines())) },
                label = { Text(settingsLabel("args · one argument per line")) }, readOnly = readOnly, modifier = Modifier.fillMaxWidth(),
                colors = lingxiOutlinedColors())
        }
        var advanced by remember { mutableStateOf(false) }
        TextButton(onClick = { advanced = !advanced }) { Text(settingsLabel("Advanced")) }
        if (advanced) OutlinedTextField(value,onChange,label = { Text(settingsLabel("JSON · env, headers, transport")) },readOnly = readOnly,modifier = Modifier.fillMaxWidth(), colors = lingxiOutlinedColors())
    }
}
