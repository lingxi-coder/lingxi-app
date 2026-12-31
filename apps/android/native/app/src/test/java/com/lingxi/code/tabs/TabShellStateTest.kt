package com.lingxi.code.tabs

import androidx.compose.runtime.saveable.SaverScope
import com.lingxi.code.friends.FriendLink
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.ComposerDraftCatalog
import com.lingxi.code.settings.SettingsRoutes
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the shell remembers (section 2.3 and 2.6), without a UI: the selection, the per-tab depth, the
 * requests a link leaves for a tab body, the Settings jump and its origin, and the re-tap events.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class TabShellStateTest {
    @Test fun botSessionReportsReuseTheVisibleCatalogAndDropItWhenTheHostHides() {
        val shell = TabShellState()
        val catalog = ComposerDraftCatalog(emptyMap(), emptySet(), "Attachment", "Handoff", "Draft")
        val skills = listOf("build", "inspect")
        shell.reportBotSessions(catalog, null, null, skills)
        shell.reportBotSessions(catalog, "running", "waiting", skills)
        assertSame(skills, shell.botSkills)
        assertEquals("running", shell.runningBotSession)
        assertEquals("waiting", shell.awaitingBotSession)
        shell.reportBotSessions(catalog, null, null, listOf("build"))
        assertEquals(listOf("build"), shell.botSkills)
        shell.reportBotSessions(null, null, null, skills)
        assertNull(shell.botDraftCatalog)
        assertTrue(shell.botSkills.isEmpty())
    }

    @Test fun drawerTeamsResetsPendingTargetsAndPreservesTheMessagesShortcut() {
        val state = TabShellState()
        state.requestTeams("INVITE")
        state.openTeamsHome()
        assertEquals(AppTab.Teams, state.selected)
        assertNull(state.teamsJoinCode)
        assertTrue(state.teamsHomeRequested)
        assertFalse(state.teamsFromMessages)
        state.openTeamsHome(fromMessages = true)
        assertTrue(state.teamsFromMessages)
        state.openTeamLink(com.lingxi.code.teams.TeamShareLinks.Request.Conversation("team", "conversation"))
        assertFalse(state.teamsHomeRequested)
        assertFalse(state.teamsFromMessages)
    }

    @Test
    fun everySelectionRouteInvalidatesThePreviousPresentation() {
        val state = TabShellState()
        val revision = state.selectionRevision
        state.select(AppTab.Chat)
        assertEquals(revision, state.selectionRevision)
        val routes: List<() -> Unit> = listOf(
            { state.requestBots("host", null) },
            { state.requestTeams(null) },
            { state.requestFriends(FriendLink.Requests) },
            { state.openSettings(SettingsRoutes.ACCOUNT, AppTab.Chat) },
            { state.closeSettings() },
            { state.onTabClick(AppTab.Teams) },
        )
        for (route in routes) {
            val before = state.selectionRevision
            route()
            assertTrue(state.selectionRevision > before)
        }
    }

    @Test
    fun startsOnTheChatRoot() {
        val state = TabShellState()

        assertEquals(AppTab.Chat, state.selected)
        AppTab.entries.forEach { assertEquals(0, state.depthOf(it)) }
        assertNull(state.settingsJump)
        assertNull(state.botsRequest)
        assertNull(state.teamsJoinCode)
        assertNull(state.friendsRequest)
        assertFalse(state.sessionOverlay)
        assertFalse(state.conversationVisible)
    }

    @Test
    fun depthIsPerTabAndNeverNegative() {
        val state = TabShellState()

        state.reportDepth(AppTab.Bots, 2)
        state.reportDepth(AppTab.Teams, -3)

        assertEquals(2, state.depthOf(AppTab.Bots))
        assertEquals(0, state.depthOf(AppTab.Teams))
        assertEquals(0, state.depthOf(AppTab.Settings))
    }

    // --- Chat and Code ----------------------------------------------------------------------

    @Test
    fun theHostsPagesCountOnTheSectionInUse() {
        val state = TabShellState()

        state.reportSessionChrome(pushedPages = 2, fullScreenOverlay = true)
        assertEquals(2, state.depthOf(AppTab.Chat))
        assertEquals(0, state.depthOf(AppTab.Code))
        assertTrue(state.sessionOverlay)

        state.reportSessionChrome(pushedPages = 0, fullScreenOverlay = false)
        assertEquals(0, state.depthOf(AppTab.Chat))
        assertFalse(state.sessionOverlay)
    }

    @Test
    fun aConversationOpensInItsModesSectionAndBackReturnsToTheList() {
        val state = TabShellState()

        state.showConversation(SessionMode.Code)
        assertEquals(AppTab.Code, state.selected)
        assertTrue(state.conversationVisible)
        assertEquals(1, state.depthOf(AppTab.Code))

        state.leaveConversation()
        assertEquals(AppTab.Code, state.selected)
        assertEquals(0, state.depthOf(AppTab.Code))
    }

    @Test
    fun aConversationOpenedFromAProjectStaysAboveIt() {
        val state = TabShellState()
        state.pushProject("p1")
        assertEquals(1, state.depthOf(AppTab.Chat))

        state.showConversation(SessionMode.Code)
        state.conversationModeChanged(SessionMode.Code)
        assertEquals(AppTab.Chat, state.selected)
        assertEquals(2, state.depthOf(AppTab.Chat))

        state.leaveConversation()
        assertEquals("p1", state.projectOn(AppTab.Chat))
        state.closeProject()
        assertEquals(0, state.depthOf(AppTab.Chat))
    }

    @Test
    fun theConversationIsOnOneStackAndFollowsItsMode() {
        val state = TabShellState()
        state.showConversation(SessionMode.Chat)
        state.conversationModeChanged(SessionMode.Code)
        assertEquals(AppTab.Code, state.selected)
        assertEquals(0, state.depthOf(AppTab.Chat))
        assertEquals(1, state.depthOf(AppTab.Code))

        // Hidden behind another section, it moves without pulling the user back.
        state.select(AppTab.Friends)
        state.conversationModeChanged(SessionMode.Chat)
        assertEquals(AppTab.Friends, state.selected)
        assertEquals(AppTab.Chat, state.conversationTab)
        assertFalse(state.conversationVisible)
    }

    @Test
    fun aConversationOpenedFromAProjectWhileAnotherIsHiddenKeepsTheProjectUnderIt() {
        val state = TabShellState()
        state.showConversation(SessionMode.Chat)
        state.openProject("p1")
        val revision = state.selectionRevision

        // The switch reports the new mode before the opener gets to show the conversation.
        state.conversationModeChanged(SessionMode.Code)
        assertEquals("p1", state.projectOn(AppTab.Code))
        assertEquals(revision, state.selectionRevision)
        assertFalse(state.conversationVisible)

        state.showConversation(SessionMode.Code)
        assertTrue(state.conversationVisible)
        assertEquals(2, state.depthOf(AppTab.Code))
        state.leaveConversation()
        assertEquals(AppTab.Code, state.selected)
        assertEquals("p1", state.projectOn(AppTab.Code))
    }

    @Test
    fun aProjectLinkForgetsTheScheduledTaskTheConversationCameFrom() {
        val state = TabShellState(selected = AppTab.Cron)
        state.showConversation(SessionMode.Chat)
        state.openProject("p1")
        state.showConversation(SessionMode.Code)
        state.leaveConversation()
        assertEquals(AppTab.Code, state.selected)
        assertEquals("p1", state.projectOn(AppTab.Code))
    }

    @Test
    fun aConversationOpenedFromAScheduledTaskReturnsThere() {
        val state = TabShellState(selected = AppTab.Cron)
        state.showConversation(SessionMode.Chat)
        state.leaveConversation()
        assertEquals(AppTab.Cron, state.selected)
    }

    @Test
    fun theDrawerEntriesLeadToTheListsAndCloseTheirPages() {
        val state = TabShellState()
        var closed = 0
        state.onCloseSessionPages = { closed++ }
        state.openProject("p1")
        state.showConversation(SessionMode.Code)
        closed = 0

        state.onTabClick(AppTab.Friends)
        assertEquals(2, state.depthOf(AppTab.Code))
        assertEquals(0, closed)

        state.onTabClick(AppTab.Code)
        assertEquals(0, state.depthOf(AppTab.Code))
        assertEquals(1, closed)
    }

    @Test
    fun whatIsPushedChangesTheRevision() {
        val state = TabShellState()
        for (step in listOf<() -> Unit>({ state.pushProject("p") }, { state.showConversation(SessionMode.Chat) }, { state.leaveConversation() }, { state.closeProject() })) {
            val before = state.selectionRevision
            step()
            assertTrue(state.selectionRevision > before)
        }
    }

    @Test
    fun theLastSectionIsRestoredOnlyOnAFreshUntouchedStart() {
        val fresh = TabShellState().apply { awaitsLastSection = true }
        fresh.restoreSection(AppTab.Code)
        assertEquals(AppTab.Code, fresh.selected)
        assertEquals(AppTab.Code, fresh.sessionTab)

        val linked = TabShellState().apply { awaitsLastSection = true }
        linked.requestBots("host", null)
        linked.restoreSection(AppTab.Code)
        assertEquals(AppTab.Bots, linked.selected)

        val recreated = TabShellState(selected = AppTab.Friends)
        recreated.restoreSection(AppTab.Code)
        assertEquals(AppTab.Friends, recreated.selected)
    }

    // --- Settings jumps ---------------------------------------------------------------------

    @Test
    fun openSettingsSelectsSettingsReplacesTheStackAndRemembersTheOrigin() {
        val state = TabShellState()

        state.openSettings(SettingsRoutes.ACCOUNT, origin = AppTab.Bots)

        assertEquals(AppTab.Settings, state.selected)
        val jump = state.settingsJump
        assertNotNull(jump)
        assertEquals(SettingsRoutes.ACCOUNT, jump!!.route)
        assertEquals(AppTab.Bots, jump.origin)
        assertEquals(listOf(SettingsRoutes.ACCOUNT), state.settingsNav.stack)
        assertEquals(AppTab.Bots, state.settingsNav.origin)
    }

    @Test
    fun aJumpToTheRootLeavesTheStackEmpty() {
        val state = TabShellState()

        state.openSettings(SettingsRoutes.MAIN, origin = AppTab.Chat)

        assertEquals(emptyList<String>(), state.settingsNav.stack)
        assertEquals(AppTab.Chat, state.settingsNav.origin)
    }

    @Test
    fun aLinkJumpHasNoOrigin() {
        val state = TabShellState()

        state.openSettings(SettingsRoutes.ACCOUNT)

        assertNull(state.settingsNav.origin)
        assertNull(state.settingsJump!!.origin)
    }

    @Test
    fun everyJumpHasItsOwnIdAndAStaleHandledCallIsIgnored() {
        val state = TabShellState()
        state.openSettings(SettingsRoutes.ACCOUNT)
        val first = state.settingsJump!!
        state.openSettings(SettingsRoutes.VOICE)
        val second = state.settingsJump!!
        assertNotEquals(first.id, second.id)

        state.onSettingsJumpHandled(first.id)
        assertEquals(second, state.settingsJump)

        state.onSettingsJumpHandled(second.id)
        assertNull(state.settingsJump)
    }

    @Test
    fun backOnAJumpedPageSelectsTheOriginAndClearsTheStack() {
        val state = TabShellState()
        state.openSettings(SettingsRoutes.ACCOUNT, origin = AppTab.Teams)
        state.mirrorSettingsStack(listOf(SettingsRoutes.ACCOUNT))

        val leftTo = state.settingsBack()

        assertEquals(AppTab.Teams, leftTo)
        assertEquals(AppTab.Teams, state.selected)
        assertEquals(emptyList<String>(), state.settingsNav.stack)
        assertNull(state.settingsNav.origin)
    }

    @Test
    fun backDeeperThanOnePagePopsInsideSettings() {
        val state = TabShellState()
        state.openSettings("provider/llm/edit/a", origin = AppTab.Chat)
        state.mirrorSettingsStack(listOf("provider/llm/edit/a", "provider/llm/model/b"))

        val leftTo = state.settingsBack()

        assertNull(leftTo)
        assertEquals(AppTab.Settings, state.selected)
        assertEquals(listOf("provider/llm/edit/a"), state.settingsNav.stack)
        assertEquals(AppTab.Chat, state.settingsNav.origin)
    }

    @Test
    fun closingSettingsGoesToTheOriginElseToTheLastSessionSection() {
        val withOrigin = TabShellState()
        withOrigin.openSettings(SettingsRoutes.ACCOUNT, origin = AppTab.Bots)
        withOrigin.closeSettings()
        assertEquals(AppTab.Bots, withOrigin.selected)
        assertNull(withOrigin.settingsNav.origin)

        val withoutOrigin = TabShellState(selected = AppTab.Settings)
        withoutOrigin.closeSettings()
        assertEquals(AppTab.Chat, withoutOrigin.selected)

        val fromCode = TabShellState(selected = AppTab.Code)
        fromCode.openSettings()
        fromCode.closeSettings()
        assertEquals(AppTab.Code, fromCode.selected)
    }

    @Test
    fun tappingATabForgetsWhereTheJumpCameFrom() {
        val state = TabShellState()
        state.openSettings(SettingsRoutes.ACCOUNT, origin = AppTab.Bots)

        state.onTabClick(AppTab.Settings)

        assertNull(state.settingsNav.origin)
        // The page the jump opened is still there; only the way back changed.
        assertEquals(listOf(SettingsRoutes.ACCOUNT), state.settingsNav.stack)
    }

    // --- requests ---------------------------------------------------------------------------

    @Test
    fun aPersonalBotLaunchStaysLocalAndBackReturnsToTheBot() {
        val state = TabShellState(AppTab.Bots)
        assertFalse(state.remoteBotsSelected)
        state.requestPersonalBot("bot")
        val create = state.personalBotRequest!!
        assertNull(create.sessionId)
        assertFalse(create.schedule)
        state.requestPersonalBot("bot", "thread")
        state.onPersonalBotRequestHandled(create.id)
        assertEquals("thread", state.personalBotRequest!!.sessionId)
        state.showConversation(SessionMode.Code)
        assertNull(state.personalBotRequest)
        assertEquals(AppTab.Code, state.selected)
        state.leaveConversation()
        assertEquals(AppTab.Bots, state.selected)
        state.requestPersonalBot("bot", schedule = true)
        assertTrue(state.personalBotRequest!!.schedule)
        state.openProject("bot")
        assertNull(state.personalBotRequest)
        assertEquals(AppTab.Code, state.selected)
        assertEquals("bot", state.projectOn(AppTab.Code))
    }

    @Test
    fun aRemoteLinkSupersedesLocalNavigationAndRestoresOnlyThePane() {
        val state = TabShellState(AppTab.Bots)
        state.requestPersonalBot("bot")
        state.requestBots("host", "thread")
        assertTrue(state.remoteBotsSelected)
        assertNull(state.personalBotRequest)
        state.requestPersonalBot("stale")
        assertNull(state.personalBotRequest)
        val restored = TabShellState.Saver.restore(with(TabShellState.Saver) { SaverScope { true }.save(state) }!!)!!
        assertTrue(restored.remoteBotsSelected)
        assertNull(restored.botsRequest)
        state.openDeviceBots()
        assertFalse(state.remoteBotsSelected)
        assertNull(state.botsRequest)
    }

    @Test
    fun aBotsRequestSelectsBotsAndIsConsumedOnce() {
        val state = TabShellState()

        state.requestBots("host-1", "session-9")
        assertEquals(AppTab.Bots, state.selected)
        val first = state.botsRequest!!
        assertEquals("host-1", first.hostId)
        assertEquals("session-9", first.sessionId)

        state.requestBots("host-2", null)
        val second = state.botsRequest!!
        assertNotEquals(first.id, second.id)

        state.onBotsRequestHandled(first.id)
        assertEquals(second, state.botsRequest)
        state.onBotsRequestHandled(second.id)
        assertNull(state.botsRequest)
    }

    @Test
    fun aTeamsRequestSelectsTeamsAndKeepsTheJoinCodeUntilHandled() {
        val state = TabShellState()

        state.requestTeams("CODE42")
        assertEquals(AppTab.Teams, state.selected)
        assertEquals("CODE42", state.teamsJoinCode)

        state.onTeamsJoinCodeHandled()
        assertNull(state.teamsJoinCode)

        // A link without a code (`team/inbox`) just opens the tab.
        state.select(AppTab.Chat)
        state.requestTeams(null)
        assertEquals(AppTab.Teams, state.selected)
        assertNull(state.teamsJoinCode)
    }

    @Test
    fun aFriendsRequestSelectsFriendsAndIsConsumedOnce() {
        val state = TabShellState()

        state.requestFriends(FriendLink.Add("aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0-"))
        assertEquals(AppTab.Friends, state.selected)
        val first = state.friendsRequest!!
        assertEquals(FriendLink.Add("aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0-"), first.link)

        state.requestFriends(FriendLink.Chat("u2"))
        val second = state.friendsRequest!!
        assertNotEquals(first.id, second.id)

        // Handling the older request leaves the newer one pending.
        state.onFriendsRequestHandled(first.id)
        assertEquals(second, state.friendsRequest)
        state.onFriendsRequestHandled(second.id)
        assertNull(state.friendsRequest)
    }

    @Test
    fun inboxChatsBelongToMessagesAndFriendLinksBelongToFriends() {
        val state = TabShellState()
        state.requestFriends(FriendLink.Chat("peer", "pair", 7, "friend_chat"))
        assertEquals(AppTab.Messages, state.selected)
        val inbox = state.friendsRequest!!
        state.select(AppTab.Friends)
        assertEquals(AppTab.Messages, inbox.tab)
        state.requestFriends(FriendLink.Chat("peer"))
        state.onFriendsRequestHandled(inbox.id)
        assertEquals(AppTab.Friends, state.friendsRequest?.tab)
        state.requestFriends(FriendLink.Offer("team"))
        assertEquals(AppTab.Friends, state.selected)
        state.openInboxTeam("team", "channel", 7)
        assertTrue(state.teamsFromMessages)
    }

    @Test
    fun aFriendsRequestIsNeverSavedAndAFriendLinkCodeNeverReachesDisk() {
        val state = TabShellState()
        state.requestFriends(FriendLink.Add("aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0-"))

        // Only tab navigation is saved (D8: a pending friend link lives in memory only).
        val saved = with(TabShellState.Saver) { SaverScope { true }.save(state) }.toString()
        assertEquals("[friends, , , chat, , , , , false]", saved)
        assertFalse(saved.contains("aB0_"))
    }

    // --- taps -------------------------------------------------------------------------------

    @Test
    fun tappingAnotherTabSelectsItWithoutAReselect() = runTest {
        val state = TabShellState()
        val reselects = mutableListOf<TabReselect>()
        val job = launch(UnconfinedTestDispatcher(testScheduler)) { state.reselects.collect { reselects += it } }

        state.onTabClick(AppTab.Teams)

        assertEquals(AppTab.Teams, state.selected)
        assertTrue(reselects.isEmpty())
        job.cancel()
    }

    @Test
    fun tappingTheSelectedTabEmitsAReselectCarryingItsDepth() = runTest {
        val state = TabShellState(selected = AppTab.Bots)
        state.reportDepth(AppTab.Bots, 2)
        val reselects = mutableListOf<TabReselect>()
        val job = launch(UnconfinedTestDispatcher(testScheduler)) { state.reselects.collect { reselects += it } }

        state.onTabClick(AppTab.Bots)
        state.reportDepth(AppTab.Bots, 0)
        state.onTabClick(AppTab.Bots)

        assertEquals(listOf(TabReselect(AppTab.Bots, 2), TabReselect(AppTab.Bots, 0)), reselects)
        assertEquals(AppTab.Bots, state.selected)
        job.cancel()
    }

    // --- saved state ------------------------------------------------------------------------

    @Test
    fun savedStateKeepsTheSelectedTabAndTheJumpOrigin() {
        val state = TabShellState(selected = AppTab.Settings, settingsOrigin = AppTab.Bots)

        val saved = with(TabShellState.Saver) { SaverScope { true }.save(state) }
        assertNotNull(saved)
        val restored = TabShellState.Saver.restore(saved!!)

        assertNotNull(restored)
        assertEquals(AppTab.Settings, restored!!.selected)
        assertEquals(AppTab.Bots, restored.settingsNav.origin)
    }

    @Test
    fun savedStateKeepsWhatIsPushedOnChatAndCode() {
        val state = TabShellState()
        state.pushProject("in-chat")
        state.openProject("in-code")
        state.showConversation(SessionMode.Code)
        state.select(AppTab.Friends)
        val restored = TabShellState.Saver.restore(with(TabShellState.Saver) { SaverScope { true }.save(state) }!!)!!
        assertEquals("in-chat", restored.projectOn(AppTab.Chat))
        assertEquals("in-code", restored.projectOn(AppTab.Code))
        assertEquals(AppTab.Code, restored.conversationTab)
        assertEquals(AppTab.Code, restored.sessionTab)
    }

    @Test
    fun anUnknownSavedTabFallsBackToChat() {
        val restored = TabShellState.Saver.restore(listOf("renamed-tab", "", "", "", "", "", "", ""))

        assertEquals(AppTab.Chat, restored!!.selected)
        assertNull(restored.settingsNav.origin)
    }
}
