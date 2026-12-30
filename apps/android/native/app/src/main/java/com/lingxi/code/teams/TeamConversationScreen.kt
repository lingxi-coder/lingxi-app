package com.lingxi.code.teams

import com.lingxi.code.safety.ReportDialog
import com.lingxi.code.safety.ReportKind

import androidx.activity.compose.BackHandler

import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.conversation.AIText
import com.lingxi.code.theme.BotAvatar
import com.lingxi.code.theme.ConfirmDialog
import com.lingxi.code.theme.ConversationLead
import com.lingxi.code.theme.LocalMessageStyle
import com.lingxi.code.theme.PersonAvatar
import com.lingxi.code.theme.rememberReduceMotion
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.time.ZoneId

private val ConversationContentWidth = 832.dp

/** One entry of the stream list; the keys are stable across updates. */
private sealed interface StreamItem {
    val key: String
    data object Notice : StreamItem { override val key = "notice" }
    data object Later : StreamItem { override val key = "later" }
    data object Earlier : StreamItem { override val key = "earlier" }
    data class Day(val row: StreamRow.Date) : StreamItem { override val key get() = row.key }
    data object NewMessages : StreamItem { override val key = "unread" }
    data class Msg(val message: TeamMessage, val grouped: Boolean, val taskIds: List<String>) : StreamItem { override val key get() = "message:${message.id}" }
    data class Run(val task: TeamTask) : StreamItem { override val key get() = "run:${task.taskId}" }
    data class Local(val intent: JSONObject, val kind: String, val acknowledged: Boolean = false) : StreamItem {
        override val key get() = "$kind:" + (intent.optJSONObject("payload") ?: intent).getString("changeId")
    }
    /** A reply of a Bot that waits for the person who maintains it and that nobody asked for: it has no task in the Chat, so it is a row of its own. */
    data class Held(val row: TeamHeldRow) : StreamItem { override val key get() = "held:${row.reply.taskId}" }
    data class OpenPost(val postId: String) : StreamItem { override val key get() = "post:$postId" }
}

/**
 * The Friends variant of the conversation header (docs/FRIENDS-CLIENTS.md D9): the friend stands in for the conversation's lead and
 * title, and [menu] for the details and mark-read actions, which a pair team's single conversation does not have.
 */
internal class FriendChatHeader(
    val uid: String,
    val name: String,
    val handle: String?,
    val onOpenProfile: () -> Unit,
    val menu: @Composable () -> Unit,
)

/**
 * The conversation screen (SPEC-mobile-team-bot-ui section 6.3): header, banners, the grouped stream with date separators and
 * the new-messages divider, run and question cards, local pending commands, scroll rules, the pill, automatic mark-read (D12)
 * and the composer. Pushed above the list on phones, the centre pane when wide. A [friend] turns it into a friend's chat.
 */
@Composable
internal fun TeamConversationScreen(
    workspace: TeamsWorkspace, uid: String, team: TeamSummary, teams: TeamsState, messaging: TeamMessagingState,
    conversationId: String, showBack: Boolean, onBack: () -> Unit, modifier: Modifier = Modifier, friend: FriendChatHeader? = null,
    covered: Boolean = false, notificationMessage: String? = null,
    onNotificationMessageHandled: () -> Unit = {},
) {
    val inboxRef = remember(team.id, conversationId, team.generation) { com.lingxi.code.inbox.InboxRef("team", team.id, conversationId, team.generation) }
    DisposableEffect(workspace, team.id, conversationId, team.generation) {
        val model = workspace.messagingModel
        workspace.openConversation(conversationId)
        onDispose {
            workspace.inbox.flushRead(inboxRef.key)
            if (model.state.value.selected == conversationId) model.select("")
        }
    }
    val inboxProjection by workspace.inbox.projectedRows.collectAsState()
    val inboxSignals by workspace.inbox.signalRevisions.collectAsState()
    val inboxRows by workspace.inbox.state.collectAsState()
    val inboxRow = inboxProjection[inboxRef.key]?.takeIf { it.ref == inboxRef }
    val cache = messaging.cache
    val conversation = cache?.conversations?.firstOrNull { it.id == conversationId }
    val directoryRead = messaging.authorizedDirectoryReads(inboxSignals)[conversationId]
    val hasUnread = conversation?.badge(inboxRow, directoryRead)?.active == true
    val creation = cache?.creation?.takeIf { (it.optJSONObject("payload") ?: it).optString("conversationId") == conversationId }
    val members = teams.detail?.members.orEmpty()
    val strings = rememberTeamsListStrings()
    val bots = messaging.bots
    val label = friend?.name ?: conversation?.let { TeamsListLogic.conversationLabel(it, members, uid, bots, strings) }.orEmpty()
    val admission = conversation?.channelGeneration("user:$uid")
    var showDetails by remember(uid, team.id, team.generation, conversationId, admission) { mutableStateOf(false) }
    var manageChannel by remember(conversation?.id, team.generation) { mutableStateOf(false) }
    var recalling by remember(conversationId) { mutableStateOf<TeamMessage?>(null) }
    var showDataPermissions by remember(uid, team.id, team.generation, conversationId, admission) { mutableStateOf(false) }
    var showBotScope by remember(uid, team.id, team.generation, conversationId, admission) { mutableStateOf(false) }
    var triageBot by remember(conversationId, team.generation) { mutableStateOf<TeamBotCard?>(null) }
    val online = !messaging.offline
    val scheduleDestination = conversation?.chatScheduleScope(uid)?.takeUnless { messaging.revoked }
    var scheduleLink by remember(uid, team.id, team.generation, scheduleDestination) { mutableStateOf<String?>(null) }
    val visible = com.lingxi.code.inbox.inboxSurfaceVisible(covered || showDetails || showDataPermissions || manageChannel || showBotScope || triageBot != null ||
        recalling != null || messaging.artifact != null || scheduleLink != null)
    com.lingxi.code.inbox.InboxPresence(workspace.inbox, inboxRef.takeIf { visible && conversation != null && !messaging.revoked })
    LaunchedEffect(inboxRef, conversation?.kind) {
        if (conversation?.kind == "channel") workspace.inbox.prime(inboxRef)
    }

    // A conversation that is neither listed nor being created is gone (left, removed, deleted): leave once the directory is sure.
    LaunchedEffect(conversation == null, creation == null, messaging.directoryReady, messaging.directoryCached) {
        if (conversation == null && creation == null && messaging.directoryReady && !messaging.directoryCached) { delay(5_000); onBack() }
    }

    Column(modifier.fillMaxSize().testTag(TeamsTags.CONVERSATION)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            if (showBack) IconButton(onClick = onBack, modifier = Modifier.testTag(TeamsTags.BACK)) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, stringResource(R.string.remote_back)) }
            else Spacer(Modifier.width(12.dp))
            if (friend != null) {
                ConversationHeaderIdentity(
                    label = label,
                    subtitle = friend.handle?.let { "@$it" },
                    actionLabel = stringResource(R.string.friends_menu_view_profile),
                    onOpen = friend.onOpenProfile,
                    modifier = Modifier.weight(1f),
                ) { PersonAvatar(friend.uid, friend.name, 40.dp) }
                friend.menu()
            } else if (conversation != null) {
                ConversationHeaderIdentity(
                    label = label,
                    subtitle = conversationSubtitle(conversation, bots),
                    actionLabel = stringResource(R.string.teams_conversation_details),
                    onOpen = { showDetails = true },
                    modifier = Modifier.weight(1f).testTag(TeamsTags.INFO),
                ) { ConversationLead(conversation, members, bots, uid, strings, 40.dp, label) }
                // A friendship's Bot chat (D22) has no link of its own: its pair team is not one Teams opens.
                val shareLink = if (team.id.startsWith("f_")) null else TeamShareLinks.conversation(team.id, conversation)
                if (shareLink != null) {
                    val context = androidx.compose.ui.platform.LocalContext.current
                    IconButton(onClick = { TeamShareLinks.share(context, shareLink, label) }, modifier = Modifier.testTag(TeamsTags.SHARE_LINK)) { Icon(Icons.Outlined.Share, stringResource(R.string.teams_share_link)) }
                }
            } else {
                Text(
                    creation?.let { (it.optJSONObject("payload") ?: it).optString("title").takeIf(String::isNotBlank) }
                        ?: team.name,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TeamsConnectionMenu(
                error = messaging.error.takeIf { it.isNotEmpty() && it != "SERVICE_UNAVAILABLE" },
                offline = messaging.directoryReady && messaging.offline,
                onReconnect = workspace::reconnect,
                onMarkRead = if (friend == null && conversation != null && hasUnread && online) {
                    { workspace.messagingModel.markRead(conversation.id, conversation.lastSeq) }
                } else null,
                onSchedules = if (scheduleDestination != null) ({ scheduleLink = "" }) else null,
            )
        }

        com.lingxi.code.inbox.InboxInlineAlert(workspace.inbox, inboxRef, visible && conversation != null)
        if (conversation != null && conversation.kind in setOf("channel", "bot_dm") && !messaging.revoked &&
            messaging.selected == conversation.id && "user:$uid" in conversation.participants) {
            androidx.compose.runtime.key(uid, inboxRef, admission) {
                ConversationDataApproval(workspace.messagingModel, conversation, label, team.name, online && visible && !showDataPermissions) { id ->
                    members.firstOrNull { it.uid == id }?.displayName?.ifBlank { id } ?: id
                }
            }
        }
        when {
            conversation == null && creation != null -> PendingConversation(creation, onDiscard = { workspace.messagingModel.discardCreation(); onBack() }, modifier = Modifier.weight(1f))
            conversation == null -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(28.dp)) }
            else -> ConversationBody(workspace, uid, team, teams, messaging, conversation, label, members, strings, online,
                inboxRow, directoryRead, inboxRows.dmReceipts, onRecall = { recalling = it }, modifier = Modifier.weight(1f),
                disclosure = friend == null, foreground = visible && !messaging.revoked,
                notificationMessage = notificationMessage, onNotificationMessageHandled = onNotificationMessageHandled,
                onScheduleLink = if (scheduleDestination != null) ({ scheduleLink = it }) else null)
        }
    }

    if (scheduleLink != null && scheduleDestination != null) ChatSchedulesDialog(
        workspace.messagingModel, scheduleDestination, scheduleLink.orEmpty().takeIf { it.isNotEmpty() }, bots,
        onClose = { scheduleLink = null },
    )

    // The auto-reply switches wait for their own change: until the listener brings the next revision, another toggle would send the old one and conflict.
    var autoReplySent by remember(uid, team.id, team.generation, conversation?.id, admission) { mutableStateOf<Long?>(null) }
    // The auto-reply log of one Bot of this Chat, and the Bots the service said this person does not maintain after all: their entry is not offered again.
    var triageDenied by remember(conversation?.id, team.generation) { mutableStateOf(emptySet<String>()) }
    // A friendship has no log of its own to open from its chat.
    val logBots = if (conversation == null || friend != null || team.id.startsWith("f_")) emptyList()
        else TeamTriageRules.bots(conversation, bots, TeamMemberRef(uid, team.generation)).filter { it.sharedBotId !in triageDenied }
    if (manageChannel && conversation != null) ChannelManagementSheet(workspace.teamsModel, teams.detail?.team ?: team, conversation, uid, members, bots) {
        manageChannel = false; showDetails = true
    }
    val teamAuthority = teams.detail?.team ?: team
    val grant = conversation?.channelGrant(teamAuthority, uid)
    val channelManager = conversation?.kind == "channel" && (grant?.duties?.isNotEmpty() == true || grant?.delegate == true ||
        teamAuthority.hasDuty("assignChannelDuties") || bots.any { it.maintainer.uid == uid && it.maintainer.generation == team.generation &&
            "shared_bot:${it.sharedBotId}" in conversation.participants })
    if (showDataPermissions && conversation != null && !messaging.revoked) {
        androidx.compose.runtime.key(uid, inboxRef, admission) {
            DataPermissionsSheet(workspace.messagingModel, conversation.id, label, online = online, team = team.name,
                person = { id -> members.firstOrNull { it.uid == id }?.displayName?.ifBlank { id } ?: id }
            ) { showDataPermissions = false }
        }
    }
    if (showDetails && conversation != null) ConversationDetailsSheet(
        conversation = conversation, label = label, members = members, bots = bots, uid = uid, strings = strings,
        hasUnread = hasUnread, online = online,
        onMarkRead = { workspace.messagingModel.markRead(conversation.id, conversation.lastSeq) }, onDismiss = { showDetails = false },
        onAutoReply = { targets, maxReplies, humanMentions -> val revision = conversation.autoReply?.revision ?: 0; autoReplySent = revision
            workspace.messagingModel.setConversationAutoReply(conversation, revision, targets, maxReplies, humanMentions, onFailed = { autoReplySent = null }) },
        busy = autoReplySent != null && autoReplySent == (conversation.autoReply?.revision ?: 0),
        // Not in a friend chat, which has no Bots of its own to limit. The details give way to the editor.
        onDataPermissions = if (!messaging.revoked && conversation.kind in setOf("channel", "bot_dm", "dm"))
            ({ showDetails = false; showDataPermissions = true }) else null,
        onBotScope = if (friend == null) ({ showDetails = false; showBotScope = true }) else null,
        triageBots = logBots, onTriageLog = if (logBots.isEmpty()) null else ({ card -> showDetails = false; triageBot = card }),
        visualization = { workspace.messagingModel.visualization(conversation.id, it) },
        onManage = if (channelManager) ({ showDetails = false; manageChannel = true }) else null,
        onLeave = if (conversation.kind == "channel" && "user:$uid" in conversation.participants) ({
            workspace.teamsModel.channel(teamAuthority, "leave", org.json.JSONObject().put("conversationId", conversation.id)
                .put("channelGeneration", conversation.channelGeneration("user:$uid")))
        }) else null,
        notificationMode = inboxRow?.notificationMode ?: "mentions",
        restoredNotificationMode = inboxRow?.restoredNotificationMode,
        onNotificationMode = { mode ->
            val row = inboxRow ?: com.lingxi.code.inbox.InboxItem(inboxRef, "team", label)
            workspace.inbox.mutate(com.lingxi.code.inbox.InboxOperation.preferences(row,
                org.json.JSONObject().put("notificationMode", mode)), row)
        },
    )
    triageBot?.let { card ->
        if (conversation != null) TeamTriageLogDialog(card, TeamTriageChat(conversation.id, label), workspace.messagingModel, onDenied = { triageDenied = triageDenied + it }) { triageBot = null }
    }
    if (showBotScope && conversation != null) TeamBotScopeSheet(
        conversation = conversation, bots = bots, uid = uid, online = online,
        onSave = { sharedBotId, revision, narrowing -> workspace.messagingModel.setConversationBotScope(conversation, sharedBotId, revision, narrowing) },
        onRefreshBots = workspace.messagingModel::refreshBots, onDismiss = { showBotScope = false },
    )
    recalling?.let { message ->
        ConfirmDialog(
            title = stringResource(R.string.teams_recall_confirm), body = stringResource(R.string.teams_recall_confirm_detail),
            confirm = stringResource(R.string.teams_message_recall), destructive = true,
            onConfirm = { workspace.messagingModel.queue("recall", "", message.id); recalling = null }, onDismiss = { recalling = null },
        )
    }
}

@Composable
private fun ConversationHeaderIdentity(
    label: String,
    subtitle: String?,
    actionLabel: String,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
    avatar: @Composable () -> Unit,
) {
    Row(
        modifier.clip(RoundedCornerShape(12.dp)).clickable(role = Role.Button, onClickLabel = actionLabel, onClick = onOpen)
            .heightIn(min = 48.dp).padding(horizontal = 6.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        avatar()
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    label, Modifier.weight(1f, fill = false).semantics { heading() },
                    style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (subtitle != null) Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
internal fun conversationSubtitle(conversation: TeamMessageConversation, bots: List<TeamBotCard>): String? = when (conversation.kind) {
    "channel", "group" -> {
        val members = conversation.participants.count { it.startsWith("user:") }
        val botCount = conversation.participants.count { it.startsWith("shared_bot:") }
        listOfNotNull(
            members.takeIf { it > 0 }?.let { stringResource(if (it == 1) R.string.teams_members_count_one_fmt else R.string.teams_members_count_other_fmt, it) },
            botCount.takeIf { it > 0 }?.let { stringResource(if (it == 1) R.string.teams_bots_count_one_fmt else R.string.teams_bots_count_other_fmt, it) },
        ).joinToString(" · ").ifEmpty { null }
    }
    "bot_dm" -> bots.firstOrNull { it.sharedBotId == conversation.sharedBotId }?.let { botAvailabilityText(it) }
    "dm" -> stringResource(R.string.teams_label_direct)
    else -> null
}

@Composable
private fun PendingConversation(creation: JSONObject, onDiscard: () -> Unit, modifier: Modifier) {
    val failed = creation.has("error")
    Column(modifier.fillMaxWidth().padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        if (!failed) CircularProgressIndicator(Modifier.size(28.dp))
        Spacer(Modifier.height(12.dp))
        Text(
            stringResource(when { failed -> teamsErrorRes(creation.getString("error")); creation.optBoolean("attempted") -> R.string.teams_message_confirming; else -> R.string.teams_message_pending }),
            style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (failed || !creation.optBoolean("attempted")) TextButton(onClick = onDiscard) { Text(stringResource(R.string.teams_message_discard)) }
    }
}

@Composable
private fun ConversationBody(
    workspace: TeamsWorkspace, uid: String, team: TeamSummary, teams: TeamsState, messaging: TeamMessagingState, conversation: TeamMessageConversation,
    label: String, members: List<TeamMember>, strings: TeamsListStrings, online: Boolean,
    inboxRow: com.lingxi.code.inbox.InboxItem?, directoryRead: TeamDirectoryRead?, dmReceipts: Boolean, onRecall: (TeamMessage) -> Unit, modifier: Modifier,
    disclosure: Boolean = true, foreground: Boolean, notificationMessage: String?,
    onNotificationMessageHandled: () -> Unit, onScheduleLink: ((String) -> Unit)?,
) {
    val conversationId = conversation.id
    val cache = messaging.cache
    val bots = messaging.bots
    val viewer = TeamMemberRef(uid, team.generation)
    val thread = cache?.threads?.get(conversationId)
    val history = thread?.messages.orEmpty()
    var openedPost by remember(uid, team.id, team.generation, conversationId) { mutableStateOf<String?>(null) }
    var notificationPostAnchor by remember(uid, team.id, team.generation, conversationId) { mutableStateOf<Long?>(null) }
    val postReads = remember(uid, team.id, team.generation, conversationId) { Mutex() }
    var postPage by remember(openedPost, notificationPostAnchor) { mutableStateOf<TeamPostPage?>(null) }
    var postLoading by remember(openedPost, notificationPostAnchor) { mutableStateOf(false) }
    var postFailure by remember(openedPost, notificationPostAnchor) { mutableStateOf(false) }
    var postRefresh by remember(openedPost) { mutableIntStateOf(0) }
    var loadedPostPages by remember(openedPost, notificationPostAnchor) { mutableIntStateOf(0) }
    var scrollTarget by remember(uid, team.id, team.generation, conversationId) { mutableStateOf<String?>(null) }
    var startId by remember(uid, team.id, team.generation, conversationId) { mutableStateOf<String?>(null) }
    var restoreFailure by remember(conversationId) { mutableStateOf(false) }
    val postId = openedPost
    val knownPostRows = remember(history, postPage, postId, notificationPostAnchor) {
        if (postId == null) emptyList() else mergeTeamHistory(
            history.filter { it.id == postId || it.postId == postId && (notificationPostAnchor?.let { anchor -> it.seq < anchor } ?: true) },
            postPage?.let { listOf(it.root) + it.replies }.orEmpty(),
        )
    }
    val activePost = knownPostRows.firstOrNull { it.id == postId && it.channelPost }
    val messages = if (postId == null) history.filter { it.postId == null } else knownPostRows
    val missingPosts = remember(history, postId) {
        if (postId != null) emptyList() else {
            val known = history.filter { it.channelPost }.mapTo(mutableSetOf()) { it.id }
            history.mapNotNull { it.postId }.distinct().filterNot { it in known }
        }
    }
    suspend fun loadPost(id: String, older: Boolean = false) = postReads.withLock {
        if (openedPost != id) return@withLock
        val before = if (older) postPage?.next ?: return@withLock else notificationPostAnchor
        val anchor = notificationPostAnchor
        postLoading = true
        postFailure = false
        try {
            val model = workspace.messagingModel
            var next = model.postHistory(conversationId, id, before)
            if (!older) repeat((loadedPostPages - 1).coerceAtLeast(0)) {
                val cursor = next.next ?: return@repeat
                val page = model.postHistory(conversationId, id, cursor)
                next = TeamPostPage(page.root, mergeTeamHistory(next.replies, page.replies), page.next)
            }
            currentCoroutineContext().ensureActive()
            if (openedPost == id && notificationPostAnchor == anchor) {
                val previous = postPage
                postPage = if (previous == null || !older) next else TeamPostPage(
                    mergeTeamHistory(listOf(previous.root), listOf(next.root)).single(),
                    mergeTeamHistory(previous.replies, next.replies), next.next,
                )
                if (older) loadedPostPages++ else if (loadedPostPages == 0) loadedPostPages = 1
            }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { if (openedPost == id) postFailure = true }
        finally { if (openedPost == id) postLoading = false }
    }
    LaunchedEffect(postId, notificationPostAnchor, online, conversation.lastChangeSeq, postRefresh) {
        if (postId != null && online) loadPost(postId)
    }
    LaunchedEffect(notificationMessage, messaging.selected, messaging.directoryCached, conversationId, foreground) {
        if (notificationMessage == null || messaging.selected != conversationId || messaging.directoryCached || !foreground) return@LaunchedEffect
        var retryDelay = 1_000L
        while (true) try {
            val message = workspace.messagingModel.messageForNavigation(conversationId, notificationMessage)
            currentCoroutineContext().ensureActive()
            if (message != null) {
                notificationPostAnchor = (message.seq + 1).takeIf { message.postId != null }
                openedPost = message.postId ?: message.id.takeIf { message.channelPost }
                if (openedPost == null) startId = message.id
                scrollTarget = message.id
            } else onNotificationMessageHandled()
            break
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (failure is com.google.firebase.firestore.FirebaseFirestoreException && failure.code in setOf(
                    com.google.firebase.firestore.FirebaseFirestoreException.Code.UNAVAILABLE,
                    com.google.firebase.firestore.FirebaseFirestoreException.Code.DEADLINE_EXCEEDED,
                    com.google.firebase.firestore.FirebaseFirestoreException.Code.ABORTED)) {
                delay(retryDelay)
                retryDelay = (retryDelay * 2).coerceAtMost(15_000L)
                continue
            }
            onNotificationMessageHandled()
            break
        }
    }
    val inboxRef = remember(team.id, conversationId, team.generation) { com.lingxi.code.inbox.InboxRef("team", team.id, conversationId, team.generation) }
    val readThrough = maxOf(inboxRow?.readThrough ?: 0, directoryRead?.lastReadSeq ?: 0, conversation.lastReadSeq)
    val readReady = inboxRow != null || directoryRead != null || messaging.readsReady
    val zone = remember { ZoneId.systemDefault() }
    val minute by rememberNowState(60_000L)
    val tick = rememberNowState(1_000L)

    // Freeze the first authoritative watermark. The timeout only permits scrolling before it arrives.
    var anchor by remember(uid, inboxRef) { mutableStateOf<Long?>(null) }
    var anchorWaitExpired by remember(uid, inboxRef) { mutableStateOf(false) }
    LaunchedEffect(uid, inboxRef, readReady, thread != null) {
        if (anchor != null || thread == null) return@LaunchedEffect
        if (readReady) anchor = readThrough
        else if (!anchorWaitExpired) {
            delay(4_000)
            anchorWaitExpired = true
        }
    }
    var loadOlderAt by remember(conversationId) { mutableStateOf<Long?>(null) }
    LaunchedEffect(messages.firstOrNull()?.seq, messaging.loadingHistory) {
        val before = loadOlderAt ?: return@LaunchedEffect
        if (!messaging.loadingHistory) {
            messages.firstOrNull()?.let { if (it.seq < before) startId = it.id }
            loadOlderAt = null
        }
    }
    val streamMessages = remember(messages) { messages.map(StreamMessage::of) }
    val openingReady = anchor != null || anchorWaitExpired
    val effectiveAnchor = anchor ?: Long.MAX_VALUE
    val start = if (postId != null) 0 else TeamsStreamLogic.visibleStart(streamMessages, startId, effectiveAnchor, uid)
    val rows = remember(streamMessages, start, effectiveAnchor, uid, minute) { TeamsStreamLogic.buildStreamRows(streamMessages.drop(start), effectiveAnchor, uid, minute, zone) }
    val receiptRows = messages.subList(start, messages.size)
    val receiptTarget = if (openingReady && foreground && dmReceipts && !messaging.offline && conversation.kind == "dm" &&
        conversation.participants.size == 2 && conversation.participants.all { it.startsWith("user:") }) {
        receiptRows.lastOrNull { it.authorKind == "user" && it.authorUid == uid && !it.recalled }?.id
    } else null
    var receipt by remember(uid, inboxRef) { mutableStateOf<Long?>(null) }
    LaunchedEffect(workspace, uid, inboxRef, conversation.participants, receiptTarget) {
        receipt = null
        if (receiptTarget == null) return@LaunchedEffect
        while (true) {
            val value = try { workspace.inbox.peerReceipt(inboxRef) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { null }
            ensureActive()
            receipt = value
            delay(10_000)
        }
    }
    val receiptMessage = receipt?.takeIf { receiptTarget != null }?.let { through ->
        receiptRows.lastOrNull { it.authorKind == "user" && it.authorUid == uid && it.seq <= through && !it.recalled }?.id
    }
    val byId = remember(messages, history) { mergeTeamHistory(history, messages).associateBy { it.id } }
    val outbox = messaging.visibleOutbox(conversationId).filter { row ->
        val reply = outboxPayload(row.intent).stringOrNull("replyTo")?.let(byId::get)
        val root = reply?.postId ?: reply?.takeIf { it.channelPost }?.id
        if (recoverChannelDraft(row.intent) != null) postId == null else root == postId
    }
    // The replies that wait for this person, who maintains a Bot of this Chat: read when the Chat opens, whenever the signals, the Chat's messages or the tasks that wait say that
    // something moved, and when the connection returns, and only then. Nobody else reads them.
    val heldBots = TeamHeldRules.bots(conversation, bots, viewer).map { it.sharedBotId }
    val awaiting = messaging.tasks.filter { it.state == "awaiting_approval" }.map { it.taskId }
    val held = rememberTeamHeld(workspace.messagingModel, heldBots, conversationId, online, "${messaging.botSignals}|${conversation.lastSeq}|${awaiting.joinToString(",")}")
    val heldList = held.list
    // A reply nobody asked for has no task in the Chat: it is a row of its own at the end, as the stream is.
    val heldOrphans = remember(heldList.rows, messaging.tasks) { TeamHeldRules.place(heldList.rows, messaging.tasks.mapTo(mutableSetOf()) { it.taskId }).orphans }
    val historyReady = openingReady && thread != null
    val placement = remember(conversationId, messages, start, messaging.tasks, postId, thread?.hasEarlier, thread?.hasLater) {
        TeamTaskPlacement(conversationId, messages.subList(start, messages.size), messaging.tasks,
            olderHidden = start > 0 || thread?.hasEarlier == true,
            includeStandalone = postId == null && thread?.hasLater != true)
    }
    val stream: List<StreamItem> = remember(rows, byId, outbox, start, disclosure, thread?.hasEarlier, thread?.hasLater, conversation.kind, heldOrphans, historyReady, postId, missingPosts, placement) {
        buildList {
            if (historyReady) {
                // A friend chat omits the Teams disclosure, as on iOS and Web.
                if (postId == null) {
                    if (start > 0 || thread?.hasEarlier == true) add(StreamItem.Earlier) else if (disclosure) add(StreamItem.Notice)
                    missingPosts.forEach { add(StreamItem.OpenPost(it)) }
                }
                placement.head.forEach { add(StreamItem.Run(it)) }
                for (row in rows) when (row) {
                    is StreamRow.Date -> add(StreamItem.Day(row))
                    StreamRow.Unread -> add(StreamItem.NewMessages)
                    is StreamRow.Message -> byId[row.message.id]?.let { message ->
                        add(StreamItem.Msg(message, row.grouped && !message.channelPost && message.postId == null, placement.inlineIds[message.id].orEmpty()))
                        placement.after[message.id]?.forEach { add(StreamItem.Run(it)) }
                    }
                }
                placement.tail.forEach { add(StreamItem.Run(it)) }
                if (thread?.hasLater == true && conversation.kind == "bot_dm") add(StreamItem.Later)
                if (postId == null) heldOrphans.forEach { add(StreamItem.Held(it)) }
            }
            outbox.forEach { add(StreamItem.Local(it.intent, "pending", it.acknowledged)) }
        }
    }

    val listState = rememberLazyListState()
    LaunchedEffect(postId) { if (listState.layoutInfo.totalItemsCount > 0) listState.scrollToItem(0) }
    val scope = rememberCoroutineScope()
    val reduceMotion = rememberReduceMotion()
    val atBottom by remember { derivedStateOf { listState.isAtBottom() } }
    var initial by remember(uid, inboxRef) { mutableStateOf(false) }
    var manualScroll by remember(uid, inboxRef) { mutableStateOf(false) }
    val openingScroll = remember(uid, inboxRef) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && available.y != 0f) manualScroll = true
                return Offset.Zero
            }
        }
    }
    var unseen by remember(uid, inboxRef) { mutableIntStateOf(0) }
    var knownSeq by remember(uid, inboxRef) { mutableLongStateOf(0L) }
    val newestSeq = messages.lastOrNull()?.seq ?: 0L

    var requestedPage by remember(uid, inboxRef) { mutableStateOf<Long?>(null) }
    var seekOnOpen by remember(uid, inboxRef) { mutableStateOf(notificationMessage == null) }
    val unreadMessages = conversation.badge(inboxRow, directoryRead).count
    LaunchedEffect(uid, inboxRef, anchor, online, messaging.loadingHistory, history.firstOrNull()?.seq, newestSeq, readThrough, notificationMessage, unreadMessages) {
        if (notificationMessage != null || manualScroll) seekOnOpen = false
        if (notificationMessage != null) {
            requestedPage = null
            return@LaunchedEffect
        }
        if (!online || messaging.loadingHistory || thread == null || messages.isEmpty()) return@LaunchedEffect
        if (requestedPage != null) {
            messages.firstOrNull { it.seq == requestedPage }?.let { startId = it.id; scrollTarget = it.id }
            requestedPage = null
        }
        if (!seekOnOpen || anchor == null || unreadMessages == 0) return@LaunchedEffect
        seekOnOpen = false
        val first = com.lingxi.code.inbox.InboxReadPolicy.unreadStart(conversation.kind, readThrough,
            messages.first().seq, messages.last().seq, conversation.lastSeq) ?: return@LaunchedEffect
        requestedPage = first
        workspace.messagingModel.loadBotPage(conversationId, first)
    }

    // Restore a late divider even if the viewport already opened, and respect any user's scroll.
    LaunchedEffect(uid, inboxRef, anchor, openingReady, thread != null) {
        if (!openingReady || thread == null) return@LaunchedEffect
        if (notificationMessage == null && (messages.isNotEmpty() || outbox.isNotEmpty()) && !manualScroll &&
            (!initial || anchor != null && anchorWaitExpired)) {
            val divider = stream.indexOfFirst { it === StreamItem.NewMessages }
            listState.scrollToItem(if (divider >= 0) maxOf(0, divider - 1) else maxOf(0, stream.lastIndex))
        }
        if (!initial) {
            knownSeq = newestSeq
            initial = true
        }
    }
    LaunchedEffect(newestSeq, outbox.size) {
        if (!initial || notificationMessage != null) return@LaunchedEffect
        // The first row of an explicitly requested page owns the scroll position.
        if (requestedPage != null || scrollTarget != null) {
            knownSeq = newestSeq
            return@LaunchedEffect
        }
        val wasAtBottom = listState.isAtBottom()
        val arrived = messages.count { it.seq > knownSeq && !(it.authorKind == "user" && it.authorUid == uid) }
        knownSeq = newestSeq
        if (wasAtBottom) { listState.scrollToItem(maxOf(0, stream.lastIndex)); unseen = 0 } else unseen += arrived
    }
    LaunchedEffect(atBottom) { if (atBottom && thread?.hasLater != true) unseen = 0 }
    LaunchedEffect(heldOrphans.size, placement.head.size, placement.tail.size, placement.after.size) {
        if (initial && listState.isAtBottom()) listState.scrollToItem(maxOf(0, stream.lastIndex))
    }

    val minReadHeight = with(androidx.compose.ui.platform.LocalDensity.current) { 16.dp.roundToPx() }
    val visibleKeys by remember(listState, minReadHeight) {
        derivedStateOf {
            val info = listState.layoutInfo
            info.visibleItemsInfo.filter {
                minOf(it.offset + it.size, info.viewportEndOffset) - maxOf(it.offset, info.viewportStartOffset) >= minOf(minReadHeight, it.size) && it.size > 0
            }
                .mapNotNull { it.key as? String }.toSet()
        }
    }
    val visibleSeq = remember(byId, visibleKeys) {
        visibleKeys.mapNotNullTo(mutableSetOf()) { key -> if (key.startsWith("message:")) byId[key.removePrefix("message:")]?.seq else null }
    }
    val taskNotices = remember(conversationId, messaging.tasks, viewer) {
        messaging.tasks.mapNotNullTo(mutableSetOf()) { task ->
            if (task.conversationId == conversationId) task.noticeMessageId(viewer) else null
        }
    }
    val notificationMessages = remember(byId, visibleKeys, uid, taskNotices) {
        visibleKeys.mapNotNull { key ->
            if (!key.startsWith("message:")) null
            else byId[key.removePrefix("message:")]?.notificationObservationId(uid, taskNotices)
        }.toSet()
    }
    val reportedNotifications = remember(uid, inboxRef) { mutableSetOf<String>() }
    val notificationDwell = remember(uid, inboxRef) { MessageDwell<String>() }
    LaunchedEffect(uid, inboxRef, foreground, initial, notificationMessages) {
        if (!foreground || !initial) {
            notificationDwell.pause()
            return@LaunchedEffect
        }
        while (true) {
            val now = android.os.SystemClock.elapsedRealtime()
            val seen = notificationDwell.observe(notificationMessages - reportedNotifications, now)
            if (seen.isNotEmpty()) {
                workspace.inbox.notifications.observe(inboxRef, seen.toList())
                reportedNotifications.addAll(seen)
            }
            delay(notificationDwell.nextDelay(now) ?: break)
        }
    }
    val readVisibility = remember(uid, inboxRef) { TeamReadVisibility() }
    val bridges = remember(history, uid, conversation.kind) {
        if (conversation.kind != "bot_dm") emptySet() else history.filter {
            com.lingxi.code.inbox.InboxReadPolicy.bridge(it.recalled, it.authorKind, it.authorUid, uid)
        }.mapTo(mutableSetOf()) { it.seq }
    }
    LaunchedEffect(uid, inboxRef, initial, visibleSeq, readThrough, foreground, readReady, online, bridges) {
        if (!initial || !foreground || !readReady || !online) {
            readVisibility.pause()
            return@LaunchedEffect
        }
        while (true) {
            val now = android.os.SystemClock.elapsedRealtime()
            readVisibility.observe(readThrough, visibleSeq, now, bridges)?.let { through ->
                workspace.messagingModel.markRead(conversationId, through, automatic = true, observed = inboxRow, observedDirectory = directoryRead)
            }
            delay(readVisibility.nextDelay(now) ?: break)
        }
    }
    var jumpAfterLoad by remember(conversationId) { mutableStateOf(false) }
    LaunchedEffect(jumpAfterLoad, messaging.loadingHistory, stream.lastOrNull()?.key) {
        if (jumpAfterLoad && !messaging.loadingHistory && thread?.hasLater != true) {
            listState.scrollToItem(maxOf(0, stream.lastIndex))
            jumpAfterLoad = false
        }
    }

    // Reply and edit targets; the unsent text lives in the workspace draft of this conversation.
    val draft = workspace.draft(conversationId)
    var editingId by remember(conversationId) { mutableStateOf<String?>(null) }
    val replyTo = draft.replyToId?.let { byId[it] }?.takeIf { row ->
        if (postId == null) !row.channelPost && row.postId == null else row.id == postId || row.postId == postId
    } ?: activePost.takeIf { draft.answer == null }
    val editing = editingId?.let { byId[it] }.takeIf { draft.answer == null }
    var composerFocusRequest by remember(uid, inboxRef) { mutableIntStateOf(0) }
    val fileKey = workspace.draftKey(conversationId)
    fun setDraft(next: ComposerDraft) {
        if (workspace.draftKey(conversationId) == fileKey && workspace.draft(conversationId).answer == draft.answer)
            workspace.setDraft(conversationId, next)
    }
    LaunchedEffect(scrollTarget, stream, initial) {
        val target = scrollTarget ?: return@LaunchedEffect
        if (!initial) return@LaunchedEffect
        val index = stream.indexOfFirst { it is StreamItem.Msg && it.message.id == target }
        if (index >= 0) {
            listState.scrollToItem(index)
            scrollTarget = null
            if (target == notificationMessage) onNotificationMessageHandled()
        }
    }
    fun showPost(id: String?) {
        notificationPostAnchor = null
        scrollTarget = null
        startId = null
        openedPost = id
        editingId = null
        if (draft.answer == null) setDraft(draft.copy(replyToId = null))
    }
    BackHandler(enabled = postId != null) { showPost(null) }
    val canCompose = editing != null || if (postId == null) conversation.canSendInChannel(uid, reply = false)
        else activePost?.let { conversation.canReplyTo(uid, it) } == true
    val memberNames = remember(members) {
        buildMap { for (member in members) putIfAbsent(member.uid, member.displayName) }
    }
    val botsById = remember(bots) {
        buildMap { for (bot in bots) putIfAbsent(bot.sharedBotId, bot) }
    }
    val tasksById = remember(messaging.tasks) {
        buildMap { for (task in messaging.tasks) putIfAbsent(task.taskId, task) }
    }
    val messagesByWait = remember(messages) {
        buildMap<String, MutableList<TeamMessage>> {
            for (message in messages) message.waitId?.let { getOrPut(it) { mutableListOf() }.add(message) }
        }
    }
    val visualizationKinds = setOf("channel", "dm", "bot_dm")
    val conversations = messaging.cache?.conversations.orEmpty()
    val forwardTargets = remember(conversations, uid) {
        lazy {
            val principal = "user:$uid"
            conversations.filter { it.kind in visualizationKinds && principal in it.participants }
        }
    }
    fun personName(id: String) = memberNames[id]?.takeIf { it.isNotEmpty() } ?: if (id == uid) strings.you else strings.member
    // U3: the signed-in person reads "You" in the stream and in "Replying to", whatever their display name.
    val you = stringResource(R.string.teams_you)
    fun authorOf(message: TeamMessage): String = when {
        message.authorKind == "task" -> message.authorDisplayName.orEmpty()
        message.authorKind == "shared_bot" -> message.authorDisplayName ?: message.sharedBotId?.let(botsById::get)?.name ?: strings.bot
        message.authorKind == "user" && message.authorUid == uid -> you
        else -> personName(message.authorUid)
    }
    val copyText = rememberCopyToClipboard(stringResource(R.string.teams_clip_message))
    // Why the Bot of a Bot DM stayed silent, for the person who maintains it: read from the Bot's log for this Chat, once, as soon as a task of the Bot has, and only
    // while there is a connection to read it over (it is read again when the connection returns).
    val reasonBot = TeamTriageRules.reasonBot(conversation, bots, viewer)
    val silent = reasonBot?.let { TeamTriageRules.silentTasks(messaging.tasks, it.sharedBotId) }.orEmpty()
    LaunchedEffect(conversationId, reasonBot?.sharedBotId, silent, messaging.offline) {
        if (reasonBot != null && silent.isNotEmpty() && !messaging.offline) workspace.messagingModel.loadTriageReasons(reasonBot.sharedBotId, conversationId, silent)
    }
    var reviewing by remember(conversation.id) { mutableStateOf<String?>(null) }
    reviewing?.let { taskId ->
        TeamOperationsDialog(taskId, workspace.messagingModel, TeamOperationRules.maintains(taskId, messaging.tasks, bots, viewer), members) { reviewing = null }
    }
    val pendingWaits = remember(cache?.outbox) { TeamTaskActions.pendingWaitIds(cache?.outbox.orEmpty()) }
    val answerAvailable = online && draft.answer?.verified(replyTo, conversation, tasksById, viewer, pendingWaits, tick.value) == true
    val carriesFiles = editing == null && draft.answer == null
    val draftFiles by workspace.draftFiles.collectAsState()
    val fileRefusals by workspace.fileRefusals.collectAsState()
    val files = if (carriesFiles) draftFiles[fileKey].orEmpty() else emptyList()
    val canShareResources = online && postId == null && canCompose && "user:$uid" in conversation.participants
    val canAddResources = canShareResources && carriesFiles
    var showDataset by remember(uid, inboxRef) { mutableStateOf(false) }
    var showVisualization by remember(uid, inboxRef) { mutableStateOf(false) }
    val messagingModel = workspace.messagingModel
    val taskCard: @Composable (TeamTask, (() -> Unit)?) -> Unit = { task, reply ->
        val bot = botsById[task.sharedBotId]
        val heldRow = if (task.state == "awaiting_approval") held.list.row(task.taskId) else null
        if (heldRow != null) TeamHeldCard(heldRow, held.list.now, held, botName = bot?.name ?: strings.bot)
        else TeamTaskCard(
            task, bot?.name ?: strings.bot, { messagingModel.openArtifact(it) }, { messagingModel.refreshTask(it) },
            viewer = viewer, maintainer = bot?.maintainer, bots = bots, tasks = messaging.tasks,
            recipientName = task.wait?.let { personName(it.recipient.uid) }.orEmpty(),
            onCancel = { messagingModel.cancelTask(it) }, onReply = reply, onReview = { reviewing = it },
            reason = messaging.triageReasons[task.taskId],
        )
    }
    var visualizationAudience by remember(uid, inboxRef, messagingModel) { mutableStateOf<JSONObject?>(null) }
    LaunchedEffect(inboxRef, messagingModel, canShareResources, conversation.kind) {
        visualizationAudience = null
        if (canShareResources && conversation.kind in visualizationKinds) {
            visualizationAudience = try { messagingModel.visualization(conversationId, objectOf("action" to "audience")) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { null }
        }
    }
    LaunchedEffect(canAddResources) {
        if (!canAddResources) {
            showDataset = false
            showVisualization = false
        }
    }
    if (com.lingxi.code.distribution.datasetManagement && canAddResources && showDataset) {
        TeamDatasetShareDialog(conversation, messagingModel, ::personName) { showDataset = false }
    }
    if (canAddResources && showVisualization) visualizationAudience?.let { audience ->
        TeamVisualizationComposer(conversationId, messagingModel, ::personName, audience, close = { showVisualization = false })
    }
    val pictures = remember(workspace, uid, inboxRef, conversationId, messaging.cache?.generation) { TeamThumbnailCache<androidx.compose.ui.graphics.ImageBitmap>() }

    Column(
        modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainerLowest),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (postId != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { showPost(null) }) { Text(stringResource(R.string.teams_settings_channel_posts)) }
                if (postLoading) CircularProgressIndicator(Modifier.size(18.dp))
                else if (postFailure) TextButton(enabled = online, onClick = { postRefresh++ }) { Text(stringResource(R.string.common_retry)) }
                else if (postPage?.next != null) {
                    TextButton(enabled = online, onClick = { scope.launch { loadPost(postId, older = true) } }) {
                        Text(stringResource(R.string.teams_messages_earlier))
                    }
                }
                if (notificationPostAnchor != null) {
                    TextButton(onClick = { notificationPostAnchor = null; scrollTarget = null }) {
                        Text(stringResource(R.string.teams_jump_latest))
                    }
                }
            }
        }
        Box(Modifier.weight(1f).widthIn(max = ConversationContentWidth).fillMaxWidth()) {
            if (!historyReady && outbox.isEmpty()) Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text(stringResource(R.string.teams_loading_messages), color = MaterialTheme.colorScheme.onSurfaceVariant) }
            else if (messages.isEmpty() && outbox.isEmpty() && missingPosts.isEmpty() && stream.none { it is StreamItem.Run || it is StreamItem.Held }) TeamsMessageState(stringResource(R.string.teams_preview_none), body = stringResource(R.string.teams_empty_thread_hint))
            else LazyColumn(
                Modifier.fillMaxSize().nestedScroll(openingScroll).testTag(TeamsTags.STREAM),
                state = listState,
                contentPadding = PaddingValues(vertical = 8.dp),
                verticalArrangement = Arrangement.Bottom,
            ) {
                items(stream, key = { it.key }) { item ->
                    when (item) {
                        StreamItem.Notice -> Text(stringResource(R.string.teams_disclosure), Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        StreamItem.Later -> TextButton(
                            onClick = {
                                manualScroll = true
                                startId = null
                                requestedPage = newestSeq + 1
                                workspace.messagingModel.loadBotPage(conversationId, newestSeq + 1)
                            },
                            enabled = online && !messaging.loadingHistory,
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(stringResource(R.string.teams_live_load_more)) }
                        StreamItem.Earlier -> TextButton(
                            onClick = {
                                manualScroll = true
                                if (start > 0) startId = messages.getOrNull(maxOf(0, start - 50))?.id
                                else { loadOlderAt = messages.firstOrNull()?.seq; workspace.messagingModel.loadEarlier(conversationId) }
                            },
                            enabled = !messaging.loadingHistory,
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(stringResource(R.string.teams_messages_earlier)) }
                        is StreamItem.Day -> Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                            Surface(shape = CircleShape, color = MaterialTheme.colorScheme.surfaceContainer) {
                                Text(
                                    dayLabelText(item.row.kind, item.row.atMs),
                                    Modifier.padding(horizontal = 11.dp, vertical = 4.dp).semantics { heading() },
                                    style = MaterialTheme.typography.labelMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        }
                        StreamItem.NewMessages -> NewMessagesDivider()
                        is StreamItem.OpenPost -> TextButton(onClick = { showPost(item.postId) }) {
                            Text(stringResource(R.string.teams_settings_channel_open_thread))
                        }
                        is StreamItem.Run -> Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) { taskCard(item.task, null) }
                        is StreamItem.Msg -> Column {
                            MessageCell(
                                item, uid, viewer, pendingWaits, ::personName, conversation, messaging, tick, byId, ::authorOf, workspace, pictures,
                                botsById = botsById, tasksById = tasksById, messagesByWait = messagesByWait, forwardTargets = forwardTargets,
                                onReply = {
                                    val awaitingAnswer = TeamTaskActions.answerableWait(it, tasksById, viewer, pendingWaits) != null
                                    if (postId == null && it.channelPost) showPost(it.id)
                                    if (postId != null || !it.channelPost || awaitingAnswer || it.isRestrictedQuestion) {
                                        setDraft(draft.replyingTo(it, conversation, uid, awaitingAnswer))
                                        editingId = null
                                        composerFocusRequest++
                                    }
                                },
                                onEdit = { if (draft.answer == null) { editingId = it.id; setDraft(draft.copy(replyToId = null)); composerFocusRequest++ } },
                                onRecall = onRecall, onCopy = { copyText(it.text) }, onArtifact = { workspace.messagingModel.openArtifact(it) }, onRefreshTask = { workspace.messagingModel.refreshTask(it) },
                                onDecideWait = { waitId, taskId, approve, ids -> workspace.messagingModel.decideWait(waitId, taskId, approve, ids) },
                                taskCard = taskCard,
                            )
                            val scheduleId = item.message.chatScheduleId.takeIf { !item.message.recalled && item.message.authorKind == "shared_bot" }
                            if (scheduleId != null && onScheduleLink != null) {
                                TextButton(onClick = { onScheduleLink(scheduleId) }, modifier = Modifier.testTag("teams.schedule.receipt.$scheduleId")) {
                                    Text(stringResource(R.string.teams_chat_schedule_open))
                                }
                            }
                            if (postId == null && item.message.channelPost) {
                                TextButton(onClick = { showPost(item.message.id) }) { Text(stringResource(R.string.teams_settings_channel_open_thread)) }
                            }
                            if (item.message.id == receiptMessage) Text(
                                stringResource(R.string.inbox_read_receipt),
                                Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                                style = MaterialTheme.typography.labelSmall, textAlign = TextAlign.End,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        is StreamItem.Held -> TeamHeldCell(item.row, heldList.now, held, bots.firstOrNull { it.sharedBotId == item.row.reply.sharedBotId }, strings)
                        is StreamItem.Local -> {
                            val changeId = outboxPayload(item.intent).getString("changeId")
                            val canRetryMode = !messaging.directoryCached && conversation.kind == "channel" &&
                                conversation.canSendInChannel(uid, reply = false) && canRetryChannelMode(item.intent,
                                    conversation.channelPosting.mode, conversation.channelGeneration("user:$uid"))
                            val canRestore = draft == ComposerDraft() && files.isEmpty() && recoverChannelDraft(item.intent) != null
                            LocalCommandRow(item, tick, onCopy = copyText, onDiscard = { workspace.messagingModel.discard(changeId) },
                                onRetryMode = if (canRetryMode) ({
                                    workspace.messagingModel.confirmChannelModeRetry(conversationId, changeId)
                                }) else null,
                                onRestore = if (canRestore) ({
                                    scope.launch {
                                        try {
                                            if (workspace.restoreFailedDraft(conversationId, item.intent)) composerFocusRequest++
                                        } catch (cancelled: CancellationException) { throw cancelled }
                                        catch (_: Exception) { restoreFailure = true }
                                    }
                                }) else null)
                        }
                    }
                }
            }
            if (initial && (!atBottom || thread?.hasLater == true)) Surface(
                onClick = {
                    if (thread?.hasLater == true) {
                        seekOnOpen = false
                        requestedPage = null
                        workspace.messagingModel.jumpLatest(conversationId)
                        jumpAfterLoad = true
                        startId = null
                    } else scope.launch {
                        if (reduceMotion) listState.scrollToItem(maxOf(0, stream.lastIndex)) else listState.animateScrollToItem(maxOf(0, stream.lastIndex))
                        unseen = 0
                    }
                },
                modifier = Modifier.align(Alignment.BottomEnd).padding(end = 12.dp, bottom = 12.dp).testTag(TeamsTags.PILL),
                shape = CircleShape,
                color = if (unseen > 0) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
                contentColor = if (unseen > 0) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurface,
                shadowElevation = 4.dp,
            ) { JumpPill(unseen) }
        }
        // The replies that wait could not be read: the cards would show no draft and no buttons, so say why.
        if (online && heldList.status == TeamHeldList.Status.Failed && heldList.error != null && heldList.error != messaging.error) TeamHeldReadFailure(heldList.error, onRetry = held::reload)
        if (conversation.kind == "bot_dm") bots.firstOrNull { it.sharedBotId == conversation.sharedBotId }?.let { bot ->
            val lock = TeamsComposeLogic.composerLock(uid, conversation.kind, conversation.participants, bots, messaging.botsLoaded, messaging.botsFailed, conversation.readers)
            TeamBotMemberInfo(
                bot, bots = bots, enabled = editing == null && draft == ComposerDraft() && files.isEmpty() && lock == ComposerLock.None,
                onExample = { example -> workspace.botEntryContext(uid)?.let { workspace.seedBotExample(it, conversationId, example) } },
                modifier = Modifier.widthIn(max = ConversationContentWidth).padding(horizontal = 16.dp), conversation = conversation,
            )
        }
        if (restoreFailure) TextButton(onClick = { restoreFailure = false }) {
            Text(stringResource(teamsErrorRes("UPLOAD_FAILED")))
        }
        if (canCompose) workspace.draftFailure(fileKey)?.let { failure ->
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(if (failure == DraftStorageFailure.Read) R.string.teams_draft_read_failed else R.string.teams_draft_write_failed),
                    modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.error,
                )
                TextButton(onClick = { workspace.retryDraft(conversationId, fileKey) }) { Text(stringResource(R.string.common_retry)) }
            }
        }
        val automatic = autoReplyRecipients(conversation, bots, uid)
        if (canCompose && automatic.isNotEmpty() && !com.lingxi.code.BuildConfig.INTERNAL_FEATURES) {
            val target = workspace.messagingModel.automaticTarget(conversationId, automatic)
            val revision by com.lingxi.code.safety.SharingConsent.revision.collectAsState()
            val shared = remember(target, revision) { com.lingxi.code.safety.SharingConsent.grantId(target) != null }
            TextButton(onClick = {
                if (shared) com.lingxi.code.safety.SharingConsent.revoke(target)
                else com.lingxi.code.safety.SharingConsent.admit(target = target)
            }) { Text(stringResource(if (shared) R.string.safety_auto_stop else R.string.safety_auto_start)) }
        }
        if (canCompose) androidx.compose.runtime.key(fileKey, draft.answer, editing?.id) { TeamComposer(
            conversation = conversation, label = label, uid = uid, messaging = messaging, draft = draft, members = members,
            replyTo = replyTo, editing = editing, replyAuthor = replyTo?.let(::authorOf).orEmpty(),
            onDraft = ::setDraft, onCancelReply = { setDraft(draft.cancelReply()) }, onCancelEdit = { editingId = null },
            speechModel = workspace.messagingModel, postReply = postId != null,
            voiceTarget = "$fileKey:${draft.answer?.waitId.orEmpty()}", answerAvailable = answerAvailable,
            readDraft = { workspace.draft(conversationId) },
            modifier = Modifier.widthIn(max = ConversationContentWidth),
            onAddData = if (com.lingxi.code.distribution.datasetManagement && canAddResources) ({ showDataset = true }) else null,
            onAddVisualization = if (canAddResources && visualizationAudience != null) ({ showVisualization = true }) else null,
            focusRequest = composerFocusRequest,
            onSend = send@{ text, targets, mentions, formats, done ->
                val editingMessage = editing
                val submittedDraft = workspace.draft(conversationId)
                if (workspace.draftKey(conversationId) != fileKey || submittedDraft.answer != draft.answer) return@send
                val answer = submittedDraft.answer
                if (answer != null && !answerAvailable || answer == null && editingMessage == null && replyTo?.isRestrictedQuestion == true) return@send
                // The files are this conversation's draft's, read at the moment of sending: no other conversation's are ever sent here.
                val sending = if (editingMessage == null && answer == null) workspace.draftFiles.value[workspace.draftKey(conversationId)].orEmpty() else emptyList()
                workspace.messagingModel.queue(if (editingMessage == null) "create" else "edit", text, editingMessage?.id, if (editingMessage == null) replyTo?.id else null, if (answer == null) targets else emptyList(),
                    files = sending, conversationId = conversationId, answer = answer, mentionEntities = mentions.takeIf { it.isNotEmpty() || editingMessage?.mentionEntities?.isNotEmpty() == true },
                    formats = formats.takeIf { it.isNotEmpty() || editingMessage?.formats?.isNotEmpty() == true }) {
                    workspace.filesSent(conversationId, sending.map { it.uploadId })
                    if (editingMessage != null) {
                        editingId = null
                    } else if (workspace.draft(conversationId) == submittedDraft) {
                        done()
                        setDraft(answer?.original ?: ComposerDraft())
                    }
                }
            },
            files = files, refusals = if (carriesFiles) fileRefusals[fileKey].orEmpty() else emptyList(),
            onChooseFiles = if (carriesFiles) ({ chosen -> workspace.addFiles(conversationId, chosen) }) else null,
            onRemoveFile = { workspace.removeFile(conversationId, it) }, onRetryFile = { workspace.retryFile(conversationId, it) },
            onDismissRefusals = { workspace.dismissRefusals(conversationId) },
        ) } else if (conversation.kind == "channel") Text(
            stringResource(R.string.teams_settings_channel_posting_denied),
            Modifier.padding(16.dp), style = MaterialTheme.typography.bodyMedium,
        )
    }
}

private fun LazyListState.isAtBottom(): Boolean {
    val info = layoutInfo
    val last = info.visibleItemsInfo.lastOrNull() ?: return true
    return last.index >= info.totalItemsCount - 1 && last.offset + last.size <= info.viewportEndOffset + 4
}

@Composable
private fun JumpPill(unseen: Int) {
    Row(
        Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        Icon(
            Icons.Outlined.ArrowDownward,
            if (unseen == 0) stringResource(R.string.teams_jump_latest) else null,
            Modifier.size(18.dp),
        )
        if (unseen > 0) Text(stringResource(R.string.teams_new_messages_pill_fmt, unseen), style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
private fun NewMessagesDivider() {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).testTag(TeamsTags.UNREAD_DIVIDER), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
        Text(stringResource(R.string.teams_new_messages_divider), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
    }
}

/**
 * Text and attachments share a bubble. Bot replies use the Agent Chat Markdown renderer, with their
 * task and approval cards in the same reading column. Interactive attachments and cards retain their own semantics.
 */
@Composable
private fun MessageCell(
    item: StreamItem.Msg, uid: String, viewer: TeamMemberRef, pendingWaits: Set<String>, personName: (String) -> String, conversation: TeamMessageConversation,
    messaging: TeamMessagingState, tick: androidx.compose.runtime.State<Long>, byId: Map<String, TeamMessage>, authorOf: (TeamMessage) -> String,
    workspace: TeamsWorkspace, pictures: TeamThumbnailCache<androidx.compose.ui.graphics.ImageBitmap>,
    botsById: Map<String, TeamBotCard>, tasksById: Map<String, TeamTask>, messagesByWait: Map<String, List<TeamMessage>>,
    forwardTargets: Lazy<List<TeamMessageConversation>>,
    onReply: (TeamMessage) -> Unit, onEdit: (TeamMessage) -> Unit, onRecall: (TeamMessage) -> Unit, onCopy: (TeamMessage) -> Unit,
    onArtifact: (String) -> Unit, onRefreshTask: (String) -> Unit,
    onDecideWait: (waitId: String, taskId: String, approve: Boolean, ids: TeamDecisionIds) -> Unit,
    taskCard: @Composable (TeamTask, (() -> Unit)?) -> Unit,
) {
    val message = item.message
    var menu by remember { mutableStateOf(false) }
    val own = message.authorKind == "user" && message.authorUid == uid
    val canAct = !message.recalled
    val answerable = TeamTaskActions.answerableWait(message, tasksById, viewer, pendingWaits) != null
    val canReply = conversation.canReplyTo(uid, message) && (!message.isRestrictedQuestion || answerable)
    val reply = stringResource(R.string.teams_message_reply)
    val edit = stringResource(R.string.teams_message_edit)
    val recall = stringResource(R.string.teams_message_recall)
    val copy = stringResource(R.string.chat_message_copy)
    // A decision on a Bot's request is not text to rewrite or take back.
    val editable = canAct && own && message.kind == "text" && message.decision == null
    val canEditText = editable && message.visualization == null && !(message.waitId != null && message.artifactId != null)
    val request = message.approvalRequest
    // The service writes an approval request and the reply to it in English; they are shown in the viewer's language.
    val body = when {
        request != null -> stringResource(R.string.teams_approval_request_fmt, request.title)
        message.authorKind == "user" && message.waitId != null && message.decision != null -> stringResource(if (message.decision) R.string.teams_approval_reply_approved else R.string.teams_approval_reply_declined)
        else -> message.text
    }
    val card = message.sharedBotId?.let(botsById::get)
    val bot = message.authorKind == "shared_bot"
    val haptics = LocalHapticFeedback.current
    Box {
        Row(
            Modifier.widthIn(max = 832.dp).fillMaxWidth().align(Alignment.TopCenter)
                .padding(horizontal = 12.dp).padding(top = if (item.grouped) 1.dp else 8.dp, bottom = 1.dp)
                .testTag(TeamsTags.message(message.id)),
            horizontalArrangement = if (own) Arrangement.End else Arrangement.spacedBy(8.dp),
        ) {
            if (own) Spacer(Modifier.width(36.dp))
            else if (item.grouped) Spacer(Modifier.size(32.dp))
            else if (bot) BotAvatar(card?.avatarId ?: message.sharedBotId ?: "shared_bot", 32.dp)
            else PersonAvatar(message.authorTaskId ?: message.authorUid, authorOf(message), 32.dp)
            Column(
                Modifier.weight(1f, fill = bot)
                    .widthIn(max = if (bot) 704.dp else 544.dp),
                horizontalAlignment = if (own) Alignment.End else Alignment.Start,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Column(
                    Modifier
                        .then(if (bot) Modifier.padding(vertical = 3.dp) else Modifier.teamBubble(own, item.grouped))
                        .then(if (canAct) Modifier.pointerInput(message.id) {
                            detectTapGestures(onLongPress = {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                menu = true
                            })
                        } else Modifier),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Column(
                        Modifier.semantics(mergeDescendants = true) {
                            if (canAct) customActions = buildList {
                                if (canReply) add(CustomAccessibilityAction(reply) { onReply(message); true })
                                if (editable) {
                                    if (canEditText) add(CustomAccessibilityAction(edit) { onEdit(message); true })
                                    add(CustomAccessibilityAction(recall) { onRecall(message); true })
                                }
                                if (message.text.isNotEmpty()) add(CustomAccessibilityAction(copy) { onCopy(message); true })
                            }
                        },
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        if (!item.grouped) Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(authorOf(message), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                            if (message.authorKind == "shared_bot") BotTag()
                        }
                        message.replyTo?.let { id ->
                            val source = byId[id]
                            Row(
                                Modifier.clip(RoundedCornerShape(5.dp))
                                    .background(MaterialTheme.colorScheme.primary.copy(alpha = OWN_MESSAGE_TINT))
                                    .padding(horizontal = 6.dp, vertical = 3.dp)
                                    .height(androidx.compose.foundation.layout.IntrinsicSize.Min),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(Modifier.width(2.dp).fillMaxSize().background(MaterialTheme.colorScheme.primary))
                                Column {
                                    if (source != null) Text(
                                        authorOf(source), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold,
                                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        when {
                                            source == null -> stringResource(R.string.teams_message_reply)
                                            source.recalled -> stringResource(R.string.teams_message_recalled)
                                            else -> TeamsComposeLogic.snippet(TeamAttachments.said(source.text, source.files.map { it.name }))
                                        },
                                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 2, overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                        if (message.recalled) Text(stringResource(R.string.teams_message_recalled), style = MaterialTheme.typography.bodyMedium, fontStyle = FontStyle.Italic, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        else if (message.text.isEmpty() && message.files.isNotEmpty()) Unit // A message of files alone has no text line.
                        else if (TeamsBotText.rendersMarkdown(message.authorKind, message.recalled)) AIText(markdown = body, modifier = Modifier.fillMaxWidth().testTag("teams.message.body.${message.id}"), onOpenLink = rememberTeamBotLinkOpener())
                        else if (message.mentionEntities.isEmpty() && message.formats.isEmpty()) Text(body, style = LocalMessageStyle.current)
                        else Text(styledTeamMessage(body, message.mentionEntities, message.formats), style = LocalMessageStyle.current)
                        val edited = message.editedAt != null && !message.recalled
                        val time = TeamsStreamLogic.formatClock(message.createdAtMs)
                        if (edited || time.isNotEmpty()) Row(
                            Modifier.align(if (bot) Alignment.Start else Alignment.End),
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            val style = MaterialTheme.typography.labelSmall
                            val color = MaterialTheme.colorScheme.onSurfaceVariant
                            if (edited) Text(stringResource(R.string.teams_message_edited), style = style, color = color)
                            if (time.isNotEmpty()) Text(time, style = style, color = color)
                        }
                    }
                    // Attachments and their controls remain reachable independently of the message text.
                    val controlsVoice = bot && card?.maintainer == viewer
                    val voice = message.voiceReply
                    val voiceTask = message.taskId
                    if (!message.recalled && voiceTask != null && voice != null && voice.state in setOf("pending", "failed")) {
                        val now = tick.value
                        val pendingVoice = voice.state == "pending" && voice.expiresAt > now
                        val scope = rememberCoroutineScope()
                        var busy by remember(message.changeId) { mutableStateOf(false) }
                        var retryFailed by remember(message.changeId) { mutableStateOf(false) }
                        Text(stringResource(if (pendingVoice) R.string.teams_bot_voice_pending
                            else if (retryFailed) R.string.teams_bot_voice_retry_failed else R.string.teams_bot_voice_failed),
                            style = MaterialTheme.typography.bodySmall)
                        if (!pendingVoice && voice.retryUntil > now && (controlsVoice || tasksById[voiceTask]?.requester == viewer)) {
                            TextButton(enabled = !busy && !messaging.offline, onClick = {
                                busy = true
                                scope.launch {
                                    try { workspace.messagingModel.retryReplyVoice(voiceTask, message.changeId, conversation.id) }
                                    catch (cancelled: CancellationException) { throw cancelled }
                                    catch (_: Exception) { busy = false; retryFailed = true }
                                }
                            }) { Text(stringResource(R.string.teams_bot_voice_retry)) }
                        }
                    }
                    if (message.files.isNotEmpty()) TeamMessageFiles(message,
                        own || (controlsVoice && voice?.state == "ready"), workspace, pictures)
                    if (!message.recalled) message.visualization?.let { visualization ->
                        messaging.cache?.let { cache ->
                            val identity = VisualizationBundleKey(cache.uid, cache.teamId, cache.generation,
                                conversation.channelGeneration("user:$uid"), conversation.id, visualization.page, visualization.version)
                            androidx.compose.runtime.key(identity) {
                                TeamVisualizationCard(visualization, identity, workspace.messagingModel, online = !messaging.offline,
                                    destinations = forwardTargets.value, person = personName)
                            }
                        }
                    }
                    if (com.lingxi.code.distribution.datasetManagement && !message.recalled) (message.resourceRef as? DatasetResourceRef.PageVersion)?.let { reference ->
                        val context = androidx.compose.ui.platform.LocalContext.current
                        val url = TeamShareLinks.datasetPage(com.lingxi.code.apps.LocalAppDatasetAccess.origin, reference)
                        if (url == null) Text(stringResource(R.string.teams_data_unavailable))
                        else TextButton(onClick = { com.lingxi.code.apps.LocalAppBrowser.open(context, url) }) {
                            Text(stringResource(R.string.teams_dataset_open_page))
                        }
                    }
                    // A page opens in the browser, and a provider is not something a message opens: mobile never reads one.
                    if (com.lingxi.code.distribution.datasetManagement && !message.recalled && message.resourceRef !is DatasetResourceRef.PageVersion && message.resourceRef !is DatasetResourceRef.Provider) {
                        val reference = message.resourceRef
                        val grant = message.resourceGrant
                        if (reference != null && grant != null) TeamDatasetButton(reference, grant, conversation.id, workspace.messagingModel)
                    }
                    // What the Bot's model was given, as the service checked it.
                    if (!message.recalled && message.readFiles.isNotEmpty()) Text(stringResource(R.string.teams_files_read_fmt, message.readFiles.joinToString(", ") { it.name }), Modifier.testTag("teams.message.read.${message.id}"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                val requestTask = message.taskId
                if (request != null && message.waitId != null && requestTask != null) {
                    val state = TeamTaskActions.approvalState(message.waitId, tasksById[requestTask], viewer, messagesByWait[message.waitId].orEmpty())
                    val decider = when (state) { is TeamApprovalState.Waiting -> personName(state.uid); is TeamApprovalState.Approved -> personName(state.uid); is TeamApprovalState.Declined -> personName(state.uid); else -> "" }
                    TeamApprovalCard(request, message.waitId, state, decider) { approve, ids -> onDecideWait(message.waitId, requestTask, approve, ids) }
                }
                val taskIds = item.taskIds
                taskIds.forEach { taskId ->
                    val task = tasksById[taskId]
                    if (task != null) taskCard(task, if (canReply && answerable && message.taskId == taskId) ({ onReply(message) }) else null)
                    else TextButton(onClick = { onRefreshTask(taskId) }) { Text(stringResource(R.string.teams_task_view)) }
                }
                message.artifactId?.takeUnless { id -> taskIds.any { tasksById[it]?.artifactId == id } }?.let { id ->
                    TextButton(onClick = { onArtifact(id) }) { Text(stringResource(R.string.teams_artifact_open)) }
                }
            }
        }
        var report by remember(message.id) { mutableStateOf<ReportKind?>(null) }
        report?.let { kind ->
            val reference = when (kind) {
                ReportKind.USER -> message.authorUid
                ReportKind.BOT -> message.sharedBotId.orEmpty()
                else -> message.id
            }
            ReportDialog(kind, reference) { report = null }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            if (canReply) {
                DropdownMenuItem(text = { Text(reply) }, onClick = { menu = false; onReply(message) })
            }
            if (editable) {
                if (canEditText) DropdownMenuItem(text = { Text(edit) }, onClick = { menu = false; onEdit(message) })
                DropdownMenuItem(text = { Text(recall, color = MaterialTheme.colorScheme.error) }, onClick = { menu = false; onRecall(message) })
            }
            if (message.text.isNotEmpty()) DropdownMenuItem(text = { Text(copy) }, onClick = { menu = false; onCopy(message) })
            if (!own && !message.recalled) {
                val content = if (bot) ReportKind.AI else ReportKind.MESSAGE
                val author = if (bot) ReportKind.BOT else ReportKind.USER
                for (kind in listOf(content, author)) {
                    DropdownMenuItem(text = { Text(stringResource(kind.label)) }, onClick = { menu = false; report = kind })
                }
            }
        }
    }
}

@Composable
private fun Modifier.teamBubble(own: Boolean, grouped: Boolean): Modifier {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(
        topStart = if (grouped && !own) 6.dp else 16.dp,
        topEnd = if (grouped && own) 6.dp else 16.dp,
        bottomEnd = 16.dp,
        bottomStart = 16.dp,
    )
    return clip(shape).background(colors.surfaceContainer)
        .then(if (own) Modifier.background(colors.primary.copy(alpha = OWN_MESSAGE_TINT)) else Modifier)
        .padding(horizontal = 11.dp, vertical = 6.dp)
}

/** "Bot" beside a Bot's name, on its secondary container so the two never read as one word. */
@Composable
internal fun BotTag() {
    Text(
        stringResource(R.string.teams_bot_tag), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSecondaryContainer, maxLines = 1,
        modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(MaterialTheme.colorScheme.secondaryContainer).padding(horizontal = 4.dp, vertical = 1.dp),
    )
}

private fun styledTeamMessage(
    body: String,
    mentions: List<TeamMentionEntity>,
    formats: List<TeamMessageFormat>,
) = buildAnnotatedString {
    append(body)
    for (entity in TeamMentionEntity.valid(mentions, body)) {
        addStyle(SpanStyle(fontWeight = FontWeight.SemiBold), entity.offset, entity.offset + entity.length)
    }
    if (TeamMessageFormat.valid(formats, body)) {
        for (run in formats) addStyle(run.span(), run.offset, run.end)
    }
}

/** A queued command or a sent message awaiting its transcript row. */
@Composable
private fun LocalCommandRow(
    item: StreamItem.Local, tick: androidx.compose.runtime.State<Long>, onCopy: (String) -> Unit, onDiscard: () -> Unit,
    onRetryMode: (() -> Unit)? = null, onRestore: (() -> Unit)? = null,
) {
    val intent = item.intent
    val failed = intent.has("error")
    val attempted = intent.optBoolean("attempted")
    val payload = intent.optJSONObject("payload") ?: intent
    val body = if (payload.optString("operation") == "recall") stringResource(R.string.teams_message_recall) else TeamAttachments.said(payload.getString("text"), TeamAttachments.names(intent))
    val status = when {
        failed -> stringResource(teamsErrorRes(intent.getString("error")))
        attempted -> stringResource(R.string.teams_message_confirming)
        else -> stringResource(R.string.teams_message_pending)
    }
    val canDiscard = !item.acknowledged && !(attempted && !failed) && intent.optLong("leaseUntil") <= tick.value
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.widthIn(max = 832.dp).fillMaxWidth().padding(start = 48.dp, end = 12.dp, top = 8.dp, bottom = 1.dp)) {
            Column(
                Modifier.widthIn(max = 544.dp).align(Alignment.CenterEnd).teamBubble(own = true, grouped = false),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (body.isNotEmpty()) {
                    val mentions = TeamMentionEntity.parse(payload.optJSONArray("mentionEntities"), body)
                    val formats = TeamMessageFormat.parse(payload.optJSONArray("formats"), body)
                    Text(styledTeamMessage(body, mentions, formats), style = LocalMessageStyle.current)
                }
                if (item.acknowledged) {
                    Icon(Icons.Outlined.Check, contentDescription = stringResource(R.string.teams_message_sent), modifier = Modifier.align(Alignment.End).size(14.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant)
                } else {
                    Text(status, style = MaterialTheme.typography.labelSmall, color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (onRetryMode != null) TextButton(onClick = onRetryMode) { Text(stringResource(R.string.common_retry)) }
                if (onRestore != null) TextButton(onClick = onRestore) { Text(stringResource(R.string.chat_restore_unsent_message)) }
                if ((intent.optString("error") == "MENTION_TARGET_REQUIRED" || recoverChannelDraft(intent) != null) &&
                    payload.optString("text").isNotEmpty()) {
                    TextButton(onClick = { onCopy(payload.getString("text")) }) { Text(stringResource(R.string.chat_message_copy)) }
                }
                if (canDiscard) TextButton(onClick = onDiscard) { Text(stringResource(R.string.teams_message_discard)) }
            }
        }
    }
}
