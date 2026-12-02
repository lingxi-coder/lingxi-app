package com.lingxi.code.teams

import android.content.Intent
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.theme.ConfirmDialog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import androidx.lifecycle.repeatOnLifecycle
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class ChannelDutyGrant(val generation: Long, val duties: List<String>, val delegate: Boolean, val revision: Long = 0) {
    companion object {
        fun decode(data: Any?): Map<String, ChannelDutyGrant> = (data as? Map<*, *>)?.entries?.mapNotNull { (key, raw) ->
            if (key !is String || raw !is Map<*, *>) return@mapNotNull null
            val generation = (raw["generation"] as? Number)?.toLong() ?: return@mapNotNull null
            val duties = (raw["duties"] as? List<*>)?.filterIsInstance<String>() ?: return@mapNotNull null
            key to ChannelDutyGrant(generation, duties, raw["delegate"] == true, (raw["revision"] as? Number)?.toLong() ?: 0)
        }?.toMap().orEmpty()
    }
}

internal data class ChannelPostingRule(val mode: String = "chat", val senders: String = "all", val selected: List<String> = emptyList(), val replies: String = "all") {
    companion object {
        fun decode(raw: Any?): ChannelPostingRule {
            val data = raw as? Map<*, *> ?: return ChannelPostingRule()
            return ChannelPostingRule(data["mode"] as? String ?: "chat", data["senders"] as? String ?: "all",
                (data["selected"] as? List<*>)?.filterIsInstance<String>().orEmpty(), data["replies"] as? String ?: "all")
        }
    }
}

internal val teamDuties = listOf("editProfile", "manageMembers", "manageInvites", "assignChannelDuties")
private val channelDuties = listOf("editProfile", "manageMembers", "manageAccess", "approveMembers", "manageInvites", "managePosting", "manageBots")

internal fun TeamMessageConversation.channelGrant(team: TeamSummary, uid: String): ChannelDutyGrant? {
    if ("user:$uid" !in participants) return null
    if (team.role == "owner") return ChannelDutyGrant(team.generation, channelDuties, false)
    return channelGrants["user:$uid"]?.takeIf { it.generation == team.generation }
}

@StringRes private fun dutyLabel(duty: String) = when (duty) {
    "editProfile" -> R.string.teams_settings_duty_profile
    "manageMembers" -> R.string.teams_settings_duty_members
    "manageInvites" -> R.string.teams_settings_duty_invites
    "assignChannelDuties" -> R.string.teams_settings_duty_assign_channel
    "manageAccess" -> R.string.teams_settings_duty_access
    "approveMembers" -> R.string.teams_settings_duty_approve
    "managePosting" -> R.string.teams_settings_channel_posting
    else -> R.string.teams_settings_duty_bots
}

@StringRes internal fun channelError(error: Exception) = when ((error as? TeamMessageFailure)?.code) {
    "CHANNEL_TEAM_REQUIRED" -> R.string.teams_settings_channel_team_required
    "CHANNEL_INVITE_INVALID" -> R.string.teams_settings_channel_invite_invalid
    "CHANNEL_INVITE_REVOKED" -> R.string.teams_settings_channel_invite_revoked
    "CHANNEL_INVITE_EXPIRED" -> R.string.teams_settings_channel_invite_expired
    "CHANNEL_INVITE_EXHAUSTED" -> R.string.teams_settings_channel_invite_exhausted
    "CHANNEL_APPLICATION_INVALID" -> R.string.teams_settings_application_invalid
    "CHANNEL_ADMIN_REQUIRED" -> R.string.teams_settings_channel_admin_required
    "CHANNEL_MEMBER_LIMIT" -> R.string.teams_settings_channel_member_limit
    "DUTIES_CHANGED" -> R.string.teams_settings_duties_changed
    "STALE_CHANNEL_MEMBERSHIP" -> R.string.teams_settings_channel_membership_changed
    "CHANNEL_ARCHIVE_CHANGED", "CHANNEL_ARCHIVE_REQUIRES_ORPHAN" -> R.string.teams_settings_channel_archive_changed
    "TEAM_MEMBERSHIP_CLEANUP_PENDING" -> R.string.teams_settings_membership_cleanup_pending
    else -> R.string.teams_settings_channel_action_failed
}

@StringRes private fun applicationStatus(status: String) = when (status) {
    "pending" -> R.string.teams_settings_application_pending
    "invalid" -> R.string.teams_settings_application_invalid
    "rejected" -> R.string.teams_settings_application_rejected
    else -> R.string.teams_settings_application_joined
}

private fun JSONObject.rows(key: String) = optJSONArray(key)?.objects().orEmpty()
private data class ChannelApplicationPage(
    val rows: List<JSONObject>, val next: String?, val refreshAt: Long?, val pages: Int,
) {
    fun append(page: ChannelApplicationPage) = ChannelApplicationPage(
        (rows + page.rows).distinctBy { it.getString("id") }, page.next,
        listOfNotNull(refreshAt, page.refreshAt).minOrNull(), pages + page.pages,
    )
}

private suspend fun loadChannelApplicationPages(cursor: String?, count: Int, fetch: suspend (String?) -> JSONObject): ChannelApplicationPage {
    var page = ChannelApplicationPage(emptyList(), cursor, null, 0)
    repeat(count) {
        val before = page.next
        val result = fetch(before)
        currentCoroutineContext().ensureActive()
        page = page.append(ChannelApplicationPage(result.rows("applications"),
            result.stringOrNull("nextCursor")?.takeUnless { it == before },
            result.optLong("nextRefreshAt").takeIf { it > 0L }, 1))
        if (page.next == null) return page
    }
    return page
}

private fun applicationRefreshInterval(refreshAt: Long?): Long =
    refreshAt?.minus(System.currentTimeMillis())?.takeIf { it > 0L }?.coerceIn(500L, 15_000L) ?: 15_000L

internal fun inviteExpired(value: String) = runCatching { Instant.parse(value) <= Instant.now() }.getOrDefault(false)

@Composable
internal fun rememberInviteExpired(value: String): Boolean {
    var expired by remember(value) { mutableStateOf(inviteExpired(value)) }
    LaunchedEffect(value) {
        val end = runCatching { Instant.parse(value) }.getOrNull() ?: return@LaunchedEffect
        while (!expired) {
            delay((end.toEpochMilli() - System.currentTimeMillis()).coerceIn(1, 60_000))
            expired = inviteExpired(value)
        }
    }
    return expired
}

private fun JSONObject.channelGeneration(uid: String): Long =
    optJSONObject("channelMemberGenerations")?.optLong("user:$uid", -1L)?.takeIf { it >= 0L }
        ?: if (rowsAreMember(uid)) 1L else 0L

private fun JSONObject.rowsAreMember(uid: String) = uid in optJSONArray("members")?.strings().orEmpty()

@Composable
internal fun DutyChoices(options: List<String>, duties: List<String>, onChange: (List<String>) -> Unit, allowed: (String) -> Boolean = { true }) {
    options.forEach { duty ->
        Row(verticalAlignment = Alignment.CenterVertically) {
            Checkbox(duty in duties,
                onCheckedChange = { onChange(if (it) duties + duty else duties - duty) }, enabled = allowed(duty))
            Text(stringResource(dutyLabel(duty)))
        }
    }
}

@Composable
private fun ChannelOption(@StringRes label: Int, selected: String, options: List<Pair<String, Int>>, enabled: Boolean = true, onChange: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Text(stringResource(label), style = MaterialTheme.typography.labelLarge)
    androidx.compose.foundation.layout.Box {
        TextButton(enabled = enabled, onClick = { expanded = true }) { Text(stringResource(options.first { it.first == selected }.second)) }
        DropdownMenu(expanded && enabled, onDismissRequest = { expanded = false }) {
            options.forEach { (key, title) ->
                DropdownMenuItem(text = { Text(stringResource(title)) }, onClick = { expanded = false; onChange(key) })
            }
        }
    }
}

@Composable
internal fun InviteOptionsForm(name: String, uses: String, ttl: Int, changeName: (String) -> Unit, changeUses: (String) -> Unit, changeTtl: (Int) -> Unit,
    enabled: Boolean = true) {
    OutlinedTextField(name, { changeName(it.take(80)) }, enabled = enabled, label = { Text(stringResource(R.string.teams_settings_invite_name)) },
        singleLine = true, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(uses, { changeUses(it.take(2)) }, label = { Text(stringResource(R.string.teams_uses)) },
        enabled = enabled, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true, modifier = Modifier.fillMaxWidth())
    ChannelOption(R.string.teams_expiry, ttl.toString(), listOf("3600" to R.string.teams_hour, "86400" to R.string.teams_day, "604800" to R.string.teams_week), enabled) {
        changeTtl(it.toInt())
    }
}

@Composable
internal fun ShareInvitation(url: String, expiresAt: String, name: String, allowed: () -> Boolean = { true }) {
    val context = LocalContext.current
    val title = stringResource(R.string.teams_invite_share)
    val copyLabel = stringResource(R.string.teams_copy)
    val copy = rememberCopyToClipboard(title)
    Row {
        TextButton(modifier = Modifier.semantics { contentDescription = "$copyLabel, $name" },
            onClick = { if (allowed() && !inviteExpired(expiresAt)) copy(url) }) { Text(copyLabel) }
        TextButton(modifier = Modifier.semantics { contentDescription = "$title, $name" }, onClick = {
            if (allowed() && !inviteExpired(expiresAt)) {
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url), title))
            }
        }) {
            Text(title)
        }
    }
}

@Composable
internal fun TeamChannelDirectory(model: TeamsViewModel, team: TeamSummary, open: (String, Long?) -> Unit, lease: () -> (() -> Boolean)) {
    key(team.id, team.generation) { TeamChannelDirectoryContent(model, team, open, lease) }
}

@Composable
private fun TeamChannelDirectoryContent(model: TeamsViewModel, team: TeamSummary, open: (String, Long?) -> Unit, lease: () -> (() -> Boolean)) {
    val scope = rememberCoroutineScope()
    var channels by remember { mutableStateOf(emptyList<JSONObject>()) }
    var applicationPage by remember { mutableStateOf<ChannelApplicationPage?>(null) }
    val applications = applicationPage?.rows.orEmpty()
    var error by remember { mutableStateOf<Int?>(null) }
    var busy by remember { mutableStateOf(false) }
    var nextChannelId by remember { mutableStateOf<String?>(null) }
    var applicationsBusy by remember { mutableStateOf(false) }
    var applicationError by remember { mutableStateOf<Int?>(null) }
    val attempts = remember { mutableMapOf<Pair<String, Long>, String>() }
    val applicationByChannel = remember(applications) { applications.asReversed().associateBy { it.optString("conversationId") } }
    val channelIds = remember(channels) { channels.mapTo(mutableSetOf()) { it.optString("id") } }
    suspend fun refresh() {
        val result = model.channel(team, "directory")
        currentCoroutineContext().ensureActive()
        channels = result.rows("channels")
        nextChannelId = result.stringOrNull("nextChannelId")
    }
    suspend fun loadApplications(cursor: String? = null) {
        if (applicationsBusy) return
        applicationsBusy = true
        applicationError = null
        try {
            val previous = applicationPage
            val pages = if (cursor == null) previous?.pages ?: 1 else 1
            val result = loadChannelApplicationPages(cursor, pages) { after ->
                model.channel(team, "myApplications", JSONObject().putOpt("cursor", after))
            }
            applicationPage = if (cursor == null || previous == null) result else previous.append(result)
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { applicationError = channelError(e) }
        finally { applicationsBusy = false }
    }
    suspend fun run(block: suspend () -> Unit) {
        if (busy) return
        busy = true; error = null
        try { block() } catch (e: CancellationException) { throw e } catch (e: Exception) { error = channelError(e) }
        finally { busy = false }
    }
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(Unit) { run { refresh() } }
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
            while (true) {
                loadApplications()
                delay(applicationRefreshInterval(applicationPage?.refreshAt))
            }
        }
    }
    LaunchedEffect(applicationPage?.refreshAt) {
        val expiry = applicationPage?.refreshAt ?: return@LaunchedEffect
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
            delay((expiry - System.currentTimeMillis()).coerceAtLeast(500L))
            loadApplications()
        }
    }
    Text(stringResource(R.string.teams_settings_channel_directory), style = MaterialTheme.typography.titleMedium)
    TextButton(enabled = !busy && !applicationsBusy, onClick = {
        scope.launch { run { refresh() } }
        scope.launch { loadApplications() }
    }) { Text(stringResource(R.string.teams_settings_refresh)) }
    error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
    channels.forEach { row ->
        val id = row.getString("id")
        val application = applicationByChannel[id]
        val observedAdmission = application?.takeIf { it.optLong("channelApplicationRevision", -1L) >= row.optLong("applicationRevision") }
            ?.stringOrNull("directoryAdmission") ?: row.optString("admission")
        val savedStatus = application?.optString("status")
        val status = if (savedStatus == "pending" && observedAdmission == "direct") "invalid" else savedStatus
        val joined = row.optBoolean("joined") || status == "joined"
        val generation = if (row.optBoolean("joined")) row.optLong("channelGeneration") else application?.optLong("channelGeneration") ?: 0L
        Column(Modifier.padding(vertical = 6.dp)) {
            Text(row.getString("title"), style = MaterialTheme.typography.titleSmall)
            row.optString("description").takeIf { it.isNotEmpty() }?.let { Text(it) }
            if (!joined && status != null && status != "joined") Text(stringResource(applicationStatus(status)))
            TextButton(enabled = !busy && (joined || status != "pending"), onClick = {
                if (joined) open(id, generation.takeIf { it > 0L }) else {
                    val isCurrent = lease()
                    scope.launch {
                        run {
                            val channelEpoch = row.optLong("channelGeneration")
                            val key = id to channelEpoch
                            val requestId = attempts.getOrPut(key) { UUID.randomUUID().toString() }
                            val result = try {
                                model.channel(team, "join", JSONObject().put("conversationId", id).put("requestId", requestId)
                                    .put("channelGeneration", channelEpoch))
                            } catch (error: TeamMessageFailure) {
                                if (error.code == "STALE_CHANNEL_MEMBERSHIP") {
                                    attempts.remove(key)
                                    if (isCurrent()) refresh()
                                }
                                throw error
                            }
                            currentCoroutineContext().ensureActive()
                            attempts.remove(key)
                            if (!isCurrent()) return@run
                            if (result.optString("status") == "joined") {
                                open(id, result.optLong("channelGeneration").takeIf { it > 0L })
                            } else { refresh(); loadApplications() }
                        }
                    }
                }
            }) {
                Text(stringResource(if (joined) R.string.teams_settings_open_channel else if (observedAdmission == "approval") R.string.teams_settings_request_channel else R.string.teams_settings_channel_join))
            }
        }
    }
    nextChannelId?.let { cursor ->
        TextButton(enabled = !busy, onClick = {
            scope.launch { run {
                val page = model.channel(team, "directory", JSONObject().put("afterChannelId", cursor))
                currentCoroutineContext().ensureActive()
                channels = (channels + page.rows("channels")).distinctBy { it.getString("id") }
                nextChannelId = page.stringOrNull("nextChannelId")?.takeUnless { it == cursor }
            } }
        }) { Text(stringResource(R.string.teams_live_load_more)) }
    }
    applicationError?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
    applications.filter { it.optString("conversationId") !in channelIds }.forEach { app ->
        Text(app.optString("title"))
        Text(stringResource(applicationStatus(app.optString("status"))))
        if (app.optString("status") == "joined") {
            TextButton(onClick = { open(app.getString("conversationId"), app.optLong("channelGeneration").takeIf { it > 0L }) }) {
                Text(stringResource(R.string.teams_settings_open_channel))
            }
        }
    }
    applicationPage?.next?.let { cursor ->
        TextButton(enabled = !applicationsBusy, onClick = { scope.launch { loadApplications(cursor) } }) {
            Text(stringResource(R.string.teams_live_load_more))
        }
    }
}

@Composable
private fun ChannelDutyRows(data: JSONObject, members: List<TeamMember>, uid: String, assign: Boolean, own: List<String>,
    busy: Boolean, save: (JSONObject) -> Unit) {
    var selectedUid by remember { mutableStateOf<String?>(null) }
    val grants = data.optJSONObject("grants")
    val roster = data.optJSONArray("members")?.strings().orEmpty().toSet()
    val eligible = members.filter { it.uid in roster && it.role != "owner" && (assign || it.uid != uid) }
    eligible.forEach { member ->
        TextButton(enabled = !busy, onClick = { selectedUid = member.uid }) { Text(member.displayName) }
    }
    eligible.firstOrNull { it.uid == selectedUid }?.let { member ->
        val grant = grants?.optJSONObject(member.uid)
        val revision = grant?.optLong("revision") ?: 0L
        val baseline = grant?.optJSONArray("duties")?.strings().orEmpty()
        val baselineDelegate = grant?.optBoolean("delegate") == true
        val targetGeneration = data.channelGeneration(member.uid)
        val actorGeneration = if (data.rowsAreMember(uid)) data.channelGeneration(uid) else 0L
        var duties by remember(member.uid, member.generation, targetGeneration, revision) { mutableStateOf(baseline) }
        var delegate by remember(member.uid, member.generation, targetGeneration, revision) { mutableStateOf(baselineDelegate) }
        AlertDialog(onDismissRequest = { selectedUid = null }, title = { Text(member.displayName) }, text = {
            Column {
                DutyChoices(channelDuties, duties, { duties = it }) { assign || it in own && it !in baseline }
                if (assign) Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(delegate, { delegate = it }); Text(stringResource(R.string.teams_settings_duty_delegate))
                }
            }
        }, confirmButton = {
            TextButton(enabled = !busy, onClick = {
                save(JSONObject().put("uid", member.uid).put("memberGeneration", member.generation)
                    .put("channelGeneration", targetGeneration).put("actorChannelGeneration", actorGeneration)
                    .put("expectedDutyRevision", revision).put("duties", JSONArray(duties)).put("delegate", delegate))
                selectedUid = null
            }) { Text(stringResource(R.string.common_save)) }
        }, dismissButton = {
            TextButton(onClick = { selectedUid = null }) { Text(stringResource(R.string.common_cancel)) }
        })
    }
}

@Composable
internal fun TeamChannelAssignmentSheet(model: TeamsViewModel, team: TeamSummary, uid: String, members: List<TeamMember>, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var channels by remember { mutableStateOf(emptyList<JSONObject>()) }
    var channel by remember { mutableStateOf<JSONObject?>(null) }
    var data by remember { mutableStateOf<JSONObject?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<Int?>(null) }
    var nextChannelId by remember { mutableStateOf<String?>(null) }
    fun run(block: suspend () -> Unit) = scope.launch {
        busy = true; error = null
        try { block() } catch (e: CancellationException) { throw e } catch (e: Exception) { error = channelError(e) }
        finally { busy = false }
    }
    suspend fun load(cursor: String? = null) {
        val result = model.channel(team, "list", JSONObject().apply { if (cursor != null) put("afterChannelId", cursor) })
        currentCoroutineContext().ensureActive()
        channels = ((if (cursor == null) emptyList() else channels) + result.rows("channels")).distinctBy { it.getString("id") }
        nextChannelId = result.stringOrNull("nextChannelId")?.takeUnless { it == cursor }
    }
    LaunchedEffect(team.id, team.generation) { run { load() } }
    TeamsSheet(stringResource(R.string.teams_settings_duty_assign_channel), close) {
        error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
        val current = channel
        if (current == null) {
            channels.forEach { row ->
            TextButton(enabled = !busy, onClick = {
                run {
                    data = model.channel(team, "get", JSONObject().put("conversationId", row.getString("id")))
                    channel = row
                }
            }) { Text(row.getString("title")) }
            }
            nextChannelId?.let { cursor ->
                TextButton(enabled = !busy, onClick = { run { load(cursor) } }) { Text(stringResource(R.string.teams_live_load_more)) }
            }
        } else {
            Text(current.getString("title"), style = MaterialTheme.typography.titleMedium)
            TextButton(onClick = { channel = null; data = null }) { Text(stringResource(R.string.remote_back)) }
            data?.let { row -> ChannelDutyRows(row, members, uid, assign = true, own = emptyList(), busy = busy) { input ->
                run {
                    val id = current.getString("id")
                    try { model.channel(team, "duties", input.put("conversationId", id)) }
                    finally { data = model.channel(team, "get", JSONObject().put("conversationId", id)) }
                }
            }
                if (row.optBoolean("canArchive")) {
                    var confirmArchive by remember { mutableStateOf(false) }
                    TextButton(enabled = !busy, onClick = { confirmArchive = true }) { Text(stringResource(R.string.teams_settings_channel_archive)) }
                    if (confirmArchive) AlertDialog(onDismissRequest = { confirmArchive = false },
                        title = { Text(current.getString("title")) },
                        text = { Text(stringResource(R.string.teams_settings_channel_archive_body)) },
                        confirmButton = { TextButton(onClick = {
                            confirmArchive = false
                            run {
                                model.channel(team, "archive", JSONObject().put("conversationId", current.getString("id")))
                                channel = null; data = null
                                load()
                            }
                        }) { Text(stringResource(R.string.teams_settings_channel_archive)) } },
                        dismissButton = { TextButton(onClick = { confirmArchive = false }) { Text(stringResource(R.string.common_cancel)) } })
                }
            }
        }
    }
}

@Composable
internal fun ChannelManagementSheet(model: TeamsViewModel, team: TeamSummary, conversation: TeamMessageConversation, uid: String,
    members: List<TeamMember>, bots: List<TeamBotCard>, close: () -> Unit) {
    val grant = conversation.channelGrant(team, uid)
    val assign = team.hasDuty("assignChannelDuties")
    TeamsSheet(stringResource(R.string.teams_settings_manage_channel), close) {
        key(team.id, team.generation, conversation.id, uid, conversation.channelGeneration("user:$uid"), grant, assign) {
            ChannelManagementFields(model, team, conversation, uid, members, bots, grant, assign)
        }
    }
}

private data class ChannelProfileFields(val title: String, val description: String)
private data class ChannelAccessFields(val visibility: String, val admission: String)

private data class ChannelDraft<T>(val baseline: T, val values: T)

private fun <T> draftChange(draft: ChannelDraft<T>?, current: T, updated: T): ChannelDraft<T>? {
    val baseline = draft?.baseline ?: current
    return if (baseline == updated) null else ChannelDraft(baseline, updated)
}

private data class InvitePayload(val name: String, val uses: Int, val ttl: Int) {
    companion object {
        fun validated(name: String, uses: String, ttl: Int): InvitePayload? {
            val label = name.trim()
            val limit = uses.toIntOrNull() ?: return null
            if (label.length !in 1..80 || limit !in 1..50 || ttl !in 3600..604800) return null
            return InvitePayload(label, limit, ttl)
        }
    }
}

@Composable
private fun ChannelManagementFields(model: TeamsViewModel, team: TeamSummary, conversation: TeamMessageConversation, uid: String,
    members: List<TeamMember>, bots: List<TeamBotCard>, grant: ChannelDutyGrant?, assign: Boolean) {
    val scope = rememberCoroutineScope()
    val duties = grant?.duties.orEmpty()
    val canAppoint = assign || grant?.delegate == true
    val needsDetails = canAppoint || duties.any { it != "approveMembers" && it != "manageBots" }
    val id = conversation.id
    var details by remember { mutableStateOf<JSONObject?>(null) }
    var requestPage by remember { mutableStateOf<ChannelApplicationPage?>(null) }
    val requests = requestPage?.rows
    val nextRequestCursor = requestPage?.next
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<Int?>(null) }
    var profileDraft by remember { mutableStateOf<ChannelDraft<ChannelProfileFields>?>(null) }
    var accessDraft by remember { mutableStateOf<ChannelDraft<ChannelAccessFields>?>(null) }
    var postingDraft by remember { mutableStateOf<ChannelDraft<ChannelPostingRule>?>(null) }
    var name by remember { mutableStateOf("") }
    var uses by remember { mutableStateOf("10") }
    var ttl by remember { mutableStateOf(86400) }
    var inviteAttempt by remember { mutableStateOf<Pair<InvitePayload, String>?>(null) }
    var inviteRows by remember { mutableStateOf(emptyList<JSONObject>()) }
    var nextInviteId by remember { mutableStateOf<String?>(null) }
    var confirmation by remember { mutableStateOf<Pair<Int, () -> Unit>?>(null) }
    suspend fun request(op: String, fields: JSONObject = JSONObject()) = model.channel(team, op, fields.put("conversationId", id))
    suspend fun loadDetails() {
        val result = request("get")
        currentCoroutineContext().ensureActive()
        details = result.takeIf { it.optJSONObject("channel") != null }
        if ("manageInvites" in duties) {
            inviteRows = result.rows("invites")
            nextInviteId = result.stringOrNull("nextInviteId")
        }
    }
    suspend fun loadApplications(cursor: String? = null) {
        val previous = requestPage
        val pages = if (cursor == null) previous?.pages ?: 1 else 1
        val result = loadChannelApplicationPages(cursor, pages) { after ->
            request("applications", JSONObject().putOpt("cursor", after))
        }
        requestPage = if (cursor == null || previous == null) result else previous.append(result)
    }
    suspend fun run(block: suspend () -> Unit) {
        if (busy) return
        busy = true; error = null
        try { block() } catch (e: CancellationException) { throw e } catch (e: Exception) {
            if ((e as? TeamMessageFailure)?.code in setOf("STALE_CHANNEL_MEMBERSHIP", "DUTIES_CHANGED") && needsDetails) {
                try { loadDetails() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { }
            }
            error = channelError(e)
        }
        finally { busy = false }
    }
    fun send(op: String, values: JSONObject, reload: Boolean = false, saved: () -> Unit = {}) = scope.launch {
        run {
            val result = request(op, values)
            currentCoroutineContext().ensureActive()
            if (result.rows("blockedBy").isNotEmpty()) {
                error = R.string.teams_settings_channel_bot_dependency
            } else {
                saved()
                if (reload && needsDetails) loadDetails()
                if (op == "decide") loadApplications()
            }
        }
    }
    LaunchedEffect(Unit) {
        run {
            coroutineScope {
                if (needsDetails) launch { loadDetails() }
            }
        }
    }
    val inviteRevision = conversation.inviteRevision
    val applicationRevision = conversation.applicationRevision
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(inviteRevision, applicationRevision, lifecycle) {
        if ("approveMembers" !in duties) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
            while (true) {
                snapshotFlow { busy }.first { !it }
                run { loadApplications() }
                delay(applicationRefreshInterval(requestPage?.refreshAt))
            }
        }
    }
    LaunchedEffect(requestPage?.refreshAt) {
        val expiry = requestPage?.refreshAt ?: return@LaunchedEffect
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
            delay((expiry - System.currentTimeMillis()).coerceAtLeast(500L))
            snapshotFlow { busy }.first { !it }
            run { loadApplications() }
        }
    }
    LaunchedEffect(inviteRevision) {
        if ("manageInvites" !in duties || details == null || details?.optLong("inviteRevision") == inviteRevision) return@LaunchedEffect
        snapshotFlow { busy }.first { !it }
        if (details?.optLong("inviteRevision") != inviteRevision) run { loadDetails() }
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
        if (needsDetails && details == null) {
            if (busy) Text(stringResource(R.string.teams_loading))
            else TextButton(onClick = { scope.launch { run { loadDetails() } } }) { Text(stringResource(R.string.common_retry)) }
        }
        val channel = details?.optJSONObject("channel")
        if ("editProfile" in duties) {
            Text(stringResource(R.string.teams_settings_duty_profile), style = MaterialTheme.typography.titleMedium)
            if (channel != null) {
                val current = ChannelProfileFields(channel.optString("title"), channel.optString("description"))
                val profile = profileDraft?.values ?: current
                val baseline = profileDraft?.baseline ?: current
                val changes = JSONObject()
                if (profile.title.trim() != baseline.title) changes.put("title", profile.title.trim())
                if (profile.description.trim() != baseline.description) changes.put("description", profile.description.trim())
                OutlinedTextField(profile.title, { profileDraft = draftChange(profileDraft, current, profile.copy(title = it.take(120))) },
                    enabled = !busy, label = { Text(stringResource(R.string.teams_settings_channel_name)) }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(profile.description, { profileDraft = draftChange(profileDraft, current, profile.copy(description = it.take(1000))) },
                    enabled = !busy, label = { Text(stringResource(R.string.teams_settings_channel_description)) }, modifier = Modifier.fillMaxWidth())
                Button(enabled = !busy && profile.title.isNotBlank() && changes.length() > 0,
                    onClick = { send("profile", changes, reload = true) { profileDraft = null } }) { Text(stringResource(R.string.common_save)) }
            }
        }
        if ("manageMembers" in duties) {
            HorizontalDivider()
            Text(stringResource(R.string.teams_members), style = MaterialTheme.typography.titleMedium)
            val memberIds = details?.optJSONArray("members")?.strings().orEmpty().toSet()
            val grants = details?.optJSONObject("grants")
            members.filter { it.uid in memberIds }.forEach { member ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(member.displayName, Modifier.weight(1f))
                    val grant = grants?.optJSONObject(member.uid)
                    val protected = grant?.optBoolean("delegate") == true || grant?.optJSONArray("duties")?.length()?.let { it > 0 } == true
                    if (member.uid != uid && member.role != "owner" && (team.role == "owner" || !protected)) {
                        TextButton(enabled = !busy, onClick = {
                            val target = details?.channelGeneration(member.uid) ?: return@TextButton
                            val actor = conversation.channelGeneration("user:$uid")
                            confirmation = R.string.teams_remove to {
                                send("remove", JSONObject().put("uid", member.uid).put("channelGeneration", target)
                                    .put("actorChannelGeneration", actor), true)
                            }
                        }) { Text(stringResource(R.string.teams_remove)) }
                    }
                }
            }
        }
        details?.takeIf { canAppoint && (it.optBoolean("assign") || it.optBoolean("delegate")) }?.let { data ->
            HorizontalDivider()
            Text(stringResource(R.string.teams_settings_edit_duties), style = MaterialTheme.typography.titleMedium)
            ChannelDutyRows(data, members, uid, assign, duties, busy) { send("duties", it, true) }
        }
        if ("manageAccess" in duties) {
            HorizontalDivider()
            Text(stringResource(R.string.teams_settings_duty_access), style = MaterialTheme.typography.titleMedium)
            if (channel != null) {
                val current = ChannelAccessFields(channel.getString("visibility"), channel.getString("admission"))
                val access = accessDraft?.values ?: current
                val baseline = accessDraft?.baseline ?: current
                val changes = JSONObject()
                if (access.visibility != baseline.visibility) changes.put("visibility", access.visibility)
                if (access.admission != baseline.admission) changes.put("admission", access.admission)
                ChannelOption(R.string.teams_settings_channel_visibility, access.visibility,
                    listOf("directory" to R.string.teams_settings_channel_directory, "invite" to R.string.teams_settings_channel_invite_only), enabled = !busy) {
                    if (!busy) accessDraft = draftChange(accessDraft, current, access.copy(visibility = it))
                }
                ChannelOption(R.string.teams_settings_channel_admission, access.admission,
                    listOf("direct" to R.string.teams_settings_channel_join_direct, "approval" to R.string.teams_settings_channel_join_approval), enabled = !busy) {
                    if (!busy) accessDraft = draftChange(accessDraft, current, access.copy(admission = it))
                }
                Button(enabled = !busy && changes.length() > 0, onClick = { send("access", changes, reload = true) { accessDraft = null } }) {
                    Text(stringResource(R.string.common_save))
                }
            }
        }
        if ("approveMembers" in duties) {
            HorizontalDivider()
            Text(stringResource(R.string.teams_settings_duty_approve), style = MaterialTheme.typography.titleMedium)
            TextButton(enabled = !busy, onClick = { scope.launch { run { loadApplications() } } }) { Text(stringResource(R.string.teams_settings_refresh)) }
            if (requests?.isEmpty() == true && nextRequestCursor == null) Text(stringResource(R.string.teams_settings_no_applications))
            requests.orEmpty().forEach { row ->
                Text(row.getString("displayName"))
                row.stringOrNull("inviteName")?.let { Text(it) }
                Row {
                    listOf(true to R.string.teams_settings_approve, false to R.string.teams_settings_reject).forEach { (approve, label) ->
                        val action = stringResource(label)
                        val applicant = row.getString("displayName")
                        TextButton(enabled = !busy, modifier = Modifier.semantics { contentDescription = "$action, $applicant" }, onClick = {
                            send("decide", JSONObject().put("uid", row.getString("uid")).put("applicationId", row.getString("id"))
                                .put("approve", approve).put("actorChannelGeneration", conversation.channelGeneration("user:$uid")), true)
                        }) { Text(action) }
                    }
                }
            }
            nextRequestCursor?.let { cursor ->
                TextButton(enabled = !busy, onClick = { scope.launch { run { loadApplications(cursor) } } }) {
                    Text(stringResource(R.string.teams_live_load_more))
                }
            }
        }
        if ("manageInvites" in duties) {
            HorizontalDivider()
            Text(stringResource(R.string.teams_settings_channel_invite_links), style = MaterialTheme.typography.titleMedium)
            fun updateInvite(label: String, limit: String, duration: Int) {
                if (busy) return
                val next = InvitePayload.validated(label, limit, duration)
                if (inviteAttempt?.first != next) inviteAttempt = null
                name = label; uses = limit; ttl = duration
            }
            InviteOptionsForm(name, uses, ttl, { updateInvite(it, uses, ttl) }, { updateInvite(name, it, ttl) }, { updateInvite(name, uses, it) }, enabled = !busy)
            val payload = InvitePayload.validated(name, uses, ttl)
            Button(enabled = !busy && payload != null, onClick = {
                if (payload != null) {
                    val attempt = inviteAttempt?.takeIf { it.first == payload }
                        ?: (payload to UUID.randomUUID().toString()).also { inviteAttempt = it }
                    val fields = JSONObject().put("name", payload.name).put("requestId", attempt.second)
                        .put("maxUses", payload.uses).put("ttlSeconds", payload.ttl)
                    send("createInvite", fields, reload = true) { name = ""; inviteAttempt = null }
                }
            }) { Text(stringResource(R.string.teams_invite_create)) }
            inviteRows.forEach { row ->
                val inviteId = row.getString("id")
                val expiresAt = row.getString("expiresAt")
                val expired = rememberInviteExpired(expiresAt)
                val inviteName = row.getString("name")
                Text(inviteName, style = MaterialTheme.typography.titleSmall)
                Text("${row.getInt("uses")}/${row.getInt("maxUses")} · $expiresAt")
                when {
                    row.optBoolean("revoked") -> Text(stringResource(R.string.teams_revoked))
                    expired -> Text(stringResource(R.string.teams_settings_invite_expired))
                    else -> {
                        if (row.getInt("uses") < row.getInt("maxUses") && details?.optLong("inviteRevision") == inviteRevision) {
                            ShareInvitation(ChannelInviteIntent(team.id, id, row.getString("code")).url, expiresAt, inviteName) {
                                val current = inviteRows.firstOrNull { it.getString("id") == inviteId }
                                details?.optLong("inviteRevision") == inviteRevision && current?.optBoolean("revoked") == false
                            }
                        }
                        val revoke = stringResource(R.string.teams_revoke)
                        TextButton(enabled = !busy, modifier = Modifier.semantics { contentDescription = "$revoke, $inviteName" },
                            onClick = { confirmation = R.string.teams_settings_channel_invite_revoke_confirm to {
                            send("revokeInvite", JSONObject().put("inviteId", inviteId), reload = true) {
                                inviteRows = inviteRows.map {
                                    if (it.getString("id") == inviteId) JSONObject(it.toString()).put("revoked", true) else it
                                }
                            }
                        } }) { Text(revoke) }
                    }
                }
            }
            nextInviteId?.let { cursor ->
                TextButton(enabled = !busy, onClick = {
                    scope.launch {
                        run {
                            val result = request("listInvites", JSONObject().put("afterInviteId", cursor))
                            currentCoroutineContext().ensureActive()
                            val seen = inviteRows.mapTo(mutableSetOf()) { it.getString("id") }
                            inviteRows = inviteRows + result.rows("invites").filter { seen.add(it.getString("id")) }
                            nextInviteId = result.stringOrNull("nextInviteId")
                        }
                    }
                }) { Text(stringResource(R.string.teams_live_load_more)) }
            }
        }
        val postingData = channel?.optJSONObject("posting")
        if ("managePosting" in duties && postingData != null) {
            val current = ChannelPostingRule(postingData.getString("mode"), postingData.getString("senders"),
                postingData.optJSONArray("selected")?.strings().orEmpty(), postingData.getString("replies"))
            val posting = postingDraft?.values ?: current
            val baseline = postingDraft?.baseline ?: current
            val principals = remember(conversation.participants) { conversation.participants.toSet() }
            val selected = posting.selected.filter { it in principals }
            val changes = JSONObject()
            if (posting.mode != baseline.mode) changes.put("mode", posting.mode)
            if (posting.senders != baseline.senders) changes.put("senders", posting.senders)
            if (posting.replies != baseline.replies) changes.put("replies", posting.replies)
            if (posting.senders == "selected" && posting.selected != baseline.selected) changes.put("selected", JSONArray(selected))
            fun editPosting(next: ChannelPostingRule) {
                if (!busy) postingDraft = draftChange(postingDraft, current, next)
            }
            HorizontalDivider()
            Text(stringResource(R.string.teams_settings_channel_posting), style = MaterialTheme.typography.titleMedium)
            ChannelOption(R.string.teams_settings_channel_mode, posting.mode,
                listOf("chat" to R.string.drawer_tab_chat, "posts" to R.string.teams_settings_channel_posts), enabled = !busy) { editPosting(posting.copy(mode = it)) }
            ChannelOption(R.string.teams_settings_channel_send_permission, posting.senders,
                listOf("all" to R.string.teams_settings_channel_all_members, "selected" to R.string.teams_settings_channel_selected_members), enabled = !busy) { editPosting(posting.copy(senders = it)) }
            val memberNames = remember(members) { members.associate { "user:${it.uid}" to it.displayName } }
            val botNames = remember(bots) { bots.associate { "shared_bot:${it.sharedBotId}" to it.name } }
            if (posting.senders == "selected") conversation.participants.forEach { principal ->
                val display = memberNames[principal] ?: botNames[principal] ?: principal.substringAfter(':')
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(principal in selected, { editPosting(posting.copy(selected = if (it) selected + principal else selected - principal)) }, enabled = !busy)
                    Text(display)
                }
            }
            if (posting.mode == "posts") {
                ChannelOption(R.string.teams_settings_channel_reply_permission, posting.replies,
                    listOf("all" to R.string.teams_settings_channel_all_members, "authors" to R.string.teams_settings_channel_posters, "none" to R.string.teams_settings_channel_replies_closed),
                    enabled = !busy) { editPosting(posting.copy(replies = it)) }
            }
            Button(enabled = !busy && changes.length() > 0 && (posting.senders == "all" || selected.isNotEmpty()),
                onClick = { send("posting", JSONObject().put("posting", changes), reload = true) { postingDraft = null } }) { Text(stringResource(R.string.common_save)) }
        }
        val attached = bots.filter { "shared_bot:${it.sharedBotId}" in conversation.participants &&
            ("manageBots" in duties || it.maintainer.uid == uid && it.maintainer.generation == team.generation) }
        if (attached.isNotEmpty()) {
            HorizontalDivider()
            Text(stringResource(R.string.teams_settings_duty_bots), style = MaterialTheme.typography.titleMedium)
            attached.forEach { bot ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text(bot.name)
                    TextButton(enabled = !busy, onClick = { confirmation = R.string.teams_settings_channel_remove_bot to {
                        send("detachBot", JSONObject().put("botId", bot.sharedBotId))
                    } }) { Text(stringResource(R.string.teams_settings_channel_remove_bot)) }
                }
            }
        }
    }
    confirmation?.let { (label, action) ->
        ConfirmDialog(title = stringResource(label), body = "", confirm = stringResource(R.string.teams_settings_channel_confirm), destructive = true,
            onConfirm = { confirmation = null; action() }, onDismiss = { confirmation = null })
    }
}

internal data class ChannelInviteIntent(val team: String, val conversation: String, val code: String) {
    val url: String get() = "https://lingxios.net/open/team/join-channel?team=$team&conversation=$conversation&code=$code"
}

private data class ChannelInviteAttempt(val generation: Long, val requestId: String, val previousStatus: String)

@Composable
internal fun ChannelInviteSheet(invite: ChannelInviteIntent, model: TeamsViewModel, team: TeamSummary?,
    isCurrent: () -> Boolean, open: (String, Long?) -> Unit, close: () -> Unit,
    teamInvitePrefill: String = "", teamOffer: com.lingxi.code.friends.TeamOffer? = null,
    offerBusy: Boolean = false, offerError: String? = null, acceptOffer: () -> Unit = {}) {
    TeamsSheet(stringResource(R.string.teams_settings_channel_join), close) {
        key(invite, team?.generation) {
            ChannelInviteFields(invite, model, team, isCurrent, open, teamInvitePrefill, teamOffer, offerBusy, offerError, acceptOffer)
        }
    }
}

@Composable
private fun ChannelInviteFields(invite: ChannelInviteIntent, model: TeamsViewModel, team: TeamSummary?,
    isCurrent: () -> Boolean, open: (String, Long?) -> Unit, teamInvitePrefill: String, teamOffer: com.lingxi.code.friends.TeamOffer?,
    offerBusy: Boolean, offerError: String?, acceptOffer: () -> Unit) {
    val scope = rememberCoroutineScope()
    var attempt by remember { mutableStateOf<ChannelInviteAttempt?>(null) }
    var teamCode by remember(teamInvitePrefill) { mutableStateOf(teamInvitePrefill) }
    var teamAttempt by remember { mutableStateOf<Pair<String, String>?>(null) }
    var data by remember { mutableStateOf<JSONObject?>(null) }
    var status by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<Int?>(null) }
    var busy by remember { mutableStateOf(false) }
    suspend fun request(op: String, input: JSONObject = JSONObject()) = model.channel(requireNotNull(team), op,
        input.put("conversationId", invite.conversation).put("code", invite.code))
    suspend fun preview() {
        if (team == null) { data = null; return }
        val result = request("preview")
        currentCoroutineContext().ensureActive()
        if (isCurrent()) {
            data = result
            val nextStatus = result.optString("status")
            val previous = attempt
            if (previous != null && nextStatus in setOf("rejected", "invalid") && previous.previousStatus != nextStatus) attempt = null
            status = nextStatus
        }
    }
    suspend fun run(block: suspend () -> Unit) {
        if (busy || !isCurrent()) return
        busy = true; error = null
        try { block() } catch (e: CancellationException) { throw e } catch (e: Exception) {
            if (isCurrent()) {
                if ((e as? TeamMessageFailure)?.code == "STALE_CHANNEL_MEMBERSHIP") {
                    attempt = null
                    try { preview() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { }
                }
                if ((e as? TeamMessageFailure)?.code in setOf("CHANNEL_INVITE_INVALID", "CHANNEL_INVITE_EXPIRED", "CHANNEL_INVITE_REVOKED", "CHANNEL_INVITE_EXHAUSTED", "CHANNEL_UNAVAILABLE")) data = null
                error = channelError(e)
            }
        }
        finally { busy = false }
    }
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, team != null, status == "pending") {
        if (team == null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
            run { preview() }
            while (status == "pending" && isCurrent()) {
                val expiry = data?.optLong("nextRefreshAt")?.takeIf { it > 0L }
                delay(applicationRefreshInterval(expiry))
                snapshotFlow { busy }.first { !it }
                run { preview() }
            }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
        if (team == null) {
            Text(stringResource(R.string.teams_settings_channel_team_required))
            if (teamOffer != null) {
                val expired = rememberInviteExpired(Instant.ofEpochMilli(teamOffer.expiresAtMs).toString())
                Text(stringResource(R.string.teams_settings_channel_team_offer_fmt, teamOffer.teamName, teamOffer.fromName))
                offerError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Button(enabled = !busy && !offerBusy && !expired, onClick = acceptOffer) { Text(stringResource(R.string.teams_join_confirm)) }
            }
            val code = TeamInvitation.code(teamCode)
            OutlinedTextField(teamCode, { teamCode = it.take(200) }, singleLine = true,
                enabled = !busy && !offerBusy, label = { Text(stringResource(R.string.teams_invite_input)) }, modifier = Modifier.fillMaxWidth())
            Button(enabled = !busy && !offerBusy && code != null, onClick = {
                if (code != null) scope.launch { run {
                    val requestId = teamAttempt?.takeIf { it.first == code }?.second
                        ?: UUID.randomUUID().toString().also { teamAttempt = code to it }
                    model.joinTeamForChannel(invite.team, code, requestId)
                } }
            }) { Text(stringResource(R.string.teams_join_confirm)) }
        }
        data?.let { result ->
            val channel = result.optJSONObject("channel")
            val joined = result.optBoolean("joined")
            Text(channel?.optString("title").orEmpty(), style = MaterialTheme.typography.titleLarge)
            channel?.optString("description")?.takeIf { it.isNotEmpty() }?.let { Text(it) }
            if (status.isNotEmpty() && status != "joined") Text(stringResource(applicationStatus(status)))
            if (status != "pending") Button(enabled = !busy, onClick = {
                scope.launch {
                    run {
                        val generation = channel?.optLong("channelGeneration") ?: 0L
                        val response = if (joined) null else {
                            val requestId = attempt?.takeIf { it.generation == generation }?.requestId
                                ?: UUID.randomUUID().toString().also { attempt = ChannelInviteAttempt(generation, it, status) }
                            request("join", JSONObject().put("channelGeneration", generation).put("requestId", requestId))
                        }
                        val next = response?.getString("status") ?: "joined"
                        currentCoroutineContext().ensureActive()
                        attempt = null
                        if (isCurrent()) {
                            status = next
                            if (next == "joined") open(invite.conversation, (response?.optLong("channelGeneration") ?: generation).takeIf { it > 0L })
                        }
                    }
                }
            }) {
                Text(stringResource(if (joined) R.string.teams_settings_open_channel else if (channel?.optString("admission") == "approval") R.string.teams_settings_request_channel else R.string.teams_settings_channel_join))
            }
        }
        TextButton(enabled = !busy, onClick = {
            if (team != null) scope.launch { run { preview() } } else if (isCurrent()) model.refresh()
        }) { Text(stringResource(R.string.teams_settings_refresh)) }
    }
}

private data class TeamProfileFields(val name: String, val description: String, val avatar: String?, val version: Int)

@Composable
internal fun TeamNativeProfileForm(team: TeamSummary, profile: TeamProfile?, state: TeamsState, model: TeamsViewModel, close: () -> Unit) {
    val current = TeamProfileFields(team.name, profile?.description.orEmpty(), profile?.avatar, profile?.version ?: 0)
    var draft by remember(team.id, team.generation) { mutableStateOf<ChannelDraft<TeamProfileFields>?>(null) }
    var invalidImage by remember { mutableStateOf(false) }
    var preparing by remember { mutableStateOf(false) }
    var rejectedVersion by remember(team.id, team.generation) { mutableStateOf<Int?>(null) }
    val fields = draft?.values ?: current
    val baseline = draft?.baseline ?: current
    val changes = buildMap<String, Any> {
        if (fields.name.trim() != baseline.name) put("name", fields.name.trim())
        if (fields.description.trim() != baseline.description) put("description", fields.description.trim())
        if (fields.avatar != baseline.avatar) put("avatar", fields.avatar ?: JSONObject.NULL)
    }
    val conflict = changes.isNotEmpty() && (current.version != baseline.version || rejectedVersion == baseline.version)
    LaunchedEffect(state.error) {
        if (state.error == "TEAM_PROFILE_CHANGED") {
            rejectedVersion = baseline.version
            model.refresh()
        }
    }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val choose = androidx.activity.compose.rememberLauncherForActivityResult(androidx.activity.result.contract.ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) scope.launch {
            invalidImage = false
            preparing = true
            try {
                val thumbnail = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val bytes = context.contentResolver.openInputStream(uri)?.use { input ->
                        input.readNBytes(20 * 1024 * 1024 + 1)
                    } ?: error("Image unavailable")
                    require(bytes.size <= 20 * 1024 * 1024)
                    val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                    require(bounds.outWidth > 0 && bounds.outHeight > 0)
                    var sample = 1
                    while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1024) sample *= 2
                    val options = android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }
                    val image = requireNotNull(android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options))
                    val side = minOf(image.width, image.height)
                    val crop = android.graphics.Bitmap.createBitmap(image, (image.width - side) / 2, (image.height - side) / 2, side, side)
                    val output = java.io.ByteArrayOutputStream()
                    android.graphics.Bitmap.createScaledBitmap(crop, 96, 96, true).compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output)
                    android.util.Base64.encodeToString(output.toByteArray(), android.util.Base64.NO_WRAP)
                }
                val latest = draft?.values ?: current
                draft = draftChange(draft, current, latest.copy(avatar = thumbnail))
            } catch (e: CancellationException) { throw e } catch (_: Exception) { invalidImage = true }
            finally { preparing = false }
        }
    }
    TeamsSheet(stringResource(R.string.teams_settings_duty_profile), close) {
        state.error?.takeUnless { it == "TEAM_PROFILE_CHANGED" }?.let { Text(stringResource(teamsErrorRes(it)), color = MaterialTheme.colorScheme.error) }
        OutlinedTextField(fields.name, { draft = draftChange(draft, current, fields.copy(name = it.take(80))) },
            enabled = !state.busy, label = { Text(stringResource(R.string.teams_name)) }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(fields.description, { draft = draftChange(draft, current, fields.copy(description = it.take(1000))) },
            enabled = !state.busy, label = { Text(stringResource(R.string.teams_settings_channel_description)) }, modifier = Modifier.fillMaxWidth())
        TextButton(enabled = !state.busy && !preparing, onClick = { choose.launch("image/*") }) {
            Text(stringResource(R.string.teams_settings_team_avatar_choose))
        }
        if (fields.avatar != null) TextButton(enabled = !state.busy && !preparing, onClick = {
            draft = draftChange(draft, current, fields.copy(avatar = null))
        }) { Text(stringResource(R.string.teams_settings_team_avatar_remove)) }
        if (invalidImage) Text(stringResource(R.string.teams_settings_team_avatar_invalid), color = MaterialTheme.colorScheme.error)
        if (conflict) TextButton(enabled = !state.loading && !preparing, onClick = {
            if (current.version == baseline.version) {
                model.refresh()
            } else {
                val rebased = current.copy(
                    name = if ("name" in changes) fields.name else current.name,
                    description = if ("description" in changes) fields.description else current.description,
                    avatar = if ("avatar" in changes) fields.avatar else current.avatar,
                )
                draft = draftChange(null, current, rebased)
            }
        }) { Text(stringResource(R.string.teams_settings_refresh)) }
        Button(enabled = !state.busy && !preparing && !conflict && changes.isNotEmpty() && fields.name.isNotBlank(), onClick = {
            model.execute(mapOf("action" to "updateProfile", "teamId" to team.id, "generation" to team.generation,
                "version" to baseline.version, "changes" to changes), close)
        }) { Text(stringResource(R.string.common_save)) }
    }
}
