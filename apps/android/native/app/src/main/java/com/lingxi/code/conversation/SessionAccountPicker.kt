package com.lingxi.code.conversation

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewModelScope
import com.lingxi.code.R
import com.lingxi.code.model.ModelOption
import com.lingxi.code.model.ModelProviderStatus
import com.lingxi.code.settings.decodeProviderAccounts
import com.lingxi.code.settings.ProviderAccountRow
import com.lingxi.code.settings.ProviderAccountsRepository
import com.lingxi.code.settings.ProviderAccountsState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/** A sheet may outlive its native handle, even when reopening the same conversation. */
class SessionAccountPicker internal constructor(
    internal val owner: ChatViewModel,
    internal val source: EngineConversationSource,
    internal val generation: Int,
    internal val session: String,
    internal val model: String,
    internal val streaming: Boolean,
    internal val audioIdle: () -> Boolean,
)

private fun String.binding() = substringBefore('/').let { if (it == "builtin") "anthropic" else it }

internal data class AccountModel(val reference: String, val label: String)
internal data class SessionAccountRow(val account: ProviderAccountRow, val label: String, val models: List<AccountModel>)

internal fun accountModelRows(
    state: ProviderAccountsState, current: String, visible: List<ModelOption>, statuses: List<ModelProviderStatus>,
): List<SessionAccountRow> {
    val wire = current.substringAfter('/')
    val byRef = visible.associateBy { it.id }
    val directory = state.accounts.sortedWith(compareBy({ it.userPriority }, { it.accountId }))
    val availability = state.modelAvailability.groupBy { it.executionBindingId }
    return directory.mapNotNull { account ->
        if (!account.enabled) return@mapNotNull null
        val binding = account.executionBindingId
        val preferred = statuses.firstOrNull { it.profileId == binding }?.preferredModel?.removePrefix("$binding/")
        val options = availability[binding].orEmpty().filter { it.providerId == account.providerId && account.accountId in it.eligibleAccountIds }
            .distinctBy { it.modelId }.mapNotNull { row ->
                val active = current.binding() == binding && wire == row.modelId
                val ref = if (active) current else "$binding/${row.modelId}"
                val option = byRef[ref]
                if (!active && option == null) null
                else AccountModel(ref, option?.name?.takeIf { it.isNotBlank() } ?: row.modelId)
            }.sortedBy { when (it.reference.substringAfter('/')) { wire -> 0; preferred -> 1; else -> 2 } }
        if (options.isEmpty()) return@mapNotNull null
        val names = options.groupingBy { it.label }.eachCount()
        val peers = directory.filter { it.displayName == account.displayName && it.authKind == account.authKind }
        val alias = account.displayName.ifBlank { binding }
        val label = if (peers.size > 1) "$alias (${peers.indexOf(account) + 1})" else alias
        SessionAccountRow(account, label, options.map {
            if (names[it.label] == 1) it else it.copy(label = it.reference.substringAfter('/'))
        })
    }
}

private fun ProviderAccountRow.identity() = JSONObject().put("accountId", accountId)
    .put("identityGeneration", identityGeneration)
private fun ProviderAccountRow.matches(item: JSONObject?) = item?.optString("accountId") == accountId &&
    item.optLong("identityGeneration", -1) == identityGeneration

internal data class ChatAccountChange(
    val row: SessionAccountRow, val model: AccountModel, val prioritize: Boolean = false,
) {
    val metered: Boolean get() = row.account.authKind == "api_key"
}

internal fun sessionAccountRequest(
    state: ProviderAccountsState, current: String, previous: JSONObject?, change: ChatAccountChange?, confirmed: Boolean,
): String {
    require(state.loaded && state.error == null && state.storeScope.isNotBlank())
    val request = JSONObject().put("action", "set_session_account").put("expectedRevision", state.configRevision)
        .put("storeScope", state.storeScope).put("expectedModel", current).put("confirmMetered", confirmed)
    if (change == null) return request.put("targetModel", current).put("selection", JSONObject.NULL).toString()
    val account = change.row.account
    val target = change.model.reference
    require(account.enabled && account in state.accounts && (!change.metered || confirmed))
    require(target.binding() == account.executionBindingId && change.model in change.row.models)
    require(state.modelAvailability.any { it.executionBindingId == target.binding() &&
        it.providerId == account.providerId && it.modelId == target.substringAfter('/') && account.accountId in it.eligibleAccountIds })
    val order = JSONArray()
    if (change.prioritize) {
        require(target == current && account.executionBindingId == "openai-chatgpt" && account.authKind == "oauth")
        order.put(account.identity())
    }
    val old = previous?.takeIf { it.optString("storeScope") == state.storeScope &&
        it.optString("executionBindingId") == account.executionBindingId }?.optJSONArray("order")
    val used = mutableSetOf<String>()
    if (change.prioritize) used += account.accountId
    for (index in 0 until (old?.length() ?: 0)) {
        val row = state.accounts.firstOrNull { it.matches(old?.optJSONObject(index)) && it.enabled &&
            it.executionBindingId == "openai-chatgpt" && it.authKind == "oauth" } ?: continue
        if (order.length() < 64 && used.add(row.accountId)) order.put(row.identity())
    }
    return request.put("targetModel", target).put("selection", JSONObject()
        .put("storeScope", state.storeScope).put("providerId", account.providerId)
        .put("executionBindingId", account.executionBindingId).put("order", order)
        .put("pinned", if (change.prioritize) JSONObject.NULL else account.identity())).toString()
}

@Composable
internal fun SessionAccountMenu(
    picker: SessionAccountPicker, repository: ProviderAccountsRepository, visible: List<ModelOption>,
    statuses: List<ModelProviderStatus>, selected: (String) -> Unit,
) {
    val state by repository.state.collectAsState()
    if (!state.loaded || state.error != null || state.storeScope.isBlank()) return
    val rows = remember(state, picker.model, visible, statuses) { accountModelRows(state, picker.model, visible, statuses) }
    key(picker.source, picker.generation, picker.session, picker.model, state.bindingGeneration, state.storeScope, state.configRevision) {
        var expanded by remember { mutableStateOf(false) }
        var opened by remember { mutableStateOf<String?>(null) }
        var pending by remember { mutableStateOf<ChatAccountChange?>(null) }
        var original by remember { mutableStateOf("") }
        var previous by remember { mutableStateOf<JSONObject?>(null) }
        var busy by remember { mutableStateOf(false) }
        var ready by remember { mutableStateOf(false) }
        var failed by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()
        LaunchedEffect(expanded) {
            if (!expanded) return@LaunchedEffect
            ready = false
            failed = false
            try {
                val raw = picker.source.sessionAccount(picker.session)
                previous = if (raw.isBlank() || raw == "null") null else JSONObject(raw)
                check(previous == null || previous?.optString("storeScope") == state.storeScope)
                original = raw
                ready = true
            } catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { failed = true }
        }
        fun apply(change: ChatAccountChange?, confirmed: Boolean = false) {
            if (busy || !ready) return
            if (change?.metered == true && !confirmed) { pending = change; return }
            pending = null
            busy = true
            failed = false
            val snapshot = state
            scope.launch {
                try {
                    check(change == null || change.row in rows)
                    // Health and model eligibility can change without a configuration revision.
                    check(picker.owner.ownsAccountPicker(picker))
                    check(original == picker.source.sessionAccount(picker.session))
                    val fresh = decodeProviderAccounts(picker.source.providerAccountsSnapshot())
                    check(fresh.storeScope == snapshot.storeScope && fresh.configRevision == snapshot.configRevision)
                    val request = sessionAccountRequest(fresh, picker.model, previous, change, confirmed)
                    // Committing a confirmed choice must survive sheet dismissal.
                    picker.owner.viewModelScope.async {
                        check(picker.owner.ownsAccountPicker(picker) && repository.state.value == snapshot)
                        picker.source.setSessionAccount(picker.session, request)
                    }.await()
                    selected(change?.model?.reference ?: picker.model)
                } catch (cancel: CancellationException) { throw cancel }
                catch (_: Exception) { failed = true }
                finally { busy = false }
            }
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            TextButton(enabled = !busy, onClick = { expanded = !expanded }) {
                Text(stringResource(R.string.composer_account_session))
            }
            if (!expanded) return@Column
            if (failed) Text(stringResource(R.string.composer_account_failed), color = MaterialTheme.colorScheme.error)
            if (busy || (!ready && !failed)) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (!ready) return@Column
            val enabled = !busy && !picker.streaming
            if (previous != null) TextButton(enabled = enabled, onClick = { apply(null) }) {
                Text(stringResource(R.string.composer_account_auto))
            }
            rows.forEach { row ->
                val account = row.account
                val pinned = account.matches(previous?.optJSONObject("pinned"))
                val preferred = account.matches(previous?.optJSONArray("order")?.optJSONObject(0))
                val preview = row.models.first()
                val open = opened == account.accountId
                TextButton(enabled = !busy, onClick = { opened = if (open) null else account.accountId }) {
                    Text(listOfNotNull(row.label, account.executionBindingId, preview.label,
                        if (pinned) stringResource(R.string.composer_account_pinned)
                        else if (preferred) stringResource(R.string.composer_account_first) else null).joinToString(" · "))
                }
                if (open) {
                    if (preview.reference == picker.model && account.executionBindingId == "openai-chatgpt" && account.authKind == "oauth") {
                        TextButton(enabled = enabled, onClick = { apply(ChatAccountChange(row, preview, true)) }) {
                            Text(stringResource(R.string.composer_account_first))
                        }
                    }
                    Text(stringResource(R.string.composer_account_models), style = MaterialTheme.typography.labelMedium)
                    row.models.forEach { model ->
                        TextButton(enabled = enabled, onClick = { apply(ChatAccountChange(row, model)) }) {
                            Text(stringResource(R.string.composer_account_pin) + " · " + model.label)
                        }
                    }
                }
            }
        }
        pending?.let { change ->
            AlertDialog(onDismissRequest = { pending = null },
                title = { Text(stringResource(R.string.composer_account_metered)) },
                text = { Text("${change.row.label} · ${change.model.reference}") },
                dismissButton = { TextButton(onClick = { pending = null }) { Text(stringResource(R.string.common_cancel)) } },
                confirmButton = { TextButton(onClick = { apply(change, true) }) { Text(stringResource(R.string.common_ok)) } })
        }
    }
}
