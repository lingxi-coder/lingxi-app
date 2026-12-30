package com.lingxi.code.tabs

import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.click
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.account.AccountProfile
import com.lingxi.code.inbox.ConversationUnread
import com.lingxi.code.components.UiTags
import com.lingxi.code.friends.FriendLink
import com.lingxi.code.model.SessionMode
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import com.lingxi.code.testing.finishComposeFixture
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicInteger

/**
 * The app shell against stand-ins for its tab bodies (SPEC-mobile-team-bot-ui sections 2 and 9.2): the
 * bar's visibility, selection and re-tap, per-tab state, the Back chain, the wide rail and the badges.
 *
 * Each stand-in keeps the promises a real tab body makes to the shell: it reports its pushed depth,
 * pops one screen on Back, and answers a re-tap of its own tab. The pure rules behind the bar are
 * covered by `TabLogicTest` on the JVM; this class checks that the shell applies them.
 *
 * The content is laid out at a fixed dp size under a small fixed density, so the phone / wide choice
 * does not depend on the device that runs the test.
 */
@RunWith(AndroidJUnit4::class)
class TabShellUiTest {
    @After fun closeFixture() = finishComposeFixture(rule.activity)

    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var state: TabShellState
    private val log = mutableListOf<String>()
    private val botsBadge = MutableStateFlow(0)
    private val teamsBadge = MutableStateFlow(ConversationUnread(0))
    private val friendsBadge = MutableStateFlow(0)
    private val messagesBadge = MutableStateFlow(0)
    private val firstTeam = com.lingxi.code.teams.TeamSummary("alpha", "Alpha", 3, "member", 1)
    private val secondTeam = com.lingxi.code.teams.TeamSummary("beta", "Beta", 2, "member", 2)
    private var directory by mutableStateOf(com.lingxi.code.teams.TeamsState(
        uid = "test-user", teams = listOf(firstTeam, secondTeam), selectedId = firstTeam.id, loaded = true,
    ))
    private var widthDp by mutableStateOf(PHONE_WIDTH)
    private var overlayOpen by mutableStateOf(false)
    private var account by mutableStateOf<AccountProfile?>(null)

    /**
     * [edgeToEdge] lets the content see the real system-bar and keyboard insets, as `MainActivity` does
     * (`enableEdgeToEdge()`); the plain test activity otherwise consumes them in its decor view.
     */
    private fun launch(width: Dp = PHONE_WIDTH, edgeToEdge: Boolean = false) {
        widthDp = width
        if (edgeToEdge) rule.runOnUiThread { WindowCompat.setDecorFitsSystemWindows(rule.activity.window, false) }
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                CompositionLocalProvider(LocalDensity provides Density(density = 0.5f, fontScale = 1f)) {
                    val shell = rememberTabShellState()
                    state = shell
                    // Only the explicit edge-to-edge cases exercise physical OEM insets. The
                    // ordinary activity decor consumes them before this synthetic dp viewport.
                    Box(Modifier.requiredSize(widthDp, 800.dp).then(
                        if (edgeToEdge) Modifier else Modifier.consumeWindowInsets(WindowInsets.safeDrawing))) {
                        MainTabShell(
                            state = shell,
                            overlayOpen = overlayOpen,
                            sessions = {
                                Column {
                                    MainDrawerTitle(stringResource(shell.selected.titleRes))
                                    com.lingxi.code.inbox.NotificationsSettingsButton {
                                        shell.openSettings(SettingsRoutes.MAIN, shell.selected)
                                    }
                                    StandInSessions(shell, log)
                                }
                            },
                            notifications = { StandInTab(AppTab.Notifications, it, log) },
                            settings = { StandInTab(AppTab.Settings, it, log) },
                            bots = { StandInTab(AppTab.Bots, it, log) },
                            teams = { StandInTab(AppTab.Teams, it, log) },
                            drawerTeams = { active, openHome ->
                                DrawerTeamRows(directory, emptyMap(), active, openHome) { team ->
                                    directory = directory.copy(selectedId = team.id)
                                    openHome()
                                }
                            },
                            messages = { StandInTab(AppTab.Messages, it, log) },
                            friends = { StandInTab(AppTab.Friends, it, log) },
                            botsBadge = botsBadge,
                            teamsBadge = teamsBadge,
                            friendsBadge = friendsBadge,
                            privateChatsBadge = messagesBadge,
                            account = account,
                        )
                    }
                }
            }
        }
        rule.waitForIdle()
    }

    private fun openSettings() {
        rule.onNodeWithTag("settings.gear").performClick()
        rule.waitForIdle()
    }

    private fun tap(tab: AppTab) {
        if (widthDp < WideBreakpoint) rule.onNodeWithTag("navigation.open").performClick()
        if (tab == AppTab.Teams) {
            if (rule.onAllNodesWithTag("navigation.teams.home").fetchSemanticsNodes().isEmpty()) {
                rule.onNodeWithTag(UiTags.tab("teams")).performClick()
            }
            rule.onNodeWithTag("navigation.teams.home").performClick()
        } else {
            rule.onNodeWithTag(UiTags.tab(tab.key)).performClick()
        }
        rule.waitForIdle()
    }

    private fun pressBack() {
        rule.waitForIdle()
        rule.runOnUiThread { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
    }

    private fun assertBarShown() {
        rule.onNodeWithTag(if (widthDp < WideBreakpoint) "navigation.open" else "navigation.drawer").assertIsDisplayed()
    }

    private fun assertNoBar() {
        rule.onNodeWithTag("navigation.open").assertDoesNotExist()
    }

    private fun assertSelected(tab: AppTab) {
        assertEquals(tab, rule.runOnIdle { state.selected })
        if (widthDp >= WideBreakpoint) rule.onNodeWithTag(UiTags.tab(tab.key)).assertIsSelected()
    }

    @Test fun compactDrawerOffersEverySectionUnderItsGroupAndBackDismissesIt() {
        launch()
        rule.onNodeWithTag("navigation.open")
            .assertTextEquals(rule.activity.getString(AppTab.Chat.titleRes))
            .performTouchInput { click(Offset(width * 0.8f, centerY)) }
        AppTabGroup.entries.forEach { group ->
            rule.onNodeWithText(rule.activity.getString(group.titleRes)).assertIsDisplayed()
            group.tabs.forEach {
                rule.onNodeWithTag(UiTags.tab(it.key)).assertIsDisplayed().assertTextEquals(rule.activity.getString(it.titleRes))
            }
        }
        listOf(AppTab.Settings, AppTab.Notifications).forEach { rule.onNodeWithTag(UiTags.tab(it.key)).assertIsDisplayed() }
        rule.onNodeWithTag("navigation.team.alpha").assertDoesNotExist()
        pressBack()
        assertSelected(AppTab.Chat)
        for (destination in AppTab.entries) {
            tap(destination)
            assertSelected(destination)
            rule.onNodeWithTag("navigation.open").assertIsDisplayed().assertTextEquals(rule.activity.getString(destination.titleRes))
        }
    }

    @Test fun drawerAccountReflectsTheSessionAndOpensSettings() {
        launch()
        tap(AppTab.Notifications)
        rule.onNodeWithTag("navigation.open").performClick()
        rule.runOnIdle {
            directory = directory.copy(teams = List(24) { firstTeam.copy(id = "team-$it", name = "Team $it") })
        }
        rule.onNodeWithTag(UiTags.tab(AppTab.Teams.key)).performClick()
        val row = rule.onNodeWithTag(UiTags.tab(AppTab.Settings.key))
        val signIn = rule.activity.getString(R.string.drawer_account_signed_out_title)
        row.assertIsDisplayed().assertTextContains(signIn)

        rule.runOnIdle { account = AccountProfile("test-user", "alex@example.test", "Alex", true) }
        row.assertTextContains("Alex").assertTextContains(rule.activity.getString(R.string.settings_title_main))
        rule.runOnIdle { account = account?.copy(name = null) }
        row.assertTextContains("alex@example.test")
        rule.runOnIdle { account = null }
        row.assertTextContains(signIn).performClick()

        assertSelected(AppTab.Settings)
        val jump = rule.runOnIdle { state.settingsJump }
        assertEquals(SettingsRoutes.MAIN, jump?.route)
        assertNull("Settings is a section of its own from here", jump?.origin)
        pressBack()
        assertSelected(AppTab.Chat)
    }

    @Test fun drawerTeamListExpandsSwitchesTeamsAndFollowsMembershipChanges() {
        launch(WIDE_WIDTH)
        val header = rule.onNodeWithTag(UiTags.tab("teams"))
        header.performClick()
        rule.onNodeWithTag("navigation.team.alpha").assertIsDisplayed()
        rule.onNodeWithTag("navigation.team.beta").performClick()
        assertSelected(AppTab.Teams)
        rule.onNodeWithTag("navigation.team.beta").assertIsSelected()
        header.performClick()
        rule.onNodeWithTag("navigation.team.beta").assertDoesNotExist()
        header.performClick()
        rule.runOnIdle { directory = directory.copy(teams = listOf(firstTeam)) }
        rule.onNodeWithTag("navigation.team.beta").assertDoesNotExist()
        rule.runOnIdle { directory = directory.copy(uid = null) }
        rule.onNodeWithTag("navigation.team.alpha").assertDoesNotExist()
        rule.onNodeWithTag("navigation.teams.home").assertIsDisplayed()
    }

    @Test fun fullScreenOverlaysHideGlobalNavigation() {
        launch(WIDE_WIDTH)
        rule.runOnIdle { overlayOpen = true }
        rule.onNodeWithTag("navigation.drawer").assertDoesNotExist()
        rule.runOnIdle { overlayOpen = false }
        assertBarShown()
    }

    @OptIn(ExperimentalMaterial3Api::class)
    @Test
    fun hiddenSessionsKeepItsTopBarComposedWithoutMeasuringItEvenAfterItWasVisible() {
        var title by mutableStateOf("first chat title")
        val measures = AtomicInteger()
        rule.setContent {
            LingXiTheme {
                state = remember { TabShellState(AppTab.Teams) }
                MainTabShell(state, false, sessions = {
                    TopAppBar(title = { Column {
                        Text(title, onTextLayout = { measures.incrementAndGet() })
                        Text("A second line exercises the title baseline")
                    } }, windowInsets = WindowInsets(0, 0, 0, 0))
                }, settings = {}, teams = { Text("visible teams") })
            }
        }
        rule.onNodeWithText("visible teams").assertIsDisplayed()
        assertEquals("A cold hidden chat must not measure its title", 0, measures.get())
        rule.runOnIdle { state.select(AppTab.Chat) }
        rule.onNodeWithText("first chat title").assertIsDisplayed()
        assertTrue(measures.get() > 0)
        rule.runOnIdle { state.select(AppTab.Teams) }
        val before = measures.get()
        rule.runOnIdle { title = "Streaming changed this title while Teams is selected" }
        rule.waitForIdle()
        assertEquals("Hidden updates must stay out of layout", before, measures.get())
        rule.onNodeWithText("visible teams").assertIsDisplayed()
        rule.runOnIdle { state.select(AppTab.Chat) }
        rule.onNodeWithText("Streaming changed this title while Teams is selected").assertIsDisplayed()
    }

    @Test
    fun theSessionsStayComposedWhileAnotherTabIsSelected() {
        launch()
        rule.onNodeWithTag("sessions.draft").performClick()
        rule.onNodeWithTag("sessions.draft").performClick()
        rule.onNodeWithTag("sessions.drafts").assertTextEquals("drafts=2")

        openSettings()
        // Out of sight and out of the accessibility tree ...
        rule.onNodeWithTag("sessions.drafts").assertDoesNotExist()
        rule.onNodeWithTag("body.settings").assertIsDisplayed()
        tap(AppTab.Chat)

        // ... but never recreated: this counter is plain `remember`, not saved state.
        rule.onNodeWithTag("sessions.drafts").assertTextEquals("drafts=2")
    }

    @Test
    fun everyTabKeepsItsOwnStack() {
        launch()
        tap(AppTab.Bots)
        rule.onNodeWithTag("bots.push").performClick()
        rule.onNodeWithTag("bots.push").performClick()
        rule.onNodeWithTag("bots.depth").assertTextEquals("depth=2")

        // A link elsewhere (the bar is hidden on a pushed screen) and back through the bar.
        rule.runOnUiThread { state.select(AppTab.Teams) }
        rule.waitForIdle()
        assertBarShown()
        tap(AppTab.Bots)

        rule.onNodeWithTag("bots.depth").assertTextEquals("depth=2")
        assertNoBar()
    }

    @Test
    fun retapOnATabRootScrollsItToTheTop() {
        launch()
        tap(AppTab.Bots)
        tap(AppTab.Bots)
        tap(AppTab.Bots)

        assertEquals(listOf("bots.top", "bots.top"), log.filter { it.startsWith("bots.") })
        assertSelected(AppTab.Bots)
    }

    @Test
    fun selectingAnotherTabDoesNotCountAsARetap() {
        launch()
        tap(AppTab.Bots)
        tap(AppTab.Teams)

        assertTrue(log.isEmpty())
    }

    // --- Back -------------------------------------------------------------------------------

    @Test
    fun back_onAnotherTabRootReturnsToTheSessions() {
        launch()
        openSettings()

        pressBack()

        assertSelected(AppTab.Chat)
        assertBarShown()
    }

    @Test
    fun back_popsTheTabStackBeforeLeavingTheTab() {
        launch()
        tap(AppTab.Teams)
        rule.onNodeWithTag("teams.push").performClick()
        rule.onNodeWithTag("teams.depth").assertTextEquals("depth=1")

        pressBack()
        rule.onNodeWithTag("teams.depth").assertTextEquals("depth=0")
        assertSelected(AppTab.Teams)
        assertEquals(listOf("teams.pop"), log)

        pressBack()
        assertSelected(AppTab.Chat)
    }

    @Test
    fun back_neverReachesASessionPageTheUserCannotSee() {
        launch()
        rule.onNodeWithTag("sessions.push").performClick()
        rule.waitForIdle()
        rule.onNodeWithTag("sessions.pages").assertTextEquals("pages=1")
        assertNoBar()

        // A link selects Bots while a session page is open.
        rule.runOnUiThread { state.select(AppTab.Bots) }
        rule.waitForIdle()
        assertBarShown()
        pressBack()

        // Back left Bots for Chat; the page stayed open and nothing on it handled the press.
        assertEquals(AppTab.Chat, rule.runOnUiThread { state.selected })
        assertTrue("The session page must not handle Back while hidden: $log", log.none { it == "sessions.closePage" })
        rule.onNodeWithTag("sessions.pages").assertTextEquals("pages=1")

        // Now that Chat is showing again, its own page is the next thing Back closes.
        pressBack()
        assertEquals(listOf("sessions.closePage"), log)
        rule.onNodeWithTag("sessions.pages").assertTextEquals("pages=0")
        assertBarShown()
    }

    @Test
    fun wide_backPopsTheVisibleTabBeforeReturningToTheSessions() {
        launch(WIDE_WIDTH)
        tap(AppTab.Teams)
        rule.onNodeWithTag("teams.push").performClick()
        rule.onNodeWithTag("teams.depth").assertTextEquals("depth=1")
        pressBack()
        rule.onNodeWithTag("teams.depth").assertTextEquals("depth=0")
        assertSelected(AppTab.Teams)
        pressBack()
        assertSelected(AppTab.Chat)
    }

    // --- links and shortcuts ----------------------------------------------------------------

    @Test
    fun openSettingsSelectsSettingsAndPublishesTheJumpOnce() {
        launch()

        rule.runOnUiThread { state.openSettings(SettingsRoutes.ACCOUNT, AppTab.Chat) }
        rule.waitForIdle()

        assertEquals(AppTab.Settings, rule.runOnUiThread { state.selected })
        val jump = rule.runOnUiThread { state.settingsJump }
        assertNotNull(jump)
        assertEquals(SettingsRoutes.ACCOUNT, jump!!.route)
        assertEquals(AppTab.Chat, jump.origin)

        rule.runOnUiThread { state.onSettingsJumpHandled(jump.id) }
        assertNull(rule.runOnUiThread { state.settingsJump })
    }

    @Test
    fun requestsForBotsTeamsAndFriendsSelectTheirTabs() {
        launch()

        rule.runOnUiThread { state.requestBots("host-1", "session-9") }
        rule.waitForIdle()
        assertSelected(AppTab.Bots)
        val request = rule.runOnUiThread { state.botsRequest }
        assertEquals("host-1", request?.hostId)
        assertEquals("session-9", request?.sessionId)

        rule.runOnUiThread { state.requestTeams("CODE42") }
        rule.waitForIdle()
        assertSelected(AppTab.Teams)
        assertEquals("CODE42", rule.runOnUiThread { state.teamsJoinCode })

        rule.runOnUiThread { state.requestFriends(FriendLink.Add("abc123")) }
        rule.waitForIdle()
        assertSelected(AppTab.Friends)
        val friends = rule.runOnUiThread { state.friendsRequest }
        assertEquals(FriendLink.Add("abc123"), friends?.link)

        // Handling answers by id: a stale id leaves a newer request alone, the matching one clears it.
        rule.runOnUiThread { state.onFriendsRequestHandled(friends!!.id + 1) }
        assertNotNull(rule.runOnUiThread { state.friendsRequest })
        rule.runOnUiThread { state.onFriendsRequestHandled(friends!!.id) }
        assertNull(rule.runOnUiThread { state.friendsRequest })

        // A Friends link is selected like the others from any tab, and each kind of link keeps its own payload.
        tap(AppTab.Chat)
        rule.runOnUiThread { state.requestFriends(FriendLink.Chat("u2")) }
        rule.waitForIdle()
        assertSelected(AppTab.Friends)
        assertEquals(FriendLink.Chat("u2"), rule.runOnUiThread { state.friendsRequest }?.link)
        rule.runOnUiThread { state.requestFriends(FriendLink.Requests) }
        assertEquals(FriendLink.Requests, rule.runOnUiThread { state.friendsRequest }?.link)
    }

    @Test
    fun friendsKeepsItsOwnStackAndBackLeavesItLikeTheOtherTabs() {
        launch()
        tap(AppTab.Friends)
        rule.onNodeWithTag("body.friends").assertIsDisplayed()
        rule.onNodeWithTag("friends.push").performClick()
        rule.waitForIdle()
        rule.onNodeWithTag("friends.depth").assertTextEquals("depth=1")
        assertNoBar()

        // Another tab selected by a link (the bar is hidden on a pushed screen), then back to Friends.
        rule.runOnUiThread { state.select(AppTab.Teams) }
        rule.waitForIdle()
        pressBack()
        tap(AppTab.Friends)
        rule.onNodeWithTag("friends.depth").assertTextEquals("depth=1")

        pressBack()
        rule.onNodeWithTag("friends.depth").assertTextEquals("depth=0")
        assertSelected(AppTab.Friends)
        assertEquals(listOf("friends.pop"), log)

        // On its root a re-tap scrolls to the top, and Back goes to Chat.
        tap(AppTab.Friends)
        assertEquals(listOf("friends.pop", "friends.top"), log)
        pressBack()
        assertSelected(AppTab.Chat)
    }

    // --- the wide layout --------------------------------------------------------------------

    @Test fun messagesAndFriendsHaveIndependentBadgesAndStacks() {
        friendsBadge.value = 2
        messagesBadge.value = 5
        launch(WIDE_WIDTH)
        fun assertBadge(tab: AppTab, count: Int) {
            rule.onNodeWithTag(UiTags.tab(tab.key)).assert(SemanticsMatcher.expectValue(
                SemanticsProperties.StateDescription, rule.activity.getString(R.string.tabs_badge_unread_fmt, count),
            ))
        }
        assertBadge(AppTab.Messages, 5)
        assertBadge(AppTab.Friends, 2)
        tap(AppTab.Messages)
        assertSelected(AppTab.Messages)
        rule.onNodeWithTag("messages.push").performClick()
        tap(AppTab.Friends)
        rule.onNodeWithTag("friends.depth").assertTextEquals("depth=0")
        tap(AppTab.Messages)
        rule.onNodeWithTag("messages.depth").assertTextEquals("depth=1")
        pressBack()
        assertSelected(AppTab.Messages)
        rule.onNodeWithTag("messages.depth").assertTextEquals("depth=0")
    }

    @Test fun wideSidebarRemainsAvailableInDetails() {
        launch(WIDE_WIDTH)
        tap(AppTab.Bots)
        rule.onNodeWithTag("bots.push").performClick()
        assertBarShown()
        tap(AppTab.Friends)
        assertSelected(AppTab.Friends)
    }

    @Test
    fun wide_retapOnATabWithPushedScreensPopsToItsRoot() {
        launch(width = WIDE_WIDTH)
        tap(AppTab.Bots)
        rule.onNodeWithTag("bots.push").performClick()
        rule.waitForIdle()

        tap(AppTab.Bots)

        rule.onNodeWithTag("bots.depth").assertTextEquals("depth=0")
        assertEquals(listOf("bots.toRoot"), log)
    }

    @Test
    fun wide_retapOnChatClosesItsPushedPages() {
        launch(width = WIDE_WIDTH)
        rule.onNodeWithTag("sessions.push").performClick()
        rule.waitForIdle()
        rule.onNodeWithTag("sessions.pages").assertTextEquals("pages=1")
        rule.onNodeWithTag("navigation.drawer").assertIsDisplayed()

        tap(AppTab.Chat)

        rule.onNodeWithTag("sessions.pages").assertTextEquals("pages=0")
    }

    @Test fun chatAndCodeKeepTheirOwnStacksAndBackReturnsToTheSectionLeft() {
        launch()
        rule.runOnIdle { state.showConversation(SessionMode.Code) }
        rule.waitForIdle()
        assertSelected(AppTab.Code)
        assertNoBar()

        rule.runOnIdle { state.select(AppTab.Friends) }
        rule.waitForIdle()
        pressBack()
        assertSelected(AppTab.Code)
        assertEquals(1, rule.runOnIdle { state.depthOf(AppTab.Code) })
        assertEquals(0, rule.runOnIdle { state.depthOf(AppTab.Chat) })
    }

    @Test fun resizingPreservesTheDestinationAndTheLiveConversation() {
        launch(838.dp)
        rule.onNodeWithTag("sessions.draft").performClick()
        tap(AppTab.Notifications)
        rule.runOnIdle { widthDp = 840.dp }
        assertBarShown()
        assertSelected(AppTab.Notifications)
        rule.runOnIdle { widthDp = PHONE_WIDTH }
        tap(AppTab.Chat)
        rule.onNodeWithTag("sessions.drafts").assertTextEquals("drafts=1")
    }

    private companion object {
        val PHONE_WIDTH = 400.dp
        val WIDE_WIDTH = 900.dp
    }
}

/**
 * What the real session host (`RootScreen`) tells the shell: its pushed pages and whether a full-screen
 * overlay covers it. The counters use plain `remember` on purpose, so a
 * recreated host shows up as a reset.
 */
@Composable
private fun StandInSessions(state: TabShellState, log: MutableList<String>) {
    var drafts by remember { mutableIntStateOf(0) }
    var pages by remember { mutableIntStateOf(0) }
    var overlay by remember { mutableStateOf(false) }
    LaunchedEffect(pages, overlay) { state.reportSessionChrome(pages, overlay) }
    BackHandler(enabled = pages > 0) {
        log += "sessions.closePage"
        pages -= 1
    }
    DisposableEffect(state) {
        state.onCloseSessionPages = { pages = 0 }
        onDispose { state.onCloseSessionPages = {} }
    }
    var input by remember { mutableStateOf("") }
    Box(Modifier.fillMaxSize().testTag("sessions.root")) {
        Column(Modifier.fillMaxSize()) {
            Text("drafts=$drafts", Modifier.testTag("sessions.drafts"))
            Text("pages=$pages", Modifier.testTag("sessions.pages"))
            Text("wide=${LocalWideLayout.current}", Modifier.testTag("sessions.wide"))
            Button(onClick = { drafts += 1 }, Modifier.testTag("sessions.draft")) { Text("draft") }
            Button(onClick = { pages += 1 }, Modifier.testTag("sessions.push")) { Text("push page") }
            Button(onClick = { overlay = !overlay }, Modifier.testTag("sessions.overlay")) { Text("overlay") }
            BasicTextField(value = input, onValueChange = { input = it }, modifier = Modifier.testTag("sessions.input"))
        }
        // On the bottom edge, padding the navigation-bar inset the way the real composer area does.
        Text(
            "probe",
            Modifier.align(Alignment.BottomStart).windowInsetsPadding(WindowInsets.navigationBars).testTag("sessions.probe"),
        )
    }
}

/**
 * A Bots / Teams / Settings body in miniature: it reports its depth, pops one screen on Back and
 * answers a re-tap of its tab, the three things section 2.3 asks of every tab.
 */
@Composable
private fun StandInTab(tab: AppTab, modifier: Modifier, log: MutableList<String>) {
    val host = LocalTabHost.current
    var depth by rememberSaveable { mutableIntStateOf(0) }
    LaunchedEffect(depth) { host.reportDepth(tab, depth) }
    BackHandler(enabled = depth > 0) {
        log += "${tab.key}.pop"
        depth -= 1
    }
    OnTabReselected(tab) { pushed ->
        if (pushed > 0) {
            log += "${tab.key}.toRoot"
            depth = 0
        } else {
            log += "${tab.key}.top"
        }
    }
    Column(modifier.testTag("body.${tab.key}")) {
        MainDrawerTitle(stringResource(tab.titleRes))
        Text("depth=$depth", Modifier.testTag("${tab.key}.depth"))
        Text("wide=${LocalWideLayout.current}", Modifier.testTag("${tab.key}.wide"))
        Button(onClick = { depth += 1 }, Modifier.testTag("${tab.key}.push")) { Text("push") }
    }
}
