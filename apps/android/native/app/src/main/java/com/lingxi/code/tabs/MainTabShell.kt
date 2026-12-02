package com.lingxi.code.tabs

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.navigationevent.compose.LocalNavigationEventDispatcherOwner
import androidx.navigationevent.compose.rememberNavigationEventDispatcherOwner
import com.lingxi.code.AdaptiveConversationDrawer
import com.lingxi.code.R
import com.lingxi.code.bots.BotsBadge
import com.lingxi.code.bots.BotsTab
import com.lingxi.code.components.LXIcon
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.UiTags
import com.lingxi.code.friends.FriendsBadge
import com.lingxi.code.friends.FriendsTab
import com.lingxi.code.inbox.ConversationUnread
import com.lingxi.code.inbox.LocalInboxSurfaceCovered
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.teams.LocalOpenVoiceSettings
import com.lingxi.code.teams.TeamsBadge
import com.lingxi.code.teams.TeamsTab
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

internal val WideBreakpoint = 840.dp
private val sidebarWidth = 232.dp
internal val LocalBackToMessages = staticCompositionLocalOf<(() -> Unit)?> { null }
private val LocalOpenMainDrawer = staticCompositionLocalOf<(() -> Unit)?> { null }

@Composable
internal fun MainDrawerButton() {
    val open = LocalOpenMainDrawer.current ?: return
    IconButton(onClick = open, modifier = Modifier.testTag("navigation.open")) {
        Icon(androidx.compose.material.icons.Icons.Default.Menu, stringResource(R.string.drawer_open_sidebar_a11y))
    }
}

@Composable
internal fun MainTabShell(
    state: TabShellState,
    overlayOpen: Boolean,
    chats: @Composable () -> Unit,
    settings: @Composable (Modifier) -> Unit,
    modifier: Modifier = Modifier,
    bots: @Composable (Modifier) -> Unit = { BotsTab(state.botsRequest, state::onBotsRequestHandled, it) },
    teams: @Composable (Modifier) -> Unit = { TeamsTab(state.teamsJoinCode, state::onTeamsJoinCodeHandled, it) },
    friends: @Composable (Modifier) -> Unit = { FriendsTab(state.friendsRequest, state::onFriendsRequestHandled, it) },
    botsBadge: StateFlow<Int> = BotsBadge.count,
    teamsBadge: StateFlow<ConversationUnread> = TeamsBadge.unread,
    friendsBadge: StateFlow<Int> = FriendsBadge.count,
    chatsBadge: StateFlow<Int> = emptyChatBadge,
    notificationCount: Int = 0,
    notifications: @Composable (Modifier) -> Unit = {},
    messagesAtRoot: Boolean = true,
    onMessages: () -> Unit = { state.onTabClick(AppTab.Chats) },
) {
    val botsCount by botsBadge.collectAsState()
    val teamsUnread by teamsBadge.collectAsState()
    val friendsCount by friendsBadge.collectAsState()
    val chatsCount by chatsBadge.collectAsState()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val selected = state.selected
    val covered = overlayOpen || (selected.usesLocalHost && state.chatsFullScreenOverlay)
    val keyboard = LocalSoftwareKeyboardController.current
    val open: () -> Unit = { keyboard?.hide(); scope.launch { drawer.open() } }
    val close: () -> Unit = { scope.launch { drawer.close() } }
    var revealing by remember { mutableStateOf(false) }

    BoxWithConstraints(modifier.fillMaxSize()) {
        val persistent = maxWidth >= WideBreakpoint
        val showSidebar = persistent && !covered
        val featureWide = maxWidth - (if (showSidebar) sidebarWidth else 0.dp) >= WideBreakpoint
        val root = TabLogic.drawerAvailable(selected, state.depthOf(selected), messagesAtRoot, covered)
        LaunchedEffect(selected, covered, persistent, root) {
            if (drawer.targetValue == DrawerValue.Open || drawer.isOpen) drawer.snapTo(DrawerValue.Closed)
        }
        CompositionLocalProvider(LocalWideLayout provides persistent, LocalTabHost provides state, LocalTabReselects provides state.reselects) {
            AdaptiveConversationDrawer(
                drawerState = drawer,
                scrimColor = DrawerDefaults.scrimColor,
                enabled = !covered,
                gesturesEnabled = root,
                persistentWidth = sidebarWidth,
                onOpenOrOpeningChange = { revealing = it },
                drawerContent = {
                    val navLabel = stringResource(R.string.tabs_navigation_a11y)
                    Surface(color = MaterialTheme.colorScheme.surfaceContainerLow) {
                        Column(Modifier.width(if (persistent) sidebarWidth else 288.dp).fillMaxHeight()
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Vertical + WindowInsetsSides.Start))
                            .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 16.dp)
                            .testTag("navigation.drawer").semantics { contentDescription = navLabel }) {
                            AppTab.destinations.forEach { item ->
                                val badge = tabBadge(item, botsCount, teamsUnread, friendsCount, chatsCount, notificationCount)
                                NavigationDrawerItem(
                                    selected = item == selected.drawerSection,
                                    label = { Text(stringResource(item.labelRes())) },
                                    icon = { TabIcon(item, badge) },
                                    onClick = {
                                        if (!persistent) close()
                                        when (item) {
                                            AppTab.Chats -> onMessages()
                                            AppTab.Settings -> state.openSettings()
                                            else -> state.onTabClick(item)
                                        }
                                    },
                                    modifier = Modifier.testTag(UiTags.tab(item.key)).tabBadgeState(item, badge),
                                )
                            }
                        }
                    }
                },
            ) {
                BackHandler(enabled = selected != AppTab.Chats && state.depthOf(selected) == 0 && !covered) {
                    if (selected == AppTab.Settings && state.settingsNav.origin != null) state.closeSettings() else onMessages()
                }
                CompositionLocalProvider(LocalWideLayout provides featureWide,
                    LocalBackToMessages provides onMessages,
                    LocalOpenMainDrawer provides (if (!persistent && !covered && root) open else null),
                    LocalInboxSurfaceCovered provides (LocalInboxSurfaceCovered.current || revealing)) {
                    TabBodies(state, chats, settings, bots, teams, friends, notifications, Modifier.fillMaxSize())
                }
                BackHandler(enabled = !persistent && !covered && drawer.isOpen, onBack = close)
            }
        }
    }
}

@Composable
private fun TabBodies(
    state: TabShellState,
    chats: @Composable () -> Unit,
    settings: @Composable (Modifier) -> Unit,
    bots: @Composable (Modifier) -> Unit,
    teams: @Composable (Modifier) -> Unit,
    friends: @Composable (Modifier) -> Unit,
    notifications: @Composable (Modifier) -> Unit,
    modifier: Modifier,
) {
    val selected = state.selected
    val saveable = rememberSaveableStateHolder()
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    // A hidden composer must not keep the keyboard (or the focus) alive behind another tab.
    LaunchedEffect(selected) {
        if (selected != AppTab.Chats) {
            focusManager.clearFocus(force = true)
            keyboard?.hide()
        }
    }
    Box(modifier) {
        ChatsHost(active = selected.usesLocalHost, content = chats)
        if (!selected.usesLocalHost) {
            saveable.SaveableStateProvider(selected.key) {
                val body = Modifier.fillMaxSize()
                when (selected) {
                    AppTab.Bots -> bots(body)
                    AppTab.Notifications -> notifications(body)
                    // A Team or friend conversation's voice input opens the voice settings and comes back to its tab.
                    AppTab.Teams, AppTab.Friends -> CompositionLocalProvider(
                        LocalOpenVoiceSettings provides { state.openSettings(SettingsRoutes.VOICE, selected) },
                    ) { if (selected == AppTab.Teams) teams(body) else friends(body) }
                    AppTab.Settings -> settings(body)
                    AppTab.Chats, AppTab.Projects, AppTab.Cron -> Unit
                }
            }
        }
    }
}

/**
 * Keeps the Chats tab composed while it is not the selected tab. Not placed, no semantics, and its
 * navigation dispatcher is disabled while hidden, so Back never closes a Chats page the user cannot see.
 */
@Composable
internal fun ChatsHost(active: Boolean, content: @Composable () -> Unit) {
    val navigation = rememberNavigationEventDispatcherOwner(enabled = active)
    // Keep a real Layout parent so its measure policy resets the Box child's measuredByParent
    // even after Chats was visible. Hidden streaming updates cannot schedule independent remeasure.
    Layout(
        content = {
            CompositionLocalProvider(LocalNavigationEventDispatcherOwner provides navigation) {
                Box(Modifier.fillMaxSize()) { content() }
            }
        },
        modifier = Modifier.fillMaxSize().then(if (active) Modifier else Modifier.clearAndSetSemantics { }),
    ) { children, constraints ->
        if (active) {
            val child = children.single().measure(constraints)
            layout(child.width, child.height) { child.placeRelative(0, 0) }
        } else {
            layout(constraints.minWidth, constraints.minHeight) { }
        }
    }
}

private val emptyChatBadge: StateFlow<Int> = kotlinx.coroutines.flow.MutableStateFlow(0)

private fun tabBadge(tab: AppTab, botsCount: Int, teamsUnread: ConversationUnread, friendsCount: Int, chatsCount: Int, notificationCount: Int): ConversationUnread = when (tab) {
    AppTab.Bots -> ConversationUnread(botsCount)
    AppTab.Teams -> teamsUnread
    AppTab.Friends -> ConversationUnread(friendsCount)
    AppTab.Chats -> ConversationUnread(chatsCount)
    AppTab.Notifications -> ConversationUnread(notificationCount)
    AppTab.Projects, AppTab.Cron, AppTab.Settings -> ConversationUnread(0)
}

@Composable
private fun Modifier.tabBadgeState(tab: AppTab, badge: ConversationUnread): Modifier {
    if (!badge.active) return this
    val count = badge.count
    val description = when (tab) {
        AppTab.Teams -> if (count == 0) stringResource(R.string.inbox_unread) else stringResource(R.string.tabs_badge_unread_fmt, count)
        AppTab.Friends -> stringResource(R.string.tabs_badge_unread_fmt, count)
        AppTab.Chats -> stringResource(if (count == 1) R.string.inbox_badge_one_fmt else R.string.inbox_badge_other_fmt, count)
        AppTab.Notifications -> stringResource(R.string.notifications_unseen_count, count)
        AppTab.Bots -> stringResource(R.string.remote_bot_waiting_fmt, count)
        AppTab.Projects, AppTab.Cron, AppTab.Settings -> ""
    }
    return semantics { stateDescription = description }
}

@Composable
private fun TabIcon(tab: AppTab, badge: ConversationUnread) {
    val text = TabLogic.tabBadgeText(badge.count)
    BadgedBox(
        badge = {
            if (text != null) {
                // The tab announces its full count as state; the visual 99+ badge stays silent.
                Badge(Modifier.clearAndSetSemantics { }) { Text(text) }
            } else if (badge.manual) {
                Badge(Modifier.clearAndSetSemantics { })
            }
        },
    ) {
        LXIcon(tab.icon(), size = 24.dp, color = LocalContentColor.current)
    }
}

private fun AppTab.labelRes(): Int = when (this) {
    AppTab.Chats -> R.string.session_details_messages
    AppTab.Projects -> R.string.drawer_entry_projects
    AppTab.Cron -> R.string.drawer_cron
    AppTab.Notifications -> R.string.drawer_notification
    AppTab.Bots -> R.string.drawer_remote_controllers
    AppTab.Teams -> R.string.teams_title
    AppTab.Friends -> R.string.friends_title
    AppTab.Settings -> R.string.settings_title_main
}

private fun AppTab.icon(): LXIconName = when (this) {
    AppTab.Chats -> LXIconName.Message
    AppTab.Projects -> LXIconName.Folder
    AppTab.Cron -> LXIconName.Clock
    AppTab.Notifications -> LXIconName.Bell
    AppTab.Bots -> LXIconName.Computer
    AppTab.Teams -> LXIconName.Users
    AppTab.Friends -> LXIconName.User
    AppTab.Settings -> LXIconName.Cog
}
