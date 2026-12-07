package com.lingxi.code.tabs

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigationevent.compose.LocalNavigationEventDispatcherOwner
import androidx.navigationevent.compose.rememberNavigationEventDispatcherOwner
import com.lingxi.code.AdaptiveConversationDrawer
import com.lingxi.code.R
import com.lingxi.code.account.AccountProfile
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
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.teams.TeamsState
import com.lingxi.code.teams.TeamsWorkspace
import com.lingxi.code.teams.UnreadBadge
import com.lingxi.code.theme.PersonAvatar
import com.lingxi.code.theme.TeamTile
import com.lingxi.code.teams.TeamsBadge
import com.lingxi.code.teams.TeamsTab
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

internal val WideBreakpoint = 840.dp
private val sidebarWidth = 232.dp
internal val LocalBackToMessages = staticCompositionLocalOf<(() -> Unit)?> { null }
private val LocalOpenMainDrawer = staticCompositionLocalOf<(() -> Unit)?> { null }

@Composable
internal fun MainDrawerTitle(title: String, modifier: Modifier = Modifier) {
    val open = LocalOpenMainDrawer.current
    val style = MaterialTheme.typography.titleLarge
    Box(modifier, contentAlignment = Alignment.CenterStart) {
        if (open == null) {
            Text(
                title,
                Modifier.semantics { heading() },
                style = style,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        } else {
            Row(
                Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(
                        role = Role.Button,
                        onClickLabel = stringResource(R.string.drawer_open_sidebar_a11y),
                        onClick = open,
                    )
                    .semantics { heading() }
                    .testTag("navigation.open")
                    .sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                    .padding(horizontal = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Default.Menu, contentDescription = null, modifier = Modifier.size(20.dp))
                Text(
                    title,
                    style = style,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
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
    drawerTeams: @Composable (active: Boolean, openHome: () -> Unit) -> Unit = { active, openHome -> DrawerTeams(active, openHome) },
    teamsBadge: StateFlow<ConversationUnread> = TeamsBadge.unread,
    friendsBadge: StateFlow<Int> = FriendsBadge.count,
    chatsBadge: StateFlow<Int> = emptyChatBadge,
    notificationCount: Int = 0,
    notifications: @Composable (Modifier) -> Unit = {},
    messagesAtRoot: Boolean = true,
    onMessages: () -> Unit = { state.onTabClick(AppTab.Chats) },
    account: AccountProfile? = null,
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
    var teamsExpanded by rememberSaveable { mutableStateOf(false) }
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
                            .padding(horizontal = 12.dp, vertical = 12.dp)
                            .testTag("navigation.drawer").semantics { contentDescription = navLabel }) {
                            Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                                AppTab.destinations.forEach { item ->
                                    val badge = tabBadge(item, botsCount, teamsUnread, friendsCount, chatsCount, notificationCount)
                                    val isTeams = item == AppTab.Teams
                                    val expansion = if (isTeams) stringResource(if (teamsExpanded) R.string.teams_section_expanded else R.string.teams_section_collapsed) else null
                                    NavigationDrawerItem(
                                        selected = item == selected,
                                        label = { Text(stringResource(item.titleRes)) },
                                        icon = { TabIcon(item, badge) },
                                        badge = if (isTeams) ({ LXIcon(if (teamsExpanded) LXIconName.Chevron else LXIconName.ChevronR, size = 18.dp) }) else null,
                                        onClick = {
                                            if (!isTeams && !persistent) close()
                                            when (item) {
                                                AppTab.Teams -> teamsExpanded = !teamsExpanded
                                                AppTab.Chats -> onMessages()
                                                AppTab.Settings -> state.openSettings()
                                                else -> state.onTabClick(item)
                                            }
                                        },
                                        modifier = Modifier.testTag(UiTags.tab(item.key)).tabBadgeState(item, badge, expansion),
                                    )
                                    if (isTeams && teamsExpanded) drawerTeams(selected == AppTab.Teams) {
                                        state.openTeamsHome()
                                        if (!persistent) close()
                                }
                                }
                            }
                            Spacer(Modifier.height(8.dp))
                            DrawerAccountRow(account) {
                                if (!persistent) close()
                                state.openSettings(SettingsRoutes.ACCOUNT, selected.takeUnless { it == AppTab.Settings })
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
private fun DrawerAccountRow(account: AccountProfile?, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val title = if (account == null) {
        stringResource(R.string.drawer_account_signed_out_title)
    } else {
        account.name?.trim()?.takeIf(String::isNotEmpty)
            ?: account.email?.takeIf(String::isNotBlank)
            ?: stringResource(R.string.settings_title_account)
    }
    val subtitle = stringResource(
        if (account == null) R.string.drawer_account_signed_out_subtitle else R.string.account_signed_in,
    )
    Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)
            .clip(RoundedCornerShape(12.dp)).background(colors.surfaceContainerHighest)
            .clickable(role = Role.Button, onClick = onClick).testTag("navigation.account")
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (account == null) {
            Box(Modifier.size(40.dp).background(colors.surface, CircleShape), contentAlignment = Alignment.Center) {
                LXIcon(LXIconName.User, size = 18.dp, color = colors.onSurfaceVariant)
            }
        } else {
            PersonAvatar(id = account.uid, name = title, size = 40.dp)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = colors.onSurface,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        LXIcon(LXIconName.ChevronR, size = 14.dp, color = colors.onSurfaceVariant)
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

@Composable
private fun DrawerTeams(active: Boolean, openHome: () -> Unit) {
    val context = LocalContext.current
    val workspace = remember(context) { TeamsWorkspace.get(context.applicationContext) }
    val directory by workspace.teams.collectAsStateWithLifecycle()
    val unread by workspace.unreadByTeam.collectAsStateWithLifecycle()
    val owner = directory.uid
    DrawerTeamRows(directory, unread, active, openHome) { team ->
        val current = workspace.teams.value
        if (owner != null && owner == current.uid && current.teams.any { it.id == team.id && it.generation == team.generation }) {
            workspace.selectTeam(team.id)
            openHome()
        }
    }
}

@Composable
internal fun DrawerTeamRows(directory: TeamsState, unread: Map<String, ConversationUnread>, active: Boolean,
    openHome: () -> Unit, openTeam: (TeamSummary) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(start = 26.dp)) {
        if (directory.uid != null) {
            directory.teams.forEach { team ->
                key(team.id) {
                    val selected = active && team.id == directory.selectedId
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp))
                        .background(if (selected) MaterialTheme.colorScheme.secondaryContainer else androidx.compose.ui.graphics.Color.Transparent)
                        .selectable(selected, role = Role.Button, onClick = { openTeam(team) })
                        .testTag("navigation.team." + team.id).heightIn(min = 48.dp).padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TeamTile(team.id, team.name, 24.dp)
                        Text(team.name, Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
                        unread[team.id]?.let { UnreadBadge(it.count, manual = it.manual) }
                    }
                }
            }
            if (directory.teams.isEmpty()) {
                val status = when {
                    directory.loadError != null -> R.string.teams_load_failed
                    !directory.loaded || directory.loading -> R.string.teams_loading
                    else -> R.string.teams_empty_title
                }
                Text(stringResource(status), Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        TextButton(onClick = openHome, modifier = Modifier.testTag("navigation.teams.home").heightIn(min = 48.dp)) {
            Text(stringResource(R.string.drawer_teams_home))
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
private fun Modifier.tabBadgeState(tab: AppTab, badge: ConversationUnread, expansion: String?): Modifier {
    if (!badge.active && expansion == null) return this
    val count = badge.count
    val unread = if (!badge.active) null else when (tab) {
        AppTab.Teams -> if (count == 0) stringResource(R.string.inbox_unread) else stringResource(R.string.tabs_badge_unread_fmt, count)
        AppTab.Friends -> stringResource(R.string.tabs_badge_unread_fmt, count)
        AppTab.Chats -> stringResource(if (count == 1) R.string.inbox_badge_one_fmt else R.string.inbox_badge_other_fmt, count)
        AppTab.Notifications -> stringResource(R.string.notifications_unseen_count, count)
        AppTab.Bots -> stringResource(R.string.remote_bot_waiting_fmt, count)
        AppTab.Projects, AppTab.Cron, AppTab.Settings -> ""
    }
    val description = listOfNotNull(expansion, unread).joinToString(", ")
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
