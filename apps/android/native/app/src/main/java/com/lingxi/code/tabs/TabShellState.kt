package com.lingxi.code.tabs

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.lingxi.code.friends.FriendLink
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.ComposerDraftCatalog
import com.lingxi.code.settings.SettingsRoutes
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow

/**
 * Everything the app shell remembers: which section is selected, how deep each one is, what is pushed on the Chat and
 * Code lists, and the requests deep links and shortcuts leave for a section. [MainTabShell] draws it; `MainActivity`
 * and the sections drive it through [TabHost].
 *
 * The Chat and Code stacks live here: a project page, then the conversation. The live conversation is on at most one
 * of them, because there is one conversation surface. The other sections save their own stacks through
 * `rememberSaveable` inside the shell's `SaveableStateHolder`.
 */
@Stable
class TabShellState(
    selected: AppTab = AppTab.Chat,
    settingsOrigin: AppTab? = null,
    fromMessages: Boolean = false,
    sessionTab: AppTab = AppTab.Chat,
    conversationTab: AppTab? = null,
    chatProject: String? = null,
    codeProject: String? = null,
    conversationOrigin: AppTab? = null,
    remoteBotsSelected: Boolean = false,
) : TabHost {
    private val selectionSequence = java.util.concurrent.atomic.AtomicLong()

    /** Changes with the selected section and with what is pushed on Chat and Code. */
    val selectionRevision: Long get() = selectionSequence.get()
    // Keep incoming routes queued while the settings sheet owns an unsaved draft.
    internal var connectSheetOpen by mutableStateOf(false)
    private var selectedState: AppTab by mutableStateOf(selected)
    var selected: AppTab
        get() = selectedState
        private set(value) {
            if (value.mode != null) sessionTab = value
            if (selectedState != value) {
                if (selectedState == AppTab.Bots) personalBotRequest = null
                selectionSequence.incrementAndGet()
                selectedState = value
            }
        }

    // --- Chat and Code ----------------------------------------------------------------------

    /** The Chat or Code section in use, or used last. */
    var sessionTab: AppTab by mutableStateOf(if (selected.mode != null) selected else sessionTab)
        private set

    /** The section whose stack has the live conversation on top; null while both show a list or a project. */
    var conversationTab: AppTab? by mutableStateOf(conversationTab)
        private set
    private var chatProject: String? by mutableStateOf(chatProject)
    private var codeProject: String? by mutableStateOf(codeProject)

    /** Where Back out of the conversation leads when it was opened from another section. */
    private var conversationOrigin: AppTab? = conversationOrigin

    val conversationVisible: Boolean get() = conversationTab != null && conversationTab == selected

    /** The project page on [tab]'s stack; the conversation may be above it. */
    fun projectOn(tab: AppTab): String? = when (tab) {
        AppTab.Chat -> chatProject
        AppTab.Code -> codeProject
        else -> null
    }

    private fun setStack(tab: AppTab, project: String?, conversation: Boolean) {
        val nextConversation = if (conversation) tab else conversationTab.takeIf { it != tab }
        if (projectOn(tab) == project && conversationTab == nextConversation) return
        if (tab == AppTab.Chat) chatProject = project else codeProject = project
        conversationTab = nextConversation
        selectionSequence.incrementAndGet()
    }

    /**
     * Show the live conversation in the section of [mode]. Opened from a project page it stays above that page,
     * whichever section the page is in, so Back returns to the project.
     */
    fun showConversation(mode: SessionMode) {
        closeSessionPages()
        val project = projectOn(selected)
        if (project != null) {
            setStack(selected, project, conversation = true)
        } else {
            if (selected == AppTab.Cron || selected == AppTab.Bots) conversationOrigin = selected
            val tab = AppTab.of(mode)
            setStack(tab, null, conversation = true)
            selected = tab
        }
    }

    /** The conversation on screen changed its mode: it moves to that mode's section, unless a project page is under it. */
    fun conversationModeChanged(mode: SessionMode) {
        val current = conversationTab ?: return
        if (current.mode == mode || projectOn(current) != null) return
        val target = AppTab.of(mode)
        if (selected == target) {
            // The user is on that section's list or project page, which stays: whoever switched the conversation shows it
            // over the page. The page did not change, so neither does the revision they compare.
            conversationTab = null
            return
        }
        setStack(target, null, conversation = true)
        if (selected == current) selected = target
    }

    fun leaveConversation() {
        val tab = conversationTab ?: return
        setStack(tab, projectOn(tab), conversation = false)
        conversationOrigin?.let { selected = it }
        conversationOrigin = null
    }

    /** Chat or Code opens a project over its own list. */
    fun pushProject(id: String) {
        closeSessionPages()
        setStack(sessionTab, id, conversation = false)
        selected = sessionTab
    }

    /** A link opens a project in Code. */
    fun openProject(id: String) {
        closeSessionPages()
        conversationOrigin = null
        setStack(AppTab.Code, id, conversation = false)
        selected = AppTab.Code
    }

    fun closeProject() = setStack(sessionTab, null, conversation = false)

    /** Installed by the session host: closes the Apps pages above the Chat and Code stacks. */
    internal var onCloseSessionPages: () -> Unit = {}
    private fun closeSessionPages() = onCloseSessionPages()
    private var sessionPages by mutableStateOf(0)

    /** A full-screen overlay of Chat or Code (a running app, the voice flow) is on screen. */
    var sessionOverlay: Boolean by mutableStateOf(false)
        private set

    /** What the session host reports whenever its Apps pages or full-screen overlays change. */
    fun reportSessionChrome(pushedPages: Int, fullScreenOverlay: Boolean) {
        sessionPages = pushedPages
        sessionOverlay = fullScreenOverlay
    }

    /** Scheduled results that finished since the page was last opened. */
    var newCronResults: Int by mutableStateOf(0)
        internal set

    private val depths = mutableStateMapOf<AppTab, Int>()

    /** Pushed screens above [tab]'s root. */
    fun depthOf(tab: AppTab): Int = if (tab.mode == null) depths[tab] ?: 0 else
        listOf(projectOn(tab) != null, conversationTab == tab).count { it } + (if (tab == sessionTab) sessionPages else 0)

    /** True until the section of the previous run was restored (a fresh start, not a recreated activity). */
    internal var awaitsLastSection = false

    fun restoreSection(tab: AppTab?) {
        if (awaitsLastSection && tab != null && selectionRevision == 0L) selected = tab
        awaitsLastSection = false
    }

    private var requestSequence = 0L
    private fun nextId(): Long = ++requestSequence

    // --- Settings ---------------------------------------------------------------------------

    /** The pending request for the Settings body; it answers with [onSettingsJumpHandled]. */
    var settingsJump: SettingsJump? by mutableStateOf(null)
        private set

    /** The Settings stack (mirrored from the body) and the tab a jump came from. */
    internal var settingsNav: SettingsJumpState by mutableStateOf(SettingsJumpState(origin = settingsOrigin))
        private set

    fun onSettingsJumpHandled(id: Long) {
        if (settingsJump?.id == id) settingsJump = null
    }

    /** The Settings body reports the pages above its root so that "Back" knows whether it leaves. */
    internal fun mirrorSettingsStack(stack: List<String>) {
        if (settingsNav.stack != stack) settingsNav = settingsNav.copy(stack = stack)
    }

    /**
     * Back inside Settings when a jump remembered its origin: the tab to return to (already
     * selected), or null when the press stays inside Settings. The caller clears the nav stack.
     */
    internal fun settingsBack(): AppTab? {
        val reduction = settingsNav.reduce(SettingsJumpState.Event.Back, SettingsRoutes.MAIN)
        settingsNav = reduction.state
        reduction.leaveTo?.let { selected = it }
        return reduction.leaveTo
    }

    /** "Close" at the Settings root (the X today, a system Back): back to the origin, else to the last Chat or Code section. */
    internal fun closeSettings() {
        val origin = settingsNav.origin
        settingsNav = SettingsJumpState()
        selected = origin ?: sessionTab
    }

    // --- Bots, Teams and Friends ------------------------------------------------------------

    var botsRequest: BotsRequest? by mutableStateOf(null)
        private set

    internal var remoteBotsSelected by mutableStateOf(remoteBotsSelected)
        private set
    internal var personalBotRequest: PersonalBotRequest? by mutableStateOf(null)
        private set

    internal var botDraftCatalog by mutableStateOf<ComposerDraftCatalog?>(null)
        private set
    internal var runningBotSession by mutableStateOf<String?>(null)
        private set
    internal var awaitingBotSession by mutableStateOf<String?>(null)
        private set
    internal var botSkills by mutableStateOf(emptyList<String>())
        private set
    internal var botSkillInfo by mutableStateOf(emptyMap<String, com.lingxi.code.bots.BotSkillInfo>())
        private set
    // Valid only while the foreground session host owns a live model transport.
    internal var localBotTurn by mutableStateOf<(suspend (String, String, String) -> String)?>(null)

    /** The mounted session host is the only source of live draft and turn state. Never persist it. */
    internal fun reportBotSessions(catalog: ComposerDraftCatalog?, running: String?, awaiting: String?,
                                   skills: List<String>,
                                   details: Map<String, com.lingxi.code.bots.BotSkillInfo> = emptyMap()) {
        botDraftCatalog = catalog
        runningBotSession = running
        awaitingBotSession = awaiting
        botSkills = if (catalog == null) emptyList() else skills
        botSkillInfo = if (catalog == null) emptyMap() else details
    }

    internal fun requestPersonalBot(
        projectId: String, sessionId: String? = null, schedule: Boolean = false, scheduleTaskId: String? = null,
        workspace: com.lingxi.code.bots.BotChatFolder? = null,
    ) {
        if (selected == AppTab.Bots && !remoteBotsSelected) {
            selectionSequence.incrementAndGet()
            personalBotRequest = PersonalBotRequest(nextId(), projectId, sessionId, schedule || scheduleTaskId != null, scheduleTaskId, workspace)
        }
    }

    internal fun onPersonalBotRequestHandled(id: Long) {
        if (personalBotRequest?.id == id) personalBotRequest = null
    }

    /** Back or a different Bot must also invalidate a launch already consumed by the session host. */
    internal fun leavePersonalBot() {
        personalBotRequest = null
        selectionSequence.incrementAndGet()
    }

    internal fun openDeviceBots() {
        botsRequest = null
        remoteBotsSelected = false
    }

    internal fun openRemoteBots() {
        leavePersonalBot()
        remoteBotsSelected = true
        selected = AppTab.Bots
    }

    var teamsFromMessages by mutableStateOf(fromMessages)
        private set
    var teamsHomeRequested by mutableStateOf(false)
        private set

    fun openTeamsHome(fromMessages: Boolean = false) {
        teamsFromMessages = fromMessages
        channelInvite = null
        teamsJoinCode = null
        inboxTeamRequest = null
        teamLinkRequest = null
        teamsHomeRequested = true
        onTabClick(AppTab.Teams)
    }

    fun onTeamsHomeShown() { teamsHomeRequested = false }

    var teamsJoinCode: String? by mutableStateOf(null)
        private set

    internal var channelInvite: com.lingxi.code.teams.ChannelInviteIntent? by mutableStateOf(null)
        private set

    internal fun selectTeamRoute(fromMessages: Boolean = false) {
        teamsFromMessages = fromMessages
        teamsHomeRequested = false
        selected = AppTab.Teams
    }

    internal fun requestChannelInvite(invite: com.lingxi.code.teams.ChannelInviteIntent) {
        channelInvite = invite
        selectTeamRoute()
    }
    internal fun consumeChannelInvite() { channelInvite = null }

    /** Select Bots and open the computer (or the session on it) a link or a notification names. */
    fun requestBots(hostId: String, sessionId: String?) {
        botsRequest = BotsRequest(nextId(), hostId, sessionId)
        openRemoteBots()
    }

    fun onBotsRequestHandled(id: Long) {
        if (botsRequest?.id == id) botsRequest = null
    }

    /** Select Teams; a [joinCode] prefills the join form (it never joins by itself). */
    fun requestTeams(joinCode: String?) {
        teamsJoinCode = joinCode
        selectTeamRoute()
    }

    internal data class InboxTeamRequest(val id: Long, val teamId: String, val conversationId: String, val generation: Long, val messageId: String?)

    internal var inboxTeamRequest: InboxTeamRequest? by mutableStateOf(null)
        private set

    internal fun openInboxTeam(teamId: String, conversationId: String, generation: Long, messageId: String? = null) {
        inboxTeamRequest = InboxTeamRequest(nextId(), teamId, conversationId, generation, messageId)
        selectTeamRoute(fromMessages = true)
    }

    internal fun onInboxTeamHandled(id: Long) {
        if (inboxTeamRequest?.id == id) inboxTeamRequest = null
    }

    /** A shared conversation or Bot link (`team/chat`, `team/bot`), carried out by the Teams tab once its team is open. */
    internal data class TeamLinkRequest(val id: Long, val request: com.lingxi.code.teams.TeamShareLinks.Request)

    internal var teamLinkRequest: TeamLinkRequest? by mutableStateOf(null)
        private set

    internal fun openTeamLink(request: com.lingxi.code.teams.TeamShareLinks.Request) {
        teamLinkRequest = TeamLinkRequest(nextId(), request)
        selectTeamRoute()
    }

    internal fun onTeamLinkHandled(id: Long) {
        if (teamLinkRequest?.id == id) teamLinkRequest = null
    }

    fun onTeamsJoinCodeHandled() {
        teamsJoinCode = null
    }

    /** The pending Friends link, kept in memory only: a friend-link code is never written to disk (D8). */
    var friendsRequest: FriendsRequest? by mutableStateOf(null)
        private set

    override fun requestFriends(link: FriendLink) {
        val request = FriendsRequest(nextId(), link)
        friendsRequest = request
        selected = request.tab
    }

    fun onFriendsRequestHandled(id: Long) {
        if (friendsRequest?.id == id) friendsRequest = null
    }

    // --- TabHost ----------------------------------------------------------------------------

    override fun select(tab: AppTab) {
        selected = tab
    }

    override fun openSettings(route: String, origin: AppTab?) {
        settingsNav = settingsNav.reduce(SettingsJumpState.Event.Jump(route, origin), SettingsRoutes.MAIN).state
        settingsJump = SettingsJump(nextId(), route, origin)
        selected = AppTab.Settings
    }

    override fun reportDepth(tab: AppTab, depth: Int) {
        val clamped = depth.coerceAtLeast(0)
        if (depths[tab] != clamped) depths[tab] = clamped
    }

    // --- The bar ----------------------------------------------------------------------------

    private val _reselects = MutableSharedFlow<TabReselect>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    /** Taps on the tab that is already selected; the tab bodies pop to root or scroll to top. */
    val reselects: Flow<TabReselect> get() = _reselects

    /** A tap on the bar or the rail. Whatever jump brought the user to Settings no longer applies. */
    fun onTabClick(tab: AppTab) {
        settingsNav = settingsNav.reduce(SettingsJumpState.Event.UserSelectedTab, SettingsRoutes.MAIN).state
        conversationOrigin = null
        // The drawer's Chat and Code entries always lead to their lists.
        if (tab.mode != null) {
            closeSessionPages()
            setStack(tab, null, conversation = false)
        }
        if (tab == selected) _reselects.tryEmit(TabReselect(tab, depthOf(tab))) else selected = tab
    }

    companion object {
        val Saver: Saver<TabShellState, Any> = listSaver<TabShellState, String>(
            save = { state ->
                listOf(
                    state.selected.key, state.settingsNav.origin?.key.orEmpty(), if (state.teamsFromMessages) "1" else "",
                    state.sessionTab.key, state.conversationTab?.key.orEmpty(),
                    state.chatProject.orEmpty(), state.codeProject.orEmpty(), state.conversationOrigin?.key.orEmpty(),
                    state.remoteBotsSelected.toString(),
                )
            },
            restore = {
                TabShellState(
                    selected = AppTab.fromKey(it[0]) ?: AppTab.Chat, settingsOrigin = AppTab.fromKey(it[1]), fromMessages = it[2].isNotEmpty(),
                    sessionTab = AppTab.fromKey(it[3]) ?: AppTab.Chat, conversationTab = AppTab.fromKey(it[4]),
                    chatProject = it[5].ifEmpty { null }, codeProject = it[6].ifEmpty { null }, conversationOrigin = AppTab.fromKey(it[7]),
                    remoteBotsSelected = it.getOrNull(8).toBoolean(),
                )
            },
        )
    }
}

/** The shell state, saved across configuration changes and process death. */
@Composable
fun rememberTabShellState(): TabShellState =
    rememberSaveable(saver = TabShellState.Saver) { TabShellState().apply { awaitsLastSection = true } }
