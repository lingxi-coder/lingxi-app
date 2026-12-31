package com.lingxi.code.friends

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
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
import androidx.compose.material.icons.outlined.PersonOutline
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lingxi.code.R
import com.lingxi.code.components.PageTopBar
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.FriendsRequest
import com.lingxi.code.tabs.LocalTabHost
import com.lingxi.code.tabs.LocalWideLayout
import com.lingxi.code.tabs.OnTabReselected
import com.lingxi.code.teams.TeamsMessageState
import com.lingxi.code.teams.TeamsWorkspace
import com.lingxi.code.theme.rememberReduceMotion
import kotlinx.coroutines.delay

/**
 * Messages and Friends share the app-level [FriendsWorkspace] and keep separate navigation stacks.
 * A [request] (a friend link or a push) waits for sign-in, acts once and is handed back
 * through [onRequestHandled]; it never redeems, accepts or sends anything by itself.
 *
 * Messages supplies [conversations] as its root, with a shortcut to contacts. Friends starts at contacts.
 *
 * Phone: the list is the root; the other screens are pushed above it (the tab bar hides while one is open). Wide (>= 840 dp): the list
 * on the left, whatever is pushed on the right.
 *
 * Joining a Team invitation (D27) stays in Friends: [onTeamJoined] runs once it succeeded and refreshes the Teams list, where the team now
 * appears, as a link join does; by default that is the process-wide Teams workspace.
 */
@Composable
internal fun FriendsTab(
    request: FriendsRequest?, onRequestHandled: (Long) -> Unit,
    conversations: (@Composable (FriendsRootActions) -> Unit)? = null,
    modifier: Modifier = Modifier, workspaceOverride: FriendsWorkspace? = null, onTeamJoined: (() -> Unit)? = null,
) {
    val tab = if (conversations == null) AppTab.Friends else AppTab.Messages
    val context = LocalContext.current
    val workspace = workspaceOverride ?: remember(context) { FriendsWorkspace.get(context.applicationContext) }
    val refreshTeams = onTeamJoined ?: { TeamsWorkspace.get(context.applicationContext).teamsModel.refresh() }
    val state by workspace.state.collectAsStateWithLifecycle()
    val inbox = if (workspaceOverride == null) remember(context) { com.lingxi.code.inbox.InboxController.get(context.applicationContext) } else null
    val inboxProjection = inbox?.projectedRows?.collectAsStateWithLifecycle()?.value.orEmpty()
    val projectedUnread = remember(inboxProjection, inbox, state.cards) {
        if (inbox == null) null else state.cards.mapNotNull { card ->
            val pair = card.pair ?: return@mapNotNull null
            val ref = com.lingxi.code.inbox.InboxRef("team", pair.teamId, FriendsLogic.CHAT_CONVERSATION_ID, pair.generation)
            card.uid to inbox.friendUnread(ref, FriendsLogic.unreadOf(card), card.manualUnread, card.lastSeq, card.lastReadSeq)
        }.toMap()
    }
    val link by workspace.link.state.collectAsStateWithLifecycle()
    val search by workspace.search.state.collectAsStateWithLifecycle()
    val host = LocalTabHost.current
    val wide = LocalWideLayout.current
    val listState = rememberLazyListState()
    var scrollTop by remember { mutableIntStateOf(0) }
    var scrollToRequests by remember { mutableIntStateOf(0) }

    // The pushed screens, newest last: "contacts", "add", "profile", "blocked" or "chat:<uid>". Saved as text so it survives the tab leaving composition.
    val uid = state.uid
    var focusedOffer by remember(uid) { mutableStateOf<String?>(null) }
    var routeOwner by rememberSaveable { mutableStateOf<String?>(null) }
    var stackText by rememberSaveable { mutableStateOf("") }
    var inboxConversation by rememberSaveable { mutableStateOf<String?>(null) }
    var inboxMessage by rememberSaveable { mutableStateOf<String?>(null) }
    val ownsRoute = uid != null && routeOwner == uid
    val stack = if (ownsRoute) stackText.split('\n').filter { it.isNotEmpty() } else emptyList()
    fun setStack(next: List<String>) {
        routeOwner = uid
        stackText = next.joinToString("\n")
        if (next.none { it.startsWith("chat:") }) {
            inboxConversation = null
            inboxMessage = null
        }
    }
    fun openPage(page: String) = setStack(if (wide) listOf(page) else if (page in stack) stack else stack + page)
    // A chat replaces Add friend, which led to it; beside the list (wide) it replaces whatever is in the pane.
    fun openChat(friendUid: String) {
        inboxConversation = null
        inboxMessage = null
        setStack(if (wide) listOf("chat:$friendUid") else stack.filterNot { it == "add" || it.startsWith("chat:") } + "chat:$friendUid")
    }
    fun close(page: String) = setStack(stack.filterNot { it == page })

    LaunchedEffect(uid) {
        if (uid != routeOwner) setStack(emptyList())
        if (uid == null) workspace.link.clear()
        else if (state.profile == null) workspace.loadProfile()
    }
    // The invitations' clock (D28): read when the tab is shown, when the app comes back to the front and once a minute while it stays, so the
    // time left and the live or expired state of every invitation are right without any document changing.
    LaunchedEffect(workspace) { while (true) { workspace.refreshClock(); delay(CLOCK_TICK_MS) } }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { workspace.refreshClock() }

    // A link or push waits for sign-in and, for a chat, for the first cards snapshot (D16).
    LaunchedEffect(request?.id, uid, state.cardsLoaded, state.cardsFailed) {
        val pending = request?.takeIf { it.tab == tab } ?: return@LaunchedEffect
        if (uid == null) return@LaunchedEffect
        when (val target = pending.link) {
            is FriendLink.Add -> { setStack(emptyList()); workspace.link.lookup(FriendProof.Code(target.code)) }
            FriendLink.Requests -> { focusedOffer = null; setStack(emptyList()); scrollToRequests++ }
            is FriendLink.Offer -> { focusedOffer = target.teamId; setStack(emptyList()); scrollToRequests++ }
            is FriendLink.Chat -> {
                if (state.cardsFailed && !state.cardsLoaded) {
                    onRequestHandled(pending.id)
                    workspace.chatUnavailable()
                    return@LaunchedEffect
                }
                if (!state.cardsLoaded) return@LaunchedEffect
                if (target.expectedTeam != null && state.cards.none { card ->
                    card.uid == target.uid && card.pair?.teamId == target.expectedTeam && card.pair?.generation == target.expectedGeneration
                }) {
                    onRequestHandled(pending.id)
                    setStack(emptyList())
                    workspace.chatUnavailable()
                    return@LaunchedEffect
                }
                if (state.friendCard(target.uid) != null) {
                    // Opened from a conversation row or a notification: Back leads to the conversations.
                    if (target.expectedTeam != null) setStack(emptyList())
                    openChat(target.uid)
                    inboxConversation = target.conversationId?.takeUnless { it == FriendsLogic.CHAT_CONVERSATION_ID }
                    inboxMessage = target.messageId
                } else { setStack(emptyList()); workspace.chatUnavailable() }
            }
            is FriendLink.Pair -> {
                if (!state.cardsLoaded) return@LaunchedEffect
                val friend = state.cards.firstOrNull { it.pair?.teamId == target.teamId }?.uid?.takeIf { state.friendCard(it) != null }
                if (friend != null) openChat(friend) else { setStack(emptyList()); workspace.chatUnavailable() }
            }
        }
        onRequestHandled(pending.id)
    }
    // Opening a friend link redeems nothing until the dialog is confirmed; a finished friendship opens its chat.
    LaunchedEffect(link.outcome) {
        val outcome = link.outcome
        if (outcome is FriendOutcome.NowFriends) { workspace.link.clear(); openChat(outcome.uid) }
    }

    val depth = stack.size
    LaunchedEffect(depth) { host.reportDepth(tab, depth) }
    BackHandler(enabled = stack.isNotEmpty()) { stack.lastOrNull()?.let(::close) }
    // Re-tapping the tab pops to the list, then scrolls it to the top.
    OnTabReselected(tab) {
        if (stack.isNotEmpty()) setStack(emptyList()) else {
            scrollToRequests = 0
            scrollTop++
        }
    }
    val reduceMotion = rememberReduceMotion()
    LaunchedEffect(scrollTop) {
        if (tab == AppTab.Friends && scrollTop > 0) {
            if (reduceMotion) listState.scrollToItem(0) else listState.animateScrollToItem(0)
        }
    }

    Box(modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.systemBars).imePadding().testTag(FriendsTags.ROOT)) {
        if (uid == null) {
            Column(Modifier.fillMaxSize()) {
                PageTopBar(stringResource(tab.titleRes), onBack = null)
                TeamsMessageState(
                    stringResource(R.string.remote_signed_out_title), Modifier.testTag(FriendsTags.SIGN_IN), icon = Icons.Outlined.PersonOutline, body = stringResource(R.string.friends_signin),
                    action = { Button(onClick = { host.openSettings(SettingsRoutes.ACCOUNT, origin = tab) }) { Text(stringResource(R.string.remote_sign_in)) } },
                )
            }
        } else {
            val top = stack.lastOrNull().orEmpty()
            val contacts: @Composable (Modifier) -> Unit = { m ->
                FriendsListScreen(
                    state = state, uid = uid, projectedUnread = projectedUnread, isRoot = tab == AppTab.Friends,
                    onClose = if (wide || tab == AppTab.Friends) null else ({ close("contacts") }),
                    listState = listState, scrollToRequests = scrollToRequests,
                    focusedOffer = focusedOffer,
                    onOpenChat = ::openChat, onAdd = { openPage("add") }, onMe = { openPage("me") }, onProfile = { openPage("profile") }, onBlocked = { openPage("blocked") },
                    onRetry = workspace::retry, onRetryProfile = workspace::loadProfile,
                    onAccept = { uid -> state.card(uid)?.version?.let { workspace.accept(uid, it) } },
                    onDecline = { uid -> state.card(uid)?.version?.let { workspace.decline(uid, it) } },
                    onCancel = { uid -> state.card(uid)?.version?.let { workspace.cancel(uid, it) } },
                    onJoinOffer = { teamId ->
                        val offer = state.offers.firstOrNull { it.teamId == teamId }
                        offer?.version?.let { workspace.acceptOffer(teamId, it, onJoined = refreshTeams) }
                    },
                    onDeclineOffer = { teamId ->
                        val offer = state.offers.firstOrNull { it.teamId == teamId }
                        offer?.version?.let { workspace.declineOffer(teamId, it) }
                    }, modifier = m,
                )
            }
            val page: @Composable (String, Modifier) -> Unit = { entry, m ->
                when {
                    entry == "contacts" -> contacts(m)
                    entry == "add" -> AddFriendScreen(
                        state, search, showBack = !wide, onClose = { close(entry) }, onOpenChat = ::openChat,
                        onLookup = workspace.search::lookup,
                        onSearchHandles = workspace.search::searchHandles, onSelect = workspace.search::select,
                        onBackToResults = workspace.search::clearSelection,
                        onConfirm = workspace.search::confirm, onClear = workspace.search::clear, modifier = m,
                    )
                    entry == "me" -> MyFriendCardScreen(
                        state, showBack = !wide, onClose = { close(entry) }, onLoadProfile = workspace::loadProfile,
                        onRotateCode = workspace::rotateCode, onRevokeCode = workspace::revokeCode,
                        onProfile = { openPage("profile") }, onBlocked = { openPage("blocked") }, modifier = m,
                    )
                    entry == "profile" -> FriendProfileScreen(
                        state, showBack = !wide, onClose = { close(entry) }, onLoad = workspace::loadProfile, onSave = workspace::saveProfile, modifier = m,
                    )
                    entry == "blocked" -> BlockedPeopleScreen(
                        state, showBack = !wide, onClose = { close(entry) }, onRetry = workspace::retry, onUnblock = workspace::unblock, modifier = m,
                    )
                    entry.startsWith("chat:") -> FriendChatScreen(workspace, state, uid, entry.removePrefix("chat:"), showBack = !wide, onBack = { close(entry) }, modifier = m,
                        initialConversation = inboxConversation, notificationMessage = inboxMessage, onNotificationHandled = { inboxMessage = null })
                }
            }
            val root: @Composable () -> Unit = {
                val visible = wide || top.isEmpty()
                if (conversations != null) {
                    val requests by FriendsBadge.count.collectAsStateWithLifecycle()
                    val activeRef = if (wide && top.startsWith("chat:")) {
                        state.friendCard(top.removePrefix("chat:"))?.pair?.let { pair ->
                            com.lingxi.code.inbox.InboxRef("team", pair.teamId, FriendsLogic.CHAT_CONVERSATION_ID, pair.generation)
                        }
                    } else null
                    conversations(FriendsRootActions(visible, requests, scrollTop, onContacts = { openPage("contacts") },
                        onAdd = { openPage("add") }, activeRef = activeRef))
                } else if (visible) {
                    contacts(Modifier.fillMaxSize())
                }
            }
            if (wide) {
                Row(Modifier.fillMaxSize()) {
                    Box(Modifier.width(320.dp).fillMaxHeight()) { root() }
                    VerticalDivider()
                    if (top.isNotEmpty()) page(top, Modifier.weight(1f).fillMaxHeight())
                    else Box(Modifier.weight(1f).fillMaxHeight()) { TeamsMessageState(stringResource(tab.titleRes), icon = Icons.Outlined.ChatBubbleOutline) }
                }
            } else {
                root()
                if (top.isNotEmpty()) page(top, Modifier.fillMaxSize())
            }

            if (link.proof != null) FriendLinkDialog(
                lookup = link,
                onConfirm = { workspace.link.confirm("") },
                onRetry = { link.proof?.let(workspace.link::lookup) },
                onOpenChat = ::openChat,
                onDismiss = workspace.link::clear,
            )
        }
        val notice = state.notice
        NoticeSnackbar(notice, notice?.let { friendsNoticeText(it) }) { notice?.let(workspace::clearNotice) }
    }
}

/** What the list of private chats needs from the Friends section. */
internal class FriendsRootActions(
    val visible: Boolean, val requests: Int, val scrollTop: Int, val onContacts: () -> Unit, val onAdd: () -> Unit,
    val activeRef: com.lingxi.code.inbox.InboxRef?,
)

/** How often the shown tab reads the device clock again (D28), on top of the expiry timer: it keeps "in 5 hours" right on a screen left open. */
private const val CLOCK_TICK_MS = 60_000L
