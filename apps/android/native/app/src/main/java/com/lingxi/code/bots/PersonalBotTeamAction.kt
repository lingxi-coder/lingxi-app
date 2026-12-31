package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.project.ProjectStore
import com.lingxi.code.safety.SharingConsent
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.settings.SettingsRow
import com.lingxi.code.settings.SettingsStore
import com.lingxi.code.settings.findModelAvailability
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.LocalTabHost
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamMessageFailure
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun PersonalBotTeamAction(bot: PersonalBotRow) {
    var open by remember(bot.record.id) { mutableStateOf(false) }
    SettingsRow(stringResource(R.string.local_bot_team_action), icon = LXIconName.Users, onTap = { open = true })
    if (!open) return
    val auth = remember { FirebaseAuth.getInstance() }
    var user by remember { mutableStateOf(auth.currentUser) }
    DisposableEffect(auth) {
        val observer = FirebaseAuth.AuthStateListener { user = it.currentUser }
        auth.addAuthStateListener(observer)
        onDispose { auth.removeAuthStateListener(observer) }
    }
    key(user, bot.record.name, bot.profile.revision) {
        PersonalTeamDialog(user, bot) { open = false }
    }
}

internal enum class PublicationAction(val label: Int, val confirmation: Int) {
    Publish(R.string.local_bot_team_publish, R.string.local_bot_team_confirm_publish),
    Republish(R.string.local_bot_team_republish, R.string.local_bot_team_confirm_publish),
    Pause(R.string.local_bot_team_pause, R.string.local_bot_team_confirm_pause),
    Revoke(R.string.local_bot_team_revoke, R.string.local_bot_team_confirm_revoke),
}

@Composable
private fun PersonalTeamDialog(user: FirebaseUser?, bot: PersonalBotRow, dismiss: () -> Unit) {
    val context = LocalContext.current
    val tabs = LocalTabHost.current
    val projects: ProjectStore = viewModel(key = "projects", factory = ProjectStore.factory(context))
    val settings: SettingsStore = viewModel(factory = SettingsStore.factory(context))
    val accounts by settings.providerAccounts.state.collectAsStateWithLifecycle()
    val eligible = bot.profile.missingTeamResources.isEmpty() && qualifiedTeamModel(bot.profile.model) &&
        findModelAvailability(accounts.modelAvailability, bot.profile.model)?.hasEligibleAccounts == true
    val store = remember { PersonalTeamBindings.get(context) }
    val background by store.backgroundGrants.collectAsStateWithLifecycle()
    val consentRevision by SharingConsent.revision.collectAsStateWithLifecycle()
    val published by store.bindings.collectAsStateWithLifecycle()
    val api = remember(user) { user?.let(::PersonalTeamApi) }
    val scope = rememberCoroutineScope()
    var teams by remember { mutableStateOf<List<TeamSummary>?>(null) }
    var selected by remember { mutableStateOf<TeamSummary?>(null) }
    var directory by remember { mutableStateOf<TeamPublicationDirectory?>(null) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<Int?>(null) }
    var confirmation by remember { mutableStateOf<PublicationAction?>(null) }
    var enableBackground by remember { mutableStateOf<PersonalTeamBinding?>(null) }
    var draft by remember { mutableStateOf(PersonalTeamDraft()) }
    val scroll = rememberLazyListState()
    fun run(action: suspend PersonalTeamApi.() -> Unit) {
        if (api == null || busy) return
        busy = true
        message = null
        scope.launch {
            try {
                api.action()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                message = when ((failure as? TeamMessageFailure)?.code) {
                    "BOT_REVISION_CONFLICT", "INPUT_REVISION_CONFLICT", "STALE_MEMBERSHIP",
                    "MEMBERSHIP_REQUIRED", "MAINTAINER_REQUIRED", "CURRENT_RECIPIENT_REQUIRED" -> R.string.local_bot_team_conflict
                    else -> R.string.local_bot_team_error
                }
            } finally {
                busy = false
            }
        }
    }
    suspend fun PersonalTeamApi.load(team: TeamSummary) {
        val loaded = this.directory(store, team, bot.record.id)
        directory = loaded
        draft = loaded.initialDraft()
        scroll.scrollToItem(0)
    }
    fun refresh() = run {
        val team = selected
        if (team == null) {
            teams = this.teams().also { rows -> require(rows.mapTo(hashSetOf()) { it.id }.size == rows.size) }
        } else load(team)
    }
    fun back() {
        if (busy) return
        if (selected == null) dismiss() else {
            selected = null
            directory = null
            message = null
            scope.launch { scroll.scrollToItem(0) }
        }
    }
    LaunchedEffect(api) { refresh() }
    Dialog(onDismissRequest = ::back, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(modifier = Modifier.widthIn(max = 640.dp).fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().imePadding().testTag("bots.team")) {
                PageTopBar(selected?.name ?: stringResource(R.string.local_bot_team_title), ::back)
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                message?.let {
                    Text(stringResource(it), Modifier.padding(horizontal = 16.dp),
                        color = if (it == R.string.local_bot_team_saved) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error)
                }
                LazyColumn(state = scroll, contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (api == null) {
                        teamSection("sign-in") {
                            Text(stringResource(R.string.local_bot_team_sign_in))
                            TextButton(onClick = { dismiss(); tabs.openSettings(SettingsRoutes.ACCOUNT, AppTab.Bots) }) {
                                Text(stringResource(R.string.account_sign_in))
                            }
                        }
                    } else {
                        item("refresh") {
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text(if (selected == null) stringResource(R.string.local_bot_team_select) else bot.record.name,
                                    modifier = Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                                TextButton(onClick = ::refresh, enabled = !busy) { Text(stringResource(R.string.local_bot_team_retry)) }
                            }
                        }
                        if (selected == null) {
                            // The local off switch must also work when the directory is offline.
                            if (published.any { it.uid == api.user.uid && it.projectId == bot.record.id && it.deploymentId in background }) item("disable") {
                                TextButton(onClick = {
                                    scope.launch {
                                        try { store.disableBackground(api.user.uid, bot.record.id) }
                                        catch (cancelled: CancellationException) { throw cancelled }
                                        catch (_: Exception) { message = R.string.local_bot_team_error }
                                    }
                                }) { Text(stringResource(R.string.local_bot_background_disable)) }
                            }
                            if (teams?.isEmpty() == true) item("empty") { Text(stringResource(R.string.local_bot_team_no_teams)) }
                            items(teams.orEmpty(), key = { "team:${it.generation}:${it.id}" }) { team ->
                                TextButton(onClick = { selected = team; run { load(team) } }, enabled = !busy,
                                    modifier = Modifier.fillMaxWidth().testTag("bots.team." + team.id)) {
                                    Text(team.name, Modifier.fillMaxWidth())
                                }
                            }
                        } else directory?.let { current ->
                            val binding = current.previous?.binding
                            if (binding != null && binding in published && current.current?.state == "published") teamSection("background") {
                                val on = binding.deploymentId in background
                                val approved by produceState(!on, binding, background, consentRevision) {
                                    value = !on || withContext(Dispatchers.IO) {
                                        backgroundGrant(binding) == background[binding.deploymentId]
                                    }
                                }
                                val available = approved && eligible && binding.profileRevision == bot.profile.revision &&
                                    binding.model == bot.profile.model
                                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                    .toggleable(on, enabled = !busy && (on || available), role = Role.Switch) { value ->
                                        if (value) enableBackground = binding
                                        else run { store.background(binding, null) }
                                    }.testTag("bots.team.background"), verticalAlignment = Alignment.CenterVertically) {
                                    Text(stringResource(R.string.local_bot_background_enabled), Modifier.weight(1f))
                                    Switch(on, onCheckedChange = null, enabled = !busy && (on || available))
                                }
                                Text(stringResource(if (available) R.string.local_bot_background_hint
                                    else R.string.local_bot_background_unavailable), style = MaterialTheme.typography.bodySmall)
                            }
                            teamPublicationForm(bot, current, draft, eligible, !busy, { draft = it }, { confirmation = it })
                        }
                    }
                }
            }
        }
    }
    enableBackground?.let { binding ->
        AlertDialog(
            onDismissRequest = { enableBackground = null },
            title = { Text(stringResource(R.string.local_bot_background_confirm)) },
            text = { Text(listOfNotNull(selected?.name, bot.record.name, binding.model,
                stringResource(R.string.local_bot_background_hint)).joinToString("\n")) },
            dismissButton = { TextButton(onClick = { enableBackground = null }) { Text(stringResource(R.string.common_cancel)) } },
            confirmButton = {
                TextButton(enabled = !busy && eligible && binding in published, onClick = {
                    enableBackground = null
                    if (!SharingConsent.admit()) return@TextButton
                    run {
                        if (this.user.uid != binding.uid || binding.profileRevision != bot.profile.revision ||
                            projects.state.value.projects.singleOrNull { it.record.id == binding.projectId }?.record?.personalBot != bot.profile) {
                            throw TeamMessageFailure("BOT_REVISION_CONFLICT")
                        }
                        try {
                            PersonalTeamBackground.enable(context.applicationContext, binding)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            message = R.string.local_bot_background_unavailable
                        }
                    }
                }) { Text(stringResource(R.string.common_ok)) }
            },
        )
    }
    val action = confirmation ?: return
    val current = directory ?: return
    val publishing = action == PublicationAction.Publish || action == PublicationAction.Republish
    var consent by remember(action) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = { confirmation = null },
        title = { Text(current.team.name + " · " + bot.record.name) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(action.confirmation))
                if (publishing) {
                    Text(bot.profile.model, style = MaterialTheme.typography.bodySmall)
                    TeamCheck(stringResource(R.string.local_bot_team_consent), consent, true) { consent = it }
                }
            }
        },
        dismissButton = { TextButton(onClick = { confirmation = null }) { Text(stringResource(R.string.common_cancel)) } },
        confirmButton = {
            TextButton(enabled = !publishing || consent && eligible, modifier = Modifier.testTag("bots.team.confirm"), onClick = {
                confirmation = null
                if (publishing && !SharingConsent.admit()) return@TextButton
                run {
                    if (publishing) {
                        publish(store, bot, current, draft) {
                            val state = projects.state.value
                            val record = state.projects.singleOrNull { it.record.id == bot.record.id }?.record
                            !state.storageUnavailable && record?.name == bot.record.name && record.personalBot == bot.profile &&
                                findModelAvailability(settings.providerAccounts.state.value.modelAvailability, bot.profile.model)
                                    ?.hasEligibleAccounts == true
                        }
                    } else stop(store, bot, current, action == PublicationAction.Revoke)
                    directory = null
                    load(current.team)
                    message = R.string.local_bot_team_saved
                }
            }) { Text(stringResource(action.label)) }
        },
    )
}

private fun LazyListScope.teamSection(key: String, content: @Composable ColumnScope.() -> Unit) {
    item(key) { Column(verticalArrangement = Arrangement.spacedBy(10.dp), content = content) }
}

internal fun TeamSummary.memberKey(member: TeamMember) =
    "member:$id:$generation:${member.generation}:${member.uid}"

internal fun TeamSummary.peerKey(direction: String, bot: TeamBotCard) =
    "$direction:$id:$generation:${bot.sharedBotId}:${bot.revision}:${bot.maintainer.generation}:${bot.maintainer.uid}"

internal fun LazyListScope.teamPublicationForm(
    bot: PersonalBotRow, directory: TeamPublicationDirectory, draft: PersonalTeamDraft, eligible: Boolean,
    enabled: Boolean, update: (PersonalTeamDraft) -> Unit, confirm: (PublicationAction) -> Unit,
) {
    val current = directory.current
    val status = when {
        current == null -> R.string.local_bot_team_new
        current.state == "paused" -> R.string.local_bot_team_paused
        !current.ready -> R.string.local_bot_team_offline
        else -> R.string.local_bot_team_published
    }
    teamSection("status") {
        Text(stringResource(status))
        if (current != null) {
            Row {
                if (current.state == "published") TextButton(enabled = enabled, onClick = { confirm(PublicationAction.Pause) }) {
                    Text(stringResource(R.string.local_bot_team_pause))
                }
                TextButton(enabled = enabled, onClick = { confirm(PublicationAction.Revoke) }) {
                    Text(stringResource(R.string.local_bot_team_revoke), color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
    val required = bot.profile.missingTeamResources
    if (required.isNotEmpty()) {
        teamSection("required") {
            Text(stringResource(R.string.local_bot_team_required_resources))
            Text(required.joinToString(", "), style = MaterialTheme.typography.bodySmall)
        }
        return
    }
    if (!directory.editable || !eligible) {
        teamSection("ineligible") {
            Text(stringResource(if (!directory.editable) R.string.local_bot_team_other_host else R.string.local_bot_team_model_required))
        }
        return
    }
    teamSection("audience") {
        if (bot.profile.description.isNotBlank()) Text(bot.profile.description)
        Text(stringResource(R.string.local_bot_team_privacy), style = MaterialTheme.typography.bodyMedium)
        OutlinedTextField(draft.role, { if (it.length <= 12000) update(draft.copy(role = it)) },
            modifier = Modifier.fillMaxWidth().testTag("bots.team.role"), minLines = 3, maxLines = 10, enabled = enabled,
            colors = lingxiOutlinedColors(), label = { Text(stringResource(R.string.local_bot_team_role)) },
            placeholder = { Text(stringResource(R.string.local_bot_team_role_hint)) })
        TeamHeading(R.string.local_bot_team_audience)
        TeamChoice(R.string.local_bot_team_everyone, draft.allMembers, enabled) { update(draft.copy(allMembers = true)) }
        TeamChoice(R.string.local_bot_team_listed, !draft.allMembers, enabled) { update(draft.copy(allMembers = false)) }
    }
    if (!draft.allMembers) items(directory.members, key = { directory.team.memberKey(it) }, contentType = { "member" }) { member ->
        val ref = TeamMemberRef(member.uid, member.generation)
        val checked = ref in draft.members
        TeamCheck(member.displayName.ifBlank { member.uid }, checked, enabled && (checked || draft.members.size < 200)) {
            update(draft.copy(members = if (it) draft.members + ref else draft.members - ref))
        }
    }
    teamSection("accept") {
        TeamHeading(R.string.local_bot_team_accept)
        listOf("none" to R.string.local_bot_team_none, "team_bots" to R.string.local_bot_team_all_bots,
            "listed" to R.string.local_bot_team_listed_bots).forEach { (mode, id) ->
            TeamChoice(id, draft.accept == mode, enabled) { update(draft.copy(accept = mode)) }
        }
    }
    if (draft.accept == "listed") teamPeerList("from", directory, draft.from, enabled) { update(draft.copy(from = it)) }
    teamSection("outgoing") {
        TeamHeading(R.string.local_bot_team_outgoing)
        Text(stringResource(R.string.local_bot_team_delegation_hint), style = MaterialTheme.typography.bodySmall)
    }
    teamPeerList("to", directory, draft.to, enabled) { update(draft.copy(to = it)) }
    teamSection("quotas") {
        if (draft.to.isNotEmpty()) TeamLimit(R.string.local_bot_team_daily, draft.daily, enabled) { update(draft.copy(daily = it)) }
        TeamHeading(R.string.local_bot_team_quotas)
        TeamLimit(R.string.local_bot_team_quota_team, draft.teamQuota, enabled) { update(draft.copy(teamQuota = it)) }
        TeamLimit(R.string.local_bot_team_quota_member, draft.memberQuota, enabled) { update(draft.copy(memberQuota = it)) }
        TeamLimit(R.string.local_bot_team_quota_bot, draft.botQuota, enabled) { update(draft.copy(botQuota = it)) }
        val valid = draft.valid(directory.roster, directory.peerIds)
        if (!valid) Text(stringResource(if (!draft.allMembers && draft.members.isEmpty()) R.string.local_bot_team_member_required
            else R.string.local_bot_team_invalid), style = MaterialTheme.typography.bodySmall)
        val action = if (current == null) PublicationAction.Publish else PublicationAction.Republish
        Button(onClick = { confirm(action) }, enabled = valid && enabled, modifier = Modifier.fillMaxWidth().testTag("bots.team.publish")) {
            Text(stringResource(action.label))
        }
    }
}

@Composable
private fun TeamHeading(id: Int) {
    HorizontalDivider()
    Text(stringResource(id), style = MaterialTheme.typography.titleSmall)
}

@Composable
private fun TeamChoice(label: Int, selected: Boolean, enabled: Boolean, select: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = select),
        verticalAlignment = Alignment.CenterVertically) {
        RadioButton(selected, null, enabled = enabled)
        Text(stringResource(label), Modifier.padding(start = 8.dp))
    }
}

@Composable
private fun TeamCheck(label: String, checked: Boolean, enabled: Boolean, change: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically) {
        Checkbox(checked, null, enabled = enabled)
        Text(label, Modifier.padding(start = 8.dp))
    }
}

private fun LazyListScope.teamPeerList(
    direction: String, directory: TeamPublicationDirectory, chosen: Set<String>,
    enabled: Boolean, update: (Set<String>) -> Unit,
) {
    if (directory.peers.isEmpty()) item("$direction:empty") { Text(stringResource(R.string.local_bot_team_no_peers)) }
    items(directory.peers, key = { directory.team.peerKey(direction, it) }, contentType = { "peer" }) { bot ->
        val id = bot.sharedBotId
        TeamCheck(bot.name, id in chosen, enabled && (id in chosen || chosen.size < 20)) {
            update(if (it) chosen + id else chosen - id)
        }
    }
}

@Composable
private fun TeamLimit(label: Int, value: String, enabled: Boolean, change: (String) -> Unit) {
    OutlinedTextField(value, { if (it.length <= 5 && it.all(Char::isDigit)) change(it) }, enabled = enabled, singleLine = true,
        modifier = Modifier.fillMaxWidth(), label = { Text(stringResource(label)) }, colors = lingxiOutlinedColors(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
}
