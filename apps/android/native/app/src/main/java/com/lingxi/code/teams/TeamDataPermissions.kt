package com.lingxi.code.teams

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.theme.ConfirmDialog
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
internal fun DataChanges(values: JSONObject, previous: JSONObject?) {
    values.keys().forEach { field ->
        val before = if (previous == null) "" else (previous.opt(field) ?: "—").toString() + " → "
        Text("$field  " + before + values.get(field), style = MaterialTheme.typography.bodyMedium)
    }
}

/** Message filtering is performed by the server against the original, authorized binding. */
@Composable
internal fun DataPermissionsSheet(
    model: TeamMessagingModel, conversation: String, title: String, messageId: String? = null,
    online: Boolean, team: String = "", person: (String) -> String = { it }, close: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var proposals by remember { mutableStateOf(emptyList<JSONObject>()) }
    var grants by remember { mutableStateOf<List<JSONObject>?>(null) }
    var refresh by remember { mutableIntStateOf(0) }
    var failed by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    // A downgrade may have revoked the old grant before the connection
    // dropped. Retry the journalled operation even when that grant is gone.
    var interrupted by remember { mutableStateOf(emptyList<JSONObject>()) }
    var revoke by remember { mutableStateOf<JSONObject?>(null) }
    LaunchedEffect(model, conversation, messageId, online, refresh) {
        grants = null
        proposals = emptyList()
        revoke = null
        if (!online) return@LaunchedEffect
        failed = false
        try {
            val result = model.conversationData(conversation, dataPermissionQuery(messageId))
            grants = result.getJSONArray("grants").objects()
            proposals = pendingDataProposals(result, messageId, System.currentTimeMillis())
            interrupted = result.optJSONArray("pendingAccess")?.objects().orEmpty().filter { retryDataAccess(it) != null }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { failed = true }
    }
    fun submit(request: JSONObject) {
        if (!online || busy) return
        busy = true
        scope.launch {
            try {
                model.conversationData(conversation, request)
                interrupted = emptyList()
                grants = null
                refresh++
            } catch (cancel: CancellationException) { throw cancel }
            catch (error: Exception) {
                failed = true
                grants = null
                if (request.optString("action") == "decide") return@launch
                interrupted = if (retryDirectoryReads(error)) (interrupted + request).distinctBy { it.optString("operation") }
                    else interrupted.filterNot { it.optString("operation") == request.optString("operation") }
            }
            finally { busy = false }
        }
    }
    fun change(grant: JSONObject, mode: String) {
        if (mode == "revoke" && interrupted.any { it === grant }) {
            val request = retryDataAccess(grant) ?: return
            submit(request.put("mode", "revoke").put("operation", UUID.randomUUID().toString()))
            return
        }
        if (grants?.none { it === grant } != false) return
        submit(dataAccessChange(grant, mode, UUID.randomUUID().toString()))
    }
    TeamsSheet(stringResource(R.string.teams_data_permissions), close) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        if (!online || failed) Text(stringResource(R.string.teams_data_unavailable))
        proposals.forEach { proposal ->
            DataProposalReview(proposal, title, team, online, person, busy, failed, { refresh++ }) { request ->
                if (proposals.any { it === proposal }) submit(request)
            }
        }
        interrupted.forEach { request ->
            val action = when (request.optString("mode")) {
                "revoke" -> R.string.teams_data_stop
                "edit" -> R.string.teams_dataset_edit
                else -> R.string.teams_data_read_only
            }
            Text(listOfNotNull(request.stringOrNull("title"), request.getString("dataset"), request.optString("grant"),
                stringResource(action)).distinct().joinToString(" · "))
            TextButton(enabled = online && !busy, onClick = { retryDataAccess(request)?.let(::submit) }) { Text(stringResource(R.string.common_retry)) }
            if (request.optString("mode") != "revoke") {
                TextButton(enabled = online && !busy, onClick = { revoke = request }) { Text(stringResource(R.string.teams_data_stop)) }
            }
        }
        if (interrupted.isEmpty() && proposals.isEmpty() && grants?.isEmpty() == true) Text(stringResource(R.string.teams_dataset_no_rows))
        grants.orEmpty().forEach { grant ->
            val canManage = grant.opt("canManage") == true &&
                interrupted.none { it.optString("grant") == grant.optString("grant") }
            val editable = grant.optString("mode") == "edit"
            val name = grant.optString("title").ifBlank { grant.optString("dataset") }
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(name, style = MaterialTheme.typography.titleSmall)
                Text(grant.optString("dataset") + " · " + grant.optString("grant"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                if (grant.has("renewal")) {
                    // Audience changed. Neither choice is preselected or implied by the old mode.
                    if (canManage && grant.dataRenewal() != null) {
                        Text(stringResource(R.string.teams_data_renew), style = MaterialTheme.typography.bodyMedium)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(enabled = online && !busy, onClick = { change(grant, "live") },
                                modifier = Modifier.testTag("teams.data.renew.live")) {
                                Text(stringResource(R.string.teams_data_read_only))
                            }
                            TextButton(enabled = online && !busy, onClick = { change(grant, "edit") },
                                modifier = Modifier.testTag("teams.data.renew.edit")) {
                                Text(stringResource(R.string.teams_dataset_edit))
                            }
                        }
                    } else Text(stringResource(R.string.teams_data_unavailable), style = MaterialTheme.typography.bodySmall)
                } else Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(if (editable) R.string.teams_dataset_edit else R.string.teams_data_read_only),
                        modifier = Modifier.weight(1f))
                    if (canManage && grant.opt("canChangeMode") == true) Switch(checked = editable, enabled = online && !busy,
                        onCheckedChange = { change(grant, if (it) "edit" else "live") })
                }
                if (canManage) TextButton(enabled = online && !busy, onClick = { revoke = grant }) {
                    Text(stringResource(R.string.teams_data_stop), color = MaterialTheme.colorScheme.error)
                }
            }
        }
        TextButton(enabled = online && !busy, onClick = { refresh++ }) { Text(stringResource(R.string.teams_list_refresh)) }
    }
    revoke?.let { grant ->
        ConfirmDialog(title = stringResource(R.string.teams_data_stop),
            body = listOf(title, grant.optString("title"), grant.optString("grant")).joinToString(" · "),
            confirm = stringResource(R.string.teams_data_stop), destructive = true,
            onConfirm = { revoke = null; change(grant, "revoke") }, onDismiss = { revoke = null })
    }
}

/** Only the server-designated person receives a decision control. A listed proposal is immutable. */
@Composable
internal fun ConversationDataApproval(
    model: TeamMessagingModel, conversation: TeamMessageConversation, label: String, team: String,
    online: Boolean, person: (String) -> String,
) {
    var pending by remember { mutableStateOf<JSONObject?>(null) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(model, conversation.id, conversation.lastSeq, conversation.lastChangeSeq, refresh, online) {
        pending = null
        if (!online) return@LaunchedEffect
        try {
            val list = model.conversationData(conversation.id, dataPermissionQuery().put("pendingOnly", true))
            pending = pendingDataProposals(list, null, System.currentTimeMillis()).firstOrNull()
            failed = false
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { /* An unavailable proposal service must not interrupt unrelated chats. */ }
    }
    val proposal = pending ?: return
    DataProposalReview(proposal, label, team, online, person, busy, failed, { refresh++ }) { request ->
        if (pending !== proposal || busy || !online) return@DataProposalReview
        busy = true
        scope.launch {
            try {
                model.conversationData(conversation.id, request)
                pending = null
                refresh++
            } catch (cancel: CancellationException) { throw cancel }
            catch (_: Exception) { failed = true }
            finally { busy = false }
        }
    }
}

@Composable
private fun DataProposalReview(
    proposal: JSONObject, label: String, team: String, online: Boolean, person: (String) -> String,
    busy: Boolean, failed: Boolean, refresh: () -> Unit, submit: (JSONObject) -> Unit,
) {
    key(proposal) {
        val retry = proposal.optBoolean("saving")
        var edit by remember { mutableStateOf(retry && proposal.optString("savingMode") == "edit") }
        val create = proposal.optString("action") == "create"
        val shared = proposal.optBoolean("teamOwned")
        LaunchedEffect(proposal) {
            delay((proposal.getLong("expiresAt") - System.currentTimeMillis()).coerceAtLeast(0))
            refresh()
        }
        fun decide(approve: Boolean) {
            if (busy || !online || (retry && !approve)) return
            val now = System.currentTimeMillis()
            if (!proposal.canDecideData(now)) { refresh(); return }
            submit(dataDecision(proposal, approve, edit, now))
        }
        Column(Modifier.fillMaxWidth().heightIn(max = 236.dp).verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp).testTag("teams.data.proposal"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            val action = when (proposal.optString("action")) {
                "create" -> R.string.teams_data_create
                "insert" -> R.string.teams_data_insert
                else -> R.string.teams_dataset_edit_record
            }
            Text(stringResource(action) + " · " + proposal.optString("title"), style = MaterialTheme.typography.titleSmall)
            Text(listOfNotNull(person(proposal.optString("requester")),
                if (shared) team else stringResource(R.string.teams_visualization_personal), label,
                proposal.stringOrNull("dataset"), proposal.stringOrNull("record")).joinToString(" · "),
                style = MaterialTheme.typography.bodySmall)
            proposal.optJSONArray("fields")?.objects()?.forEach { field ->
                Text(field.optString("label").ifBlank { field.optString("id") } + " · " + field.optString("type"),
                    style = MaterialTheme.typography.bodySmall)
            }
            proposal.optJSONObject("value")?.let {
                if (create) Text(stringResource(R.string.teams_data_insert), style = MaterialTheme.typography.titleSmall)
                DataChanges(it, proposal.optJSONObject("previous"))
            }
            if (create) {
                val bot = proposal.stringOrNull("botName") ?: proposal.stringOrNull("sharedBotId") ?: "Bot"
                Text(stringResource(R.string.teams_data_bot_use, bot), style = MaterialTheme.typography.bodySmall)
                if (shared) Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(if (edit) R.string.teams_dataset_edit else R.string.teams_data_read_only), Modifier.weight(1f))
                    Switch(checked = edit, onCheckedChange = { edit = it }, enabled = online && !busy && !retry)
                }
            }
            if (failed) Text(stringResource(R.string.teams_data_unavailable), style = MaterialTheme.typography.bodySmall)
            Row {
                TextButton(onClick = { decide(true) }, enabled = online && !busy) {
                    Text(stringResource(if (retry) R.string.common_retry else if (create) R.string.teams_approval_approve else R.string.common_save))
                }
                if (!retry) TextButton(onClick = { decide(false) }, enabled = online && !busy) { Text(stringResource(R.string.teams_approval_decline)) }
                if (failed) TextButton(onClick = refresh) { Text(stringResource(R.string.teams_list_refresh)) }
            }
        }
    }
}
