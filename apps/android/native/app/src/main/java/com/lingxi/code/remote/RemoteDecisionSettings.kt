package com.lingxi.code.remote

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.Checkbox
import androidx.compose.foundation.layout.Row
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.theme.ConfirmDialog
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject
import com.lingxi.code.theme.lingxiOutlinedColors

private data class DecisionDraft(
    val name: String,
    val source: String,
    val protocol: String,
    val endpoint: String,
    val model: String,
    val accountId: String?,
) {
    constructor(json: JSONObject) : this(
        json.optString("name"), json.getString("source"), json.getString("protocol"),
        json.getString("endpoint"), json.getString("model"),
        json.optString("accountId").takeIf(String::isNotEmpty),
    )

    fun encode(): JSONObject = JSONObject().put("name", name).put("source", source)
        .put("protocol", protocol).put("endpoint", endpoint).put("model", model)
        .put("accountId", accountId)
}

private data class DecisionProvider(val id: String, val draft: DecisionDraft, val credentialConfigured: Boolean)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun RemoteDecisionSettings(manager: RemoteControlManager, hostId: String, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var revision by remember { mutableStateOf<String?>(null) }
    var providers by remember { mutableStateOf(emptyList<DecisionProvider>()) }
    var activeId by remember { mutableStateOf<String?>(null) }
    var globalModel by remember { mutableStateOf<String?>(null) }
    var selectedId by remember { mutableStateOf<String?>(null) }
    var presets by remember { mutableStateOf(emptyMap<String, DecisionDraft>()) }
    var accounts by remember { mutableStateOf(emptyMap<String, String>()) }
    var draft by remember { mutableStateOf<DecisionDraft?>(null) }
    var key by remember { mutableStateOf("") }
    var clearKey by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var confirmRemoval by remember { mutableStateOf(false) }
    val selected = providers.find { it.id == selectedId }
    val fields = draft
    val savedKey = selected?.credentialConfigured == true && fields != null && fields.accountId == null &&
        selected.draft.endpoint == fields.endpoint && selected.draft.protocol == fields.protocol
    val sources = mapOf("openai" to "OpenAI Decisions", "jev" to "Jev · TypeSafe", "custom" to stringResource(R.string.remote_decision_custom))

    fun select(provider: DecisionProvider?) {
        selectedId = provider?.id
        draft = provider?.draft ?: presets["openai"]
        key = ""
        clearKey = false
    }

    suspend fun request(action: String, target: String? = selectedId) {
        if (busy) return
        busy = true
        failed = false
        try {
            val json = JSONObject().put("action", action)
            if (action != "get") json.put("revision", revision)
            var credential: String? = null
            when (action) {
                "save" -> {
                    json.put("providerId", selectedId).put("configuration", draft?.encode())
                    credential = if (savedKey && clearKey) "" else key.takeIf(String::isNotEmpty)
                }
                "remove" -> json.put("providerId", selectedId)
                "activate" -> json.put("providerId", target?.takeIf { it != activeId } ?: JSONObject.NULL)
            }
            val response = JSONObject(manager.decisionSettings(hostId, json.toString(), credential))
            val snapshot = response.getJSONObject("snapshot")
            val entries = snapshot.getJSONArray("providers")
            providers = List(entries.length()) { index ->
                val provider = entries.getJSONObject(index)
                DecisionProvider(provider.getString("id"), DecisionDraft(provider.getJSONObject("configuration")),
                    provider.getBoolean("credentialConfigured"))
            }
            revision = snapshot.getString("revision")
            activeId = snapshot.optString("activeProviderId").takeIf { !snapshot.isNull("activeProviderId") }
            globalModel = snapshot.optJSONObject("modelBinding")?.let {
                it.getString("profileId") + " · " + it.getString("model")
            }
            response.optJSONObject("presets")?.let { values ->
                presets = values.keys().asSequence().associateWith { DecisionDraft(values.getJSONObject(it)) }
            }
            if (action == "get") {
                val values = response.optJSONArray("accounts")
                accounts = (0 until (values?.length() ?: 0)).associate { index ->
                    val account = requireNotNull(values).getJSONObject(index)
                    account.getString("accountId") to account.getString("displayName")
                }
            }
            if (action == "save") select(providers.find { it.id == selectedId } ?: providers.lastOrNull())
            else if (action != "activate") select(providers.find { it.id == activeId } ?: providers.firstOrNull())
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            failed = true
        } finally {
            busy = false
        }
    }

    LaunchedEffect(hostId) { request("get") }
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Decision", fontWeight = FontWeight.SemiBold)
            if (failed) Text(stringResource(R.string.remote_decision_error), color = LingXiTheme.palette.danger)
            if (busy) Text(stringResource(R.string.remote_loading))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = { scope.launch { request("get") } }, enabled = !busy) {
                    Text(stringResource(R.string.remote_decision_refresh))
                }
                if (selected != null) TextButton(onClick = { select(null) }, enabled = !busy) {
                    Text(stringResource(R.string.remote_decision_add))
                }
            }
            globalModel?.let { label ->
                val active = activeId == "global-model"
                Text(if (active) label + " · " + stringResource(R.string.remote_decision_active) else label)
                OutlinedButton(onClick = { scope.launch { request("activate", "global-model") } }, enabled = !busy) {
                    Text(stringResource(if (active) R.string.remote_decision_disable else R.string.remote_decision_activate))
                }
            }
            providers.forEach { provider ->
                val name = provider.draft.name.ifBlank { sources[provider.draft.source].orEmpty() }
                val label = "$name · ${provider.draft.model}"
                val status = if (provider.id == activeId) " · ${stringResource(R.string.remote_decision_active)}" else ""
                if (provider.id == selectedId) Button(onClick = {}, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                    Text(label + status)
                } else OutlinedButton(onClick = { select(provider) }, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                    Text(label + status)
                }
            }
            if (fields != null) {
                if (selectedId == null) Text(stringResource(R.string.remote_decision_add), fontWeight = FontWeight.SemiBold)
                DecisionField(stringResource(R.string.remote_decision_name), fields.name, !busy) {
                    if (it.length <= 128) draft = fields.copy(name = it)
                }
                DecisionChoice(stringResource(R.string.remote_decision_service), fields.source, sources, !busy) {
                    draft = presets[it]?.copy(name = fields.name) ?: fields
                    key = ""
                    clearKey = false
                }
                DecisionField(stringResource(R.string.remote_decision_model), fields.model, !busy) {
                    if (it.length <= 256) draft = fields.copy(model = it)
                }
                if (fields.source == "custom") {
                    DecisionChoice(stringResource(R.string.remote_decision_protocol), fields.protocol,
                        mapOf("openai_decisions" to "OpenAI Decisions", "typesafe_systemone" to "TypeSafe System One"), !busy) {
                        draft = fields.copy(protocol = it)
                        clearKey = false
                    }
                }
                DecisionField(stringResource(R.string.remote_decision_endpoint), fields.endpoint, !busy,
                    readOnly = fields.source != "custom", keyboardType = KeyboardType.Uri) {
                    if (it.length <= 2048) draft = fields.copy(endpoint = it)
                    clearKey = false
                }
                if (fields.source == "openai" && (accounts.isNotEmpty() || fields.accountId != null)) {
                    val options = linkedMapOf("" to stringResource(R.string.remote_decision_separate_key))
                    fields.accountId?.takeIf { it !in accounts }?.let {
                        options[it] = stringResource(R.string.remote_decision_account_unavailable)
                    }
                    options.putAll(accounts)
                    DecisionChoice(stringResource(R.string.remote_decision_account), fields.accountId.orEmpty(), options, !busy) {
                        draft = fields.copy(accountId = it.takeIf(String::isNotEmpty))
                        key = ""
                        clearKey = false
                    }
                }
                if (fields.accountId == null) {
                    OutlinedTextField(key, { if (it.length <= 16_384) key = it; clearKey = false },
                        label = { Text("API Key") }, singleLine = true, enabled = !busy,
                        visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        modifier = Modifier.fillMaxWidth(),
                        colors = lingxiOutlinedColors())
                    if (savedKey) Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(clearKey, { clearKey = it; if (it) key = "" }, enabled = !busy)
                        Text(stringResource(R.string.remote_decision_clear_key))
                    }
                }
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (selected != null) {
                        TextButton(onClick = { confirmRemoval = true }, enabled = !busy) {
                            Text(stringResource(R.string.remote_decision_remove))
                        }
                        OutlinedButton(onClick = { scope.launch { request("activate") } }, enabled = !busy) {
                            Text(stringResource(if (selected.id == activeId) R.string.remote_decision_disable else R.string.remote_decision_activate))
                        }
                    }
                    Button(onClick = { scope.launch { request("save") } }, enabled = !busy && fields.model.isNotBlank() && fields.endpoint.isNotBlank()) {
                        Text(stringResource(R.string.remote_decision_save))
                    }
                }
            }
        }
    }
    if (confirmRemoval) ConfirmDialog(
        title = stringResource(R.string.remote_decision_remove),
        body = stringResource(R.string.remote_decision_remove_help),
        confirm = stringResource(R.string.remote_decision_remove),
        destructive = true,
        onConfirm = { confirmRemoval = false; scope.launch { request("remove") } },
        onDismiss = { confirmRemoval = false },
    )
}

@Composable
private fun DecisionField(
    label: String, value: String, enabled: Boolean, readOnly: Boolean = false,
    keyboardType: KeyboardType = KeyboardType.Text, onChange: (String) -> Unit,
) {
    OutlinedTextField(value, onChange, label = { Text(label) }, singleLine = true, enabled = enabled,
        readOnly = readOnly, keyboardOptions = KeyboardOptions(keyboardType = keyboardType), modifier = Modifier.fillMaxWidth(),
        colors = lingxiOutlinedColors())
}

@Composable
private fun DecisionChoice(label: String, current: String, options: Map<String, String>, enabled: Boolean, onChange: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth()) {
        OutlinedButton(onClick = { open = true }, enabled = enabled, modifier = Modifier.fillMaxWidth()) {
            Text("$label · ${options[current].orEmpty()}")
        }
        DropdownMenu(expanded = open && enabled, onDismissRequest = { open = false }) {
            options.forEach { (id, title) ->
                DropdownMenuItem(text = { Text(title) }, onClick = { open = false; onChange(id) })
            }
        }
    }
}
