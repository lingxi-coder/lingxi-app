package com.lingxi.code.teams

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Groups
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.lingxi.code.R
import com.lingxi.code.friends.FriendLink
import com.lingxi.code.friends.FriendMemberSheet
import com.lingxi.code.friends.FriendOutcome
import com.lingxi.code.friends.FriendProof
import com.lingxi.code.friends.FriendsWorkspace
import com.lingxi.code.friends.FriendState
import com.lingxi.code.friends.InviteFriendsSheet
import com.lingxi.code.friends.NoticeSnackbar
import com.lingxi.code.friends.friendNamesText
import com.lingxi.code.friends.friendsErrorRes
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.LocalTabHost
import com.lingxi.code.tabs.LocalWideLayout
import com.lingxi.code.tabs.OnTabReselected
import com.lingxi.code.theme.rememberReduceMotion
import java.util.UUID

private data class PendingChannelOpen(
    val uid: String, val teamId: String, val teamGeneration: Long, val conversationId: String,
    val channelGeneration: Long?, val origin: String,
)

/**
 * The Teams tab (SPEC-mobile-team-bot-ui section 6): conversation list, conversation, team details and the new-conversation
 * sheets over the app-level [TeamsWorkspace]. [joinCode] opens the join sheet prefilled (it never joins by itself) and is
 * cleared through [onJoinCodeHandled] once it has been put there.
 *
 * Phone: the list is the root; a conversation or the team details are pushed above it (the tab bar hides while one is open).
 * Wide (>= 840 dp): list | conversation | team details side by side; depth still describes what Back can pop.
 */
@Composable
internal fun TeamsTab(joinCode: String?, onJoinCodeHandled: () -> Unit, modifier: Modifier = Modifier, workspaceOverride: TeamsWorkspace? = null) {
    val context = LocalContext.current
    val workspace = workspaceOverride ?: remember(context) { TeamsWorkspace.get(context.applicationContext) }
    val teams by workspace.teams.collectAsStateWithLifecycle()
    val messaging by workspace.messaging.collectAsStateWithLifecycle()
    messaging.artifact?.let { artifact -> TeamArtifactViewer(artifact, workspace.messagingModel, teams.detail?.members.orEmpty(), messaging.bots, workspace.messagingModel::closeArtifact) }
    // The review of a task from the list of recent tasks; a task inside a conversation is reviewed from its own screen.
    var reviewing by remember { mutableStateOf<String?>(null) }
    reviewing?.let { taskId ->
        val viewer = teams.uid?.let { uid -> messaging.cache?.let { TeamMemberRef(uid, it.generation) } }
        TeamOperationsDialog(taskId, workspace.messagingModel, TeamOperationRules.maintains(taskId, messaging.tasks, messaging.bots, viewer), teams.detail?.members.orEmpty()) { reviewing = null }
    }
    val collapsed by workspace.collapsed.collectAsStateWithLifecycle()
    val unreadByTeam by workspace.unreadByTeam.collectAsStateWithLifecycle()
    val inboxProjection by workspace.inbox.projectedRows.collectAsStateWithLifecycle()
    val inboxSignals by workspace.inbox.signalRevisions.collectAsStateWithLifecycle()
    val host = LocalTabHost.current
    val wide = LocalWideLayout.current
    val listState = rememberLazyListState()
    val reduceMotion = rememberReduceMotion()
    var scrollTop by remember { mutableIntStateOf(0) }
    // Add friend on a member (D15) is the Friends workspace's own lookup; the friends there are who shows "Friends" instead of the action.
    val friends = remember(context) { FriendsWorkspace.get(context.applicationContext) }
    val friendsState by friends.state.collectAsStateWithLifecycle()
    val memberLookup by friends.member.state.collectAsStateWithLifecycle()
    val friendUids = remember(friendsState.cards) { friendsState.cards.filter { it.state == FriendState.Friends }.map { it.uid }.toSet() }
    // The friends invited from the picker that just closed (D26): said once, here, because only the person who sent them can know.
    var invited by remember { mutableStateOf<List<String>>(emptyList()) }

    // The pushed screens, newest last: "c:<conversationId>" or "details". Saved as text so it survives the tab leaving composition.
    var stackText by rememberSaveable { mutableStateOf("") }
    val stack = stackText.split('\n').filter { it.isNotEmpty() }
    var sheet by rememberSaveable { mutableStateOf("") }
    var joinPrefill by rememberSaveable { mutableStateOf("") }
    var pendingChannel by remember { mutableStateOf<PendingChannelOpen?>(null) }
    var linkedBotId by remember { mutableStateOf<String?>(null) }
    var notificationTarget by remember(teams.uid) { mutableStateOf<com.lingxi.code.tabs.TabShellState.InboxTeamRequest?>(null) }
    fun setStack(next: List<String>) { pendingChannel = null; notificationTarget = null; stackText = next.joinToString("\n") }
    fun openConversation(id: String) = setStack(if (wide) stack.filterNot { it.startsWith("c:") } + "c:$id" else stack + "c:$id")
    fun openDetails() = setStack(if ("details" in stack) stack else stack + "details")

    val entryLifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    val botEntryLease = remember(teams.uid, teams.selectedId, stackText) { TeamBotEntryLease() }
    DisposableEffect(botEntryLease) { onDispose { botEntryLease.active = false } }
    val entryIsCurrent = { botEntryLease.active && entryLifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED) }
    val uid = teams.uid
    val shell = host as? com.lingxi.code.tabs.TabShellState
    val channelInvite = shell?.channelInvite
    fun waitForChannel(team: TeamSummary, id: String, generation: Long?) {
        if (uid == null || shell?.selected?.let { it != AppTab.Teams } == true) return
        pendingChannel = PendingChannelOpen(uid, team.id, team.generation, id, generation, stackText)
    }
    LaunchedEffect(channelInvite, uid) {
        if (uid != null && channelInvite != null) { pendingChannel = null; sheet = "channelInvite" }
    }
    LaunchedEffect(pendingChannel, uid, teams.selectedId, messaging.cache, messaging.directoryReady, messaging.directoryCached, sheet, shell?.selected) {
        val pending = pendingChannel ?: return@LaunchedEffect
        if (pending.uid != uid || pending.teamId != workspace.teamsModel.state.value.selectedId || pending.origin != stackText ||
            shell?.selected?.let { it != AppTab.Teams } == true || sheet.isNotEmpty()) {
            pendingChannel = null
            return@LaunchedEffect
        }
        val cache = messaging.cache
        if (cache?.teamId != pending.teamId || cache.generation != pending.teamGeneration ||
            !messaging.directoryReady || messaging.directoryCached) return@LaunchedEffect
        val conversation = cache.conversations.firstOrNull { it.id == pending.conversationId } ?: return@LaunchedEffect
        if (pending.channelGeneration != null && conversation.channelGeneration("user:$uid") != pending.channelGeneration) return@LaunchedEffect
        openConversation(conversation.id)
    }
    val inboxRequest = shell?.inboxTeamRequest
    var fromInbox by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(shell?.teamsHomeRequested) {
        if (shell?.teamsHomeRequested == true) {
            fromInbox = false
            sheet = ""
            reviewing = null
            setStack(emptyList())
            shell.onTeamsHomeShown()
        }
    }
    LaunchedEffect(inboxRequest, uid, teams.loaded, teams.selectedId, teams.teams, messaging.cache?.teamId, messaging.cache?.generation) {
        val request = inboxRequest ?: return@LaunchedEffect
        if (uid == null || !teams.loaded) return@LaunchedEffect
        if (teams.teams.none { it.id == request.teamId && it.generation == request.generation }) {
            shell?.onInboxTeamHandled(request.id)
            shell?.select(AppTab.Chats)
        } else if (teams.selectedId != request.teamId) {
            workspace.selectTeam(request.teamId)
        } else if (messaging.cache?.teamId == request.teamId && messaging.cache?.generation == request.generation) {
            fromInbox = true
            setStack(listOf("c:${request.conversationId}"))
            notificationTarget = request.takeIf { it.messageId != null }
            shell?.onInboxTeamHandled(request.id)
        }
    }
    // A shared link opens its conversation in its own team only; a Bot opens the viewer's chat with it, or the team's details
    // where starting one is the viewer's choice. A link never creates a chat.
    val linkRequest = shell?.teamLinkRequest
    val linkContext = androidx.compose.ui.platform.LocalContext.current
    val directoryModel = workspace.messagingModel
    val lookup = (linkRequest?.request as? TeamShareLinks.Request.Conversation)?.takeIf { it.teamId == messaging.cache?.teamId }?.conversationId
        ?: pendingChannel?.takeIf { it.teamId == messaging.cache?.teamId }?.conversationId
    DisposableEffect(directoryModel, messaging.cache?.teamId, messaging.cache?.generation, lookup) {
        directoryModel.watchDirectoryTarget(lookup)
        onDispose { directoryModel.watchDirectoryTarget(null) }
    }
    LaunchedEffect(directoryModel, sheet, messaging.directoryHasMore) {
        if (sheet == "newBot" && messaging.directoryHasMore) directoryModel.moreConversations(all = true)
    }
    LaunchedEffect(linkRequest, messaging.directoryLookup, messaging.directoryHasMore, uid, teams.loaded, teams.selectedId, teams.teams, messaging.cache?.teamId, messaging.cache?.conversations, messaging.botsLoaded, messaging.bots, messaging.directoryReady, messaging.directoryCached) {
        val request = linkRequest ?: return@LaunchedEffect
        when (val next = TeamShareLinks.step(request.request, uid, teams.loaded, teams.teams.map { it.id }, teams.selectedId, messaging)) {
            TeamShareLinks.Step.Wait -> if (request.request is TeamShareLinks.Request.Bot &&
                request.request.teamId == messaging.cache?.teamId && messaging.directoryHasMore) {
                directoryModel.moreConversations(all = true)
            }
            TeamShareLinks.Step.SelectTeam -> workspace.selectTeam(request.request.teamId)
            TeamShareLinks.Step.Unavailable -> {
                shell.onTeamLinkHandled(request.id)
                android.widget.Toast.makeText(linkContext, linkContext.getString(R.string.teams_link_unavailable), android.widget.Toast.LENGTH_LONG).show()
            }
            // A link's screen is not the Chats row's: Back from it returns to the team, not to Chats.
            is TeamShareLinks.Step.Open -> { fromInbox = false; setStack(listOf("c:${next.conversationId}")); shell.onTeamLinkHandled(request.id) }
            TeamShareLinks.Step.Bots -> {
                fromInbox = false
                setStack(emptyList())
                linkedBotId = (request.request as TeamShareLinks.Request.Bot).botId
                sheet = "linkedBot"
                shell.onTeamLinkHandled(request.id)
            }
        }
    }
    fun dismissTop() {
        val next = stack.dropLast(1)
        setStack(next)
        if (next.isEmpty() && fromInbox) { fromInbox = false; host.select(AppTab.Chats) }
    }
    LaunchedEffect(joinCode, uid) {
        if (joinCode != null && uid != null) {
            joinPrefill = joinCode
            if (channelInvite == null) { pendingChannel = null; sheet = "join" }
            onJoinCodeHandled()
        }
    }
    LaunchedEffect(uid) { if (uid == null) { stackText = ""; sheet = "" } }
    // A friendship made from a member row (a mutual request) opens the chat in the Friends tab.
    LaunchedEffect(memberLookup.outcome) {
        val outcome = memberLookup.outcome
        if (outcome is FriendOutcome.NowFriends) { sheet = ""; friends.member.clear(); host.requestFriends(FriendLink.Chat(outcome.uid)) }
    }
    val depth = stack.size
    LaunchedEffect(depth) { host.reportDepth(AppTab.Teams, depth) }
    BackHandler(enabled = stack.isNotEmpty()) { dismissTop() }
    // Re-tapping the tab pops to the list, then scrolls it to the top.
    OnTabReselected(AppTab.Teams) { if (stack.isNotEmpty()) setStack(emptyList()) else scrollTop++ }
    LaunchedEffect(scrollTop) { if (scrollTop > 0) { if (reduceMotion) listState.scrollToItem(0) else listState.animateScrollToItem(0) } }

    Column(modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.systemBars).imePadding().testTag(TeamsTags.ROOT)) {
        if (stack.isEmpty()) {
            val back = com.lingxi.code.tabs.LocalBackToMessages.current ?: { host.select(AppTab.Chats) }
            com.lingxi.code.components.PageTopBar(stringResource(AppTab.Teams.titleRes), onBack = if (shell?.teamsFromMessages == true) back else null)
        }
        Box(Modifier.fillMaxSize()) {
        val team = teams.teams.firstOrNull { it.id == teams.selectedId }
        when {
            uid == null -> SignedOutGate { host.openSettings(SettingsRoutes.ACCOUNT, origin = AppTab.Teams) }
            teams.loadError != null && teams.teams.isEmpty() -> TeamsMessageState(
                stringResource(R.string.teams_load_failed), Modifier.testTag(TeamsTags.LOAD_FAILED), icon = Icons.Outlined.ErrorOutline, body = stringResource(teamsErrorRes(teams.loadError!!)),
                action = { Button(onClick = { workspace.teamsModel.refresh() }) { Text(stringResource(R.string.common_retry)) } },
            )
            !teams.loaded -> Box(Modifier.fillMaxSize().testTag(TeamsTags.LOADING), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            teams.teams.isEmpty() && teams.loading -> Box(Modifier.fillMaxSize().testTag(TeamsTags.LOADING), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            // U9: what is empty, what to do, then the two actions 8 dp apart. The platform disclosure is read in the Create sheet, before a team exists.
            teams.teams.isEmpty() -> TeamsMessageState(
                stringResource(R.string.teams_empty_title), Modifier.testTag(TeamsTags.EMPTY), icon = Icons.Outlined.Groups, body = stringResource(R.string.teams_empty),
                action = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Button(onClick = { workspace.teamsModel.clearError(); sheet = "create" }) { Text(stringResource(R.string.teams_create)) }
                        OutlinedButton(onClick = { workspace.teamsModel.clearError(); joinPrefill = ""; sheet = "join" }) { Text(stringResource(R.string.teams_join)) }
                        TextButton(onClick = { sheet = "services" }, modifier = Modifier.testTag("teams.empty.services")) { Text(stringResource(R.string.services_title)) }
                    }
                },
            )
            team == null -> TeamsMessageState(
                stringResource(R.string.teams_choose_team), icon = Icons.Outlined.Groups,
                action = { Button(onClick = { sheet = "switcher" }) { Text(stringResource(R.string.teams_switch_team)) } },
            )
            else -> {
                val directoryOnline = messaging.cache?.let { it.teamId == team.id && it.generation == team.generation } == true &&
                    messaging.directoryReady && !messaging.directoryCached && inboxSignals != null
                LaunchedEffect(workspace, team.id, team.generation, directoryOnline, inboxSignals?.epoch, entryLifecycle) {
                    if (directoryOnline) entryLifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.RESUMED) {
                        workspace.messagingModel.watchDirectoryReads()
                    }
                }
                val directoryReads = messaging.authorizedDirectoryReads(inboxSignals)
                val projectedUnread = remember(team.id, team.generation, messaging.cache?.conversations, directoryReads, inboxProjection) {
                    buildMap {
                        for (item in inboxProjection.values) {
                            if (item.ref.kind == "team" && item.ref.sourceId == team.id && item.ref.generation == team.generation)
                                put(item.ref.conversationId, item.unreadBadge)
                        }
                        for (conversation in messaging.cache?.conversations.orEmpty()) {
                            val read = directoryReads[conversation.id]
                            val row = inboxProjection["team:${team.id}:${conversation.id}"]?.takeIf { it.ref.generation == team.generation }
                            put(conversation.id, conversation.badge(row, read))
                        }
                    }
                }
                val conversationId = stack.lastOrNull { it.startsWith("c:") }?.removePrefix("c:").orEmpty()
                val list: @Composable (Modifier) -> Unit = { m ->
                    TeamsListScreen(
                        uid = uid, teams = teams, messaging = messaging, collapsed = collapsed, unreadByTeam = unreadByTeam,
                        openConversationId = if (wide) conversationId else "", listState = listState, projectedUnread = projectedUnread,
                        onOpenConversation = ::openConversation, onSwitchTeam = { sheet = "switcher" }, onNew = { sheet = it },
                        onToggleSection = workspace::toggleSection, onLoadConversations = directoryModel::moreConversations,
                        onMarkRead = { workspace.messagingModel.markRead(it.id, it.lastSeq) },
                        onMessageBot = { id -> messageBot(workspace, messaging, uid, id, isCurrent = entryIsCurrent) { openConversation(it) } },
                        onBotExample = { id, example -> messageBot(workspace, messaging, uid, id, example, entryIsCurrent) { openConversation(it) } },
                        onArtifact = { workspace.messagingModel.openArtifact(it) },
                        onRefreshTask = { workspace.messagingModel.refreshTask(it) },
                        onCancelTask = { workspace.messagingModel.cancelTask(it) },
                        onReviewTask = { reviewing = it },
                        onDiscardCommand = { workspace.messagingModel.discardCommand(it) },
                        onReconnect = workspace::reconnect, onDiscardCreation = { workspace.messagingModel.discardCreation() }, modifier = m,
                    )
                }
                val conversation: @Composable (String, Modifier) -> Unit = { id, m ->
                    val target = notificationTarget?.takeIf {
                        it.teamId == team.id && it.generation == team.generation && it.conversationId == id
                    }
                    TeamConversationScreen(
                        workspace = workspace, uid = uid, team = team, teams = teams, messaging = messaging, conversationId = id,
                        showBack = !wide || fromInbox, onBack = ::dismissTop, modifier = m,
                        covered = sheet.isNotEmpty() || pendingChannel != null || reviewing != null,
                        notificationMessage = target?.messageId,
                        onNotificationMessageHandled = { if (notificationTarget === target) notificationTarget = null },
                    )
                }
                val details: @Composable (Modifier) -> Unit = { m ->
                    TeamDetailsScreen(
                        workspace = workspace, uid = uid, team = team, teams = teams, messaging = messaging, showBack = !wide,
                        friendUids = friendUids, onAddFriend = { member ->
                            if (member.uid in friendUids) host.requestFriends(FriendLink.Chat(member.uid))
                            else { friends.member.lookup(FriendProof.Team(team.id, member.uid)); sheet = "addFriend" }
                        },
                        onInviteFriends = { sheet = "inviteFriends" }, onClose = { setStack(stack.filterNot { it == "details" }) },
                        onMessageBot = { key -> messageBot(workspace, messaging, uid, key, isCurrent = entryIsCurrent) { openConversation(it) } },
                        onBotExample = { key, example -> messageBot(workspace, messaging, uid, key, example, entryIsCurrent) { openConversation(it) } }, modifier = m,
                        onOpenConversation = ::openConversation,
                        onOpenDirectoryChannel = { id, generation -> waitForChannel(team, id, generation) },
                        directoryOpenLease = {
                            val originStack = stackText
                            val account = workspace.teamsModel.state.value
                            val inbox = shell?.inboxTeamRequest
                            val link = shell?.teamLinkRequest
                            ({
                                val current = workspace.teamsModel.state.value
                                stackText == originStack && sheet.isEmpty() && current.uid == account.uid &&
                                    current.selectedId == team.id && current.teams.any { it.id == team.id && it.generation == team.generation } &&
                                    shell?.inboxTeamRequest === inbox && shell?.teamLinkRequest === link &&
                                    shell?.selected?.let { it == AppTab.Teams } != false
                            })
                        },
                    )
                }
                if (wide) {
                    Row(Modifier.fillMaxSize()) {
                        list(Modifier.width(320.dp).fillMaxHeight())
                        VerticalDivider()
                        if (conversationId.isNotEmpty()) conversation(conversationId, Modifier.weight(1f).fillMaxHeight())
                        else Box(Modifier.weight(1f).fillMaxHeight()) { TeamsMessageState(stringResource(R.string.teams_conversations), icon = Icons.Outlined.ChatBubbleOutline) }
                        if ("details" in stack) { VerticalDivider(); details(Modifier.width(360.dp).fillMaxHeight()) }
                    }
                } else when (val top = stack.lastOrNull()) {
                    null -> list(Modifier.fillMaxSize())
                    "details" -> details(Modifier.fillMaxSize())
                    else -> conversation(top.removePrefix("c:"), Modifier.fillMaxSize())
                }
            }
        }

        val dismiss = { sheet = "" }
        when {
            uid == null -> Unit
            pendingChannel != null && sheet.isEmpty() -> TeamsSheet(stringResource(R.string.teams_settings_open_channel), { pendingChannel = null }) {
                Text(stringResource(R.string.teams_loading_messages))
                CircularProgressIndicator()
                TextButton(onClick = workspace::reconnect) { Text(stringResource(R.string.common_retry)) }
            }
            sheet == "switcher" -> TeamSwitcherSheet(
                teams = teams.teams, selectedId = teams.selectedId, unreadByTeam = unreadByTeam,
                // Choosing a team drops a link still waiting (a Bot list that will not load), which would pull its team back.
                onSelect = { id -> sheet = ""; setStack(emptyList()); shell?.teamLinkRequest?.let { shell.onTeamLinkHandled(it.id) }; workspace.selectTeam(id) },
                onCreate = { workspace.teamsModel.clearError(); sheet = "create" },
                onJoin = { workspace.teamsModel.clearError(); joinPrefill = ""; sheet = "join" },
                onDetails = { sheet = ""; openDetails() }, onDismiss = dismiss, onServices = { sheet = "services" },
            )
            // Keyed by the account: another account's services are never shown.
            sheet == "services" -> androidx.compose.runtime.key(uid) { HostedServicesScreen(onClose = dismiss) }
            sheet == "create" -> androidx.compose.runtime.key(uid) { CreateTeamSheet(
                uid = uid, busy = teams.busy, error = teams.error,
                onSubmit = { name, teamId -> workspace.teamsModel.execute(mapOf("action" to "create", "teamId" to teamId, "name" to name)) { sheet = ""; setStack(emptyList()) } },
                onDismiss = dismiss,
            ) }
            sheet == "join" -> androidx.compose.runtime.key(uid) { JoinTeamSheet(
                uid = uid, prefill = joinPrefill, busy = teams.busy, error = teams.error,
                onSubmit = { code, requestId -> workspace.teamsModel.execute(mapOf("action" to "join", "code" to code, "requestId" to requestId)) { sheet = ""; joinPrefill = ""; setStack(emptyList()) } },
                onDismiss = dismiss,
            ) }
            sheet == "channelInvite" && channelInvite != null && uid != null -> {
                val team = teams.teams.firstOrNull { it.id == channelInvite.team }
                val offer = friendsState.offers.firstOrNull { it.teamId == channelInvite.team }.takeIf { friendsState.uid == uid }
                val offerOp = friendsState.offerOps[channelInvite.team]
                val isCurrent = {
                    val current = workspace.teamsModel.state.value
                    sheet == "channelInvite" && shell?.channelInvite === channelInvite && current.uid == uid &&
                        shell?.selected == AppTab.Teams &&
                        current.teams.firstOrNull { it.id == channelInvite.team }?.generation == team?.generation
                }
                ChannelInviteSheet(channelInvite, workspace.teamsModel, team, isCurrent, open = { id, generation ->
                    if (isCurrent() && team != null) {
                        workspace.selectTeam(channelInvite.team)
                        fromInbox = false
                        setStack(emptyList())
                        shell?.consumeChannelInvite(); sheet = ""; joinPrefill = ""
                        waitForChannel(team, id, generation)
                    }
                }, close = {
                    if (sheet == "channelInvite" && shell?.channelInvite === channelInvite) {
                        shell?.consumeChannelInvite(); sheet = ""; joinPrefill = ""
                    }
                }, teamInvitePrefill = joinPrefill, teamOffer = offer, offerBusy = offerOp?.busy == true,
                    offerError = offerOp?.error?.let { stringResource(friendsErrorRes(it)) },
                    acceptOffer = {
                        if (offer != null && isCurrent()) friends.acceptOffer(offer.teamId, offer.version) {
                            if (workspace.teamsModel.state.value.uid == uid) workspace.teamsModel.refresh()
                        }
                    })
            }
            sheet == "linkedBot" && team != null -> {
                val bot = messaging.bots.firstOrNull { it.sharedBotId == linkedBotId }
                if (bot == null) LaunchedEffect(messaging.botsLoaded) { if (messaging.botsLoaded) sheet = "" }
                else TeamsSheet(bot.name, dismiss) {
                    TeamBotCardView(bot, messaging.bots, teams.detail?.members?.firstOrNull { it.uid == bot.maintainer.uid }?.displayName.orEmpty(),
                        uid, team.generation, enabled = !messaging.offline && !messaging.submitting,
                        onMessage = { messageBot(workspace, messaging, uid, bot.sharedBotId, isCurrent = entryIsCurrent) { sheet = ""; openConversation(it) } },
                        onStopSharing = { workspace.messagingModel.pause(bot) },
                        onExample = { example ->
                            messageBot(workspace, messaging, uid, bot.sharedBotId, example, entryIsCurrent) { sheet = ""; openConversation(it) }
                        })
                }
            }
            sheet == "addFriend" && memberLookup.proof != null -> FriendMemberSheet(
                lookup = memberLookup, onConfirm = { note -> friends.member.confirm(note) },
                onOpenChat = { friendUid -> sheet = ""; friends.member.clear(); host.requestFriends(FriendLink.Chat(friendUid)) },
                onDismiss = { sheet = ""; friends.member.clear() },
            )
            sheet == "inviteFriends" && team == null -> LaunchedEffect(Unit) { sheet = ""; friends.closeInvites() }
            // Invite friends (D26): the app-wide Friends workspace's cards against this team's members; a person who turns out to be in already
            // (ALREADY_MEMBER) asks for the member list again.
            sheet == "inviteFriends" && team != null -> InviteFriendsSheet(
                teamName = team.name, state = friendsState,
                memberUids = teams.detail?.takeIf { it.team.id == team.id }?.members.orEmpty().map { it.uid }.toSet(),
                onInvite = { friendUid -> friends.offerTeam(team.id, friendUid, onAlreadyMember = { workspace.teamsModel.refresh() }) },
                onDismiss = { sheet = ""; invited = friends.closeInvites() },
            )
            sheet == "newMessage" || sheet == "newChannel" || sheet == "newBot" -> NewConversationSheet(
                mode = sheet, uid = uid, members = teams.detail?.members.orEmpty(), messaging = messaging,
                onOpen = { id -> sheet = ""; openConversation(id) },
                onCreate = { kind, title, parties, sharedBotIds ->
                    workspace.messagingModel.create(kind, title, parties, sharedBotIds = sharedBotIds) { id -> sheet = ""; openConversation(id) }
                },
                onDismiss = dismiss,
            )
        }
        // The tab's one-shot line, in the tab's own Snackbar host (a polite live region with a Dismiss action).
        val locale = LocalConfiguration.current.locales[0]
        NoticeSnackbar(
            key = invited.takeIf { it.isNotEmpty() },
            text = if (invited.isEmpty()) null else stringResource(R.string.friends_invite_sent_to_fmt, friendNamesText(invited, locale)),
        ) { invited = emptyList() }
        }
    }
}

/** Opens the viewer's Bot DM with the Bot or creates it; the same rule as the Bots list on the Desktop. A friend's chat starts one the same way (D22). */
internal fun messageBot(workspace: TeamsWorkspace, messaging: TeamMessagingState, uid: String, sharedBotId: String,
                        example: String? = null, isCurrent: () -> Boolean = { true }, open: (String) -> Unit) {
    val context = workspace.botEntryContext(uid) ?: return
    val bot = messaging.bots.firstOrNull { it.sharedBotId == sharedBotId && it.selectable } ?: return
    if (example != null && example !in bot.examples) return
    fun opened(id: String) {
        if (!TeamBotEntry.canOpen(context, workspace.botEntryContext(uid), isCurrent())) return
        if (example != null) workspace.seedBotExample(context, id, example)
        open(id)
    }
    val existing = TeamsListLogic.findBotDm(messaging.cache?.conversations.orEmpty(), uid, sharedBotId, messaging.bots)
    if (existing != null) { opened(existing.id); return }
    if (!messaging.directoryReady || messaging.directoryHasMore) {
        workspace.messagingModel.withCompleteDirectory { complete ->
            if (TeamBotEntry.canOpen(context, workspace.botEntryContext(uid), isCurrent())) {
                messageBot(workspace, complete, uid, sharedBotId, example, isCurrent, open)
            }
        }
        return
    }
    val id = UUID.randomUUID().toString()
    workspace.messagingModel.create("bot_dm", bot.name, emptyList(), id, listOf(sharedBotId), shouldOpen = { TeamBotEntry.canOpen(context, workspace.botEntryContext(uid), isCurrent()) }) { opened(id) }
}

@Composable
private fun SignedOutGate(onSignIn: () -> Unit) {
    TeamsMessageState(
        stringResource(R.string.teams_title), Modifier.testTag(TeamsTags.SIGN_IN), icon = Icons.Outlined.Groups, body = stringResource(R.string.teams_signin),
        action = { Button(onClick = onSignIn) { Text(stringResource(R.string.remote_sign_in)) } },
    )
}
