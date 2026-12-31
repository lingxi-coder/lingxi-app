package com.lingxi.code.bots

import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.bindings.android.RemoteBotStatusFfi
import com.lingxi.code.bindings.android.RemoteBotSummaryFfi
import com.lingxi.code.bindings.android.RemoteBotThreadsStateFfi
import com.lingxi.code.bindings.android.RemoteBotsStateFfi
import com.lingxi.code.bindings.android.RemoteConnectionPhaseFfi
import com.lingxi.code.bindings.android.RemoteConnectionStateFfi
import com.lingxi.code.bindings.android.RemoteFailureFfi
import com.lingxi.code.bindings.android.RemoteFailureKindFfi
import com.lingxi.code.bindings.android.RemoteHostFfi
import com.lingxi.code.bindings.android.RemotePendingActionFfi
import com.lingxi.code.bindings.android.RemoteSessionErrorFfi
import com.lingxi.code.bindings.android.RemoteSessionStatusFfi
import com.lingxi.code.bindings.android.RemoteSessionSummaryFfi
import com.lingxi.code.remote.RemoteBotChatsState
import com.lingxi.code.remote.RemoteBotsState
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import com.lingxi.code.testing.finishComposeFixture
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * What the Bots tab draws for each state of SPEC-mobile-team-bot-ui.md section 4.5 and what its rows ask for
 * (section 4.3). The rows are made by `buildTree`, whose rules the JVM tests cover; these show the drawing of them.
 */
@RunWith(AndroidJUnit4::class)
class BotsTabUiTest {
    // These view assertions use the main dispatcher; no separate coroutine test scheduler is needed.
    @After fun closeFixture() = finishComposeFixture(compose.activity)

    @get:Rule val compose = createAndroidComposeRule<androidx.activity.ComponentActivity>()

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private fun text(id: Int, vararg args: Any) = context.getString(id, *args)

    /** What the rows asked for, in order. */
    private val events = mutableListOf<String>()

    private fun assertEvents(vararg expected: String) = compose.runOnIdle {
        assertEquals(expected.toList(), events)
    }

    private fun revealText(value: String) = compose.onNodeWithTag(BotsTags.TREE)
        .performScrollToNode(hasText(value)).let { compose.onNodeWithText(value) }

    private val actions = BotsActions(
        onSignIn = { events += "signIn" },
        onRetryHosts = { events += "retryHosts" },
        onToggleHost = { hostId, collapsed -> events += "toggleHost:$hostId:$collapsed" },
        onOpenHost = { events += "openHost:$it" },
        onToggleBot = { events += "toggleBot:${it.facts.hostId}/${it.bot.botId}" },
        onOpenChat = { events += "openChat:${it.chat.sessionId}" },
        onNewChat = { events += "newChat:${it.botId}" },
        onShowMore = { hostId, botId -> events += "more:$hostId/$botId" },
        onShowLess = { hostId, botId -> events += "less:$hostId/$botId" },
        onConnect = { events += "connect:$it" },
        onRetryChats = { hostId, botId -> events += "retryChats:$hostId/$botId" },
        onRetryConnection = { events += "retryConnection" },
        onRepair = { events += "repair:$it" },
    )

    // --- builders -------------------------------------------------------------------------------------------------

    private fun host(id: String, online: Boolean = true, paired: Boolean = true, name: String = "Host $id", lastSeen: Long = 0L) =
        RemoteHostFfi(id, name, "macos", "1.0", online, lastSeen.toULong(), paired)

    private fun liveBot(id: String, name: String = "Bot $id", description: String = "does $id", status: RemoteBotStatusFfi = RemoteBotStatusFfi.IDLE, waiting: Int = 0) =
        RemoteBotSummaryFfi(id, name, description, status, waiting.toUInt(), null)

    private fun liveBots(hostId: String, vararg bots: RemoteBotSummaryFfi) = RemoteBotsState(hostId, RemoteBotsStateFfi.Bots(bots.toList()))

    private fun liveChat(id: String, title: String = "Chat $id", status: RemoteSessionStatusFfi = RemoteSessionStatusFfi.IDLE, pending: RemotePendingActionFfi? = null) =
        RemoteSessionSummaryFfi(sessionId = id, title = title, projectLabel = "", status = status, pendingAction = pending, model = null, viewers = 0u)

    private fun heldChats(hostId: String, botId: String, threads: List<RemoteSessionSummaryFfi>?, error: RemoteSessionErrorFfi? = null) =
        RemoteBotChatsState(hostId, mapOf(botId to RemoteBotThreadsStateFfi(threads, error)))

    private fun connection(hostId: String, phase: RemoteConnectionPhaseFfi, code: String? = null, failure: RemoteFailureFfi? = null, everReady: Boolean = false) =
        RemoteConnectionStateFfi(hostId, phase, null, code, failure, 0u, null, null, everReady)

    private fun ready(hostId: String) = connection(hostId, RemoteConnectionPhaseFfi.READY, everReady = true)

    private fun savedBot(id: String, chats: List<ChatItem>? = null) = BotItem(id, "Bot $id", "does $id", chats = chats)

    private fun saved(hostId: String, vararg bots: BotItem, at: Long = System.currentTimeMillis() - 3 * HOUR - 5_000L) =
        BotsSnapshot("u1", hostId, at, bots.toList())

    private fun tree(
        hosts: List<RemoteHostFfi>,
        connection: RemoteConnectionStateFfi? = null,
        bots: RemoteBotsState = RemoteBotsState(),
        chats: RemoteBotChatsState = RemoteBotChatsState(),
        snapshots: List<BotsSnapshot> = emptyList(),
        collapsed: Set<String> = emptySet(),
        expanded: Set<String>? = emptySet(),
        showAll: Set<String> = emptySet(),
    ) = buildTree(TreeInput(hosts, connection, bots, chats, snapshots.associateBy { it.hostId }, collapsed, expanded, showAll))

    private fun showRoot(
        state: RootState,
        rows: List<TreeRow> = emptyList(),
        loading: Boolean = false,
        hostsError: Boolean = false,
        creating: List<String> = emptyList(),
        errors: Map<String, Int> = emptyMap(),
    ) = compose.setContent {
        LingXiTheme(darkTheme = false) {
            BotsRootContent(state, loading, hostsError, rows, creating, errors, actions, rememberLazyListState())
        }
    }

    private fun showTree(
        rows: List<TreeRow>,
        hostsError: Boolean = false,
        creating: List<String> = emptyList(),
        errors: Map<String, Int> = emptyMap(),
    ) = showRoot(RootState.Tree, rows, hostsError = hostsError, creating = creating, errors = errors)

    private fun below(upper: String, lower: String): Boolean =
        compose.onNodeWithText(upper).getBoundsInRoot().top < compose.onNodeWithText(lower).getBoundsInRoot().top

    // --- the whole-page states ------------------------------------------------------------------------------------

    @Test fun signedOutShowsTheGateAndLeadsToSignIn() {
        showRoot(RootState.SignedOut)
        compose.onNodeWithTag(BotsTags.SIGNED_OUT).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_signed_out_title)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_signed_out_body)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_sign_in)).performClick()
        assertEvents("signIn")
    }

    @Test fun theRemotePaneKeepsTheRemoteControllersLabelAndTheDeviceSwitch() {
        showRoot(RootState.NoComputers)
        compose.onNodeWithText(text(R.string.local_bot_title)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.drawer_remote_controllers)).assertIsDisplayed()
        compose.onNodeWithTag("bots.device").assertIsDisplayed()
    }

    @Test fun listedComputersLoadingShowsASpinnerAndLoadingText() {
        showRoot(RootState.Loading)
        compose.onNodeWithTag(BotsTags.LOADING).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_loading)).assertIsDisplayed()
    }

    @Test fun theTreeWaitsForItsSavedChoicesTooWithoutShowingRows() {
        showRoot(RootState.Tree, rows = tree(listOf(host("h1"))), loading = true)
        compose.onNodeWithTag(BotsTags.LOADING).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.TREE).assertDoesNotExist()
    }

    @Test fun aHostsErrorShowsTheMessageAndRetries() {
        showRoot(RootState.Error)
        compose.onNodeWithTag(BotsTags.HOSTS_ERROR).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_hosts_error)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEvents("retryHosts")
    }

    @Test fun noComputersExplainsHowToGetOne() {
        showRoot(RootState.NoComputers)
        compose.onNodeWithTag(BotsTags.NO_COMPUTERS).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_no_computers)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_no_computers_help)).assertIsDisplayed()
    }

    @Test fun aHostsErrorOverAListedTreeKeepsTheTreeAndOffersARetry() {
        showTree(tree(listOf(host("h1"))), hostsError = true)
        compose.onNodeWithTag(BotsTags.HOSTS_ERROR).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.host("h1")).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEvents("retryHosts")
    }

    // --- computer headers -----------------------------------------------------------------------------------------

    @Test fun eachComputerHeaderSaysWhereTheComputerStands() {
        val twoDaysAgo = System.currentTimeMillis() - 2 * DAY - 5_000L
        showTree(
            tree(
                listOf(
                    host("h1", name = "Studio"),
                    host("h2", name = "Laptop"),
                    host("h3", online = false, name = "Old box", lastSeen = twoDaysAgo),
                    host("h4", paired = false, name = "New box"),
                ),
                ready("h1"), liveBots("h1"),
            ),
        )
        compose.onNodeWithText("Studio").assertIsDisplayed()
        compose.onNodeWithText(text(R.string.mobile_bots_connected)).assertIsDisplayed()
        compose.onNodeWithText("Laptop").assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_online)).assertIsDisplayed()
        revealText(
            text(R.string.remote_offline) + " · " + text(R.string.mobile_bots_last_seen_fmt, text(R.string.session_relative_days_ago_fmt, 2)),
        ).assertIsDisplayed()
        revealText(text(R.string.remote_online) + " · " + text(R.string.remote_not_paired)).assertIsDisplayed()
    }

    @Test fun theConnectedComputerComesFirst() {
        showTree(tree(listOf(host("h1", name = "Laptop"), host("h2", name = "Studio")), ready("h2"), liveBots("h2")))
        assertTrue(below("Studio", "Laptop"))
    }

    @Test fun tappingAHeaderCollapsesItAndTappingACollapsedOneOpensIt() {
        val rows = tree(listOf(host("h1"), host("h2")), collapsed = setOf("h2"))
        showTree(rows)
        compose.onNodeWithTag(BotsTags.host("h1")).performClick()
        compose.onNodeWithTag(BotsTags.host("h2")).performClick()
        assertEvents("toggleHost:h1:true", "toggleHost:h2:false")
    }

    @Test fun theDetailsButtonOpensTheComputerPageOfThatComputer() {
        showTree(tree(listOf(host("h1"), host("h2"))))
        compose.onNodeWithTag(BotsTags.info("h2")).performClick()
        assertEvents("openHost:h2")
    }

    @Test fun aCollapsedComputerShowsNoRowsUnderIt() {
        showTree(tree(listOf(host("h1")), ready("h1"), liveBots("h1", liveBot("a")), collapsed = setOf("h1")))
        compose.onNodeWithTag(BotsTags.host("h1")).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.bot("h1", "a")).assertDoesNotExist()
    }

    // --- a section with nothing to list ---------------------------------------------------------------------------

    @Test fun connectedWithBotsNotYetDeliveredSaysLoading() {
        showTree(tree(listOf(host("h1")), ready("h1")))
        compose.onNodeWithTag(BotsTags.state("h1")).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_loading)).assertIsDisplayed()
    }

    @Test fun anOldDesktopSaysItDoesNotSupportBots() {
        showTree(tree(listOf(host("h1")), ready("h1"), RemoteBotsState("h1", RemoteBotsStateFfi.Unavailable)))
        compose.onNodeWithText(text(R.string.mobile_bots_unavailable)).assertIsDisplayed()
    }

    @Test fun aComputerWithNoBotsSaysWhatIsEmptyHowABotGetsHereAndOffersToCheckAgain() {
        showTree(tree(listOf(host("h1")), ready("h1"), liveBots("h1")))
        compose.onNodeWithText(text(R.string.mobile_bots_none_title)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.mobile_bots_none_hint)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.connect("h1")).assertDoesNotExist()
        compose.onNodeWithTag(BotsTags.checkAgain("h1")).assertHeightIsAtLeast(48.dp).performClick()
        // Dialling the computer that is already connected only nudges it to read its Bots again.
        assertEvents("connect:h1")
    }

    private fun speaks(stateRes: Int) = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, text(stateRes))

    @Test fun aComputerHeaderIsAFortyEightDpButtonThatSpeaksCollapsedOrExpanded() {
        showTree(tree(listOf(host("h1"), host("h2")), collapsed = setOf("h1")))
        compose.onNodeWithTag(BotsTags.host("h1")).assertHeightIsAtLeast(48.dp).assert(speaks(R.string.teams_section_collapsed))
        compose.onNodeWithTag(BotsTags.host("h2")).assertHeightIsAtLeast(48.dp).assert(speaks(R.string.teams_section_expanded))
        compose.onNodeWithTag(BotsTags.host("h1")).assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
    }

    @Test fun aBotRowIsAFortyEightDpButtonThatSpeaksCollapsedOrExpanded() {
        showTree(
            tree(
                listOf(host("h1")), ready("h1"), liveBots("h1", liveBot("a"), liveBot("b")),
                chats = heldChats("h1", "a", listOf(liveChat("s1"))), expanded = setOf(BotsLogic.botKey("h1", "a")),
            ),
        )
        compose.onNodeWithTag(BotsTags.bot("h1", "a")).assertHeightIsAtLeast(48.dp).assert(speaks(R.string.teams_section_expanded))
        compose.onNodeWithTag(BotsTags.bot("h1", "b")).assertHeightIsAtLeast(48.dp).assert(speaks(R.string.teams_section_collapsed))
        compose.onNodeWithTag(BotsTags.bot("h1", "b")).assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
    }

    @Test fun theBotChatRowsAndTheShowMoreRowMeetTheFortyEightDpTarget() {
        val chats = (1..BotsLogic.FIRST_CHATS + 2).map { liveChat("s$it") }
        showTree(
            tree(
                listOf(host("h1")), ready("h1"), liveBots("h1", liveBot("a")),
                chats = heldChats("h1", "a", chats), expanded = setOf(BotsLogic.botKey("h1", "a")),
            ),
        )
        compose.onNodeWithTag(BotsTags.newChat("h1", "a")).assertHeightIsAtLeast(48.dp)
        compose.onNodeWithTag(BotsTags.chat("h1", "a", "s1")).assertHeightIsAtLeast(48.dp)
        compose.onNodeWithTag(BotsTags.showMore("h1", "a")).assertHeightIsAtLeast(48.dp)
    }

    @Test fun aComputerNeverConnectedOffersToConnect() {
        showTree(tree(listOf(host("h1"))))
        compose.onNodeWithText(text(R.string.mobile_bots_connect_to_load)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.connect("h1")).performClick()
        assertEvents("connect:h1")
    }

    @Test fun anOfflineComputerWithNothingSavedSaysOfflineAndHowToFixIt() {
        showTree(tree(listOf(host("h1", online = false))))
        compose.onNodeWithText(text(R.string.remote_offline_help)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.connect("h1")).assertDoesNotExist()
    }

    @Test fun anUnpairedComputerOffersToConnectAndPair() {
        showTree(tree(listOf(host("h1", paired = false))))
        compose.onNodeWithText(text(R.string.remote_not_paired)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.connect("h1")).performClick()
        assertEvents("connect:h1")
    }

    // --- saved rows and their notes -------------------------------------------------------------------------------

    @Test fun savedRowsOfAnOnlineComputerCarryTheSavedNote() {
        showTree(tree(listOf(host("h1")), snapshots = listOf(saved("h1", savedBot("a")))))
        compose.onNodeWithText("Bot a").assertIsDisplayed()
        compose.onNodeWithText(text(R.string.mobile_bots_saved_note_fmt, text(R.string.session_relative_hours_ago_fmt, 3))).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.mobile_bots_offline_chats_note)).assertDoesNotExist()
    }

    @Test fun savedRowsOfAnOfflineComputerSayTheirChatsCannotBeOpened() {
        showTree(tree(listOf(host("h1", online = false)), snapshots = listOf(saved("h1", savedBot("a")))))
        compose.onNodeWithText("Bot a").assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.note("h1", BodyNote.SavedNote)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.mobile_bots_offline_chats_note)).assertIsDisplayed()
    }

    // --- connection notes ---------------------------------------------------------------------------------------------

    @Test fun aComputerBeingDialledSaysSo() {
        showTree(tree(listOf(host("h1", name = "Studio")), connection("h1", RemoteConnectionPhaseFfi.CONNECTING)))
        compose.onNodeWithTag(BotsTags.connection("h1")).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_connecting_fmt, "Studio")).assertIsDisplayed()
    }

    @Test fun aComputerThatWaitsForApprovalShowsTheCodeInsideItsSection() {
        showTree(
            tree(listOf(host("h1", name = "Studio", paired = false)), connection("h1", RemoteConnectionPhaseFfi.PAIRING, code = "123456")),
        )
        compose.onNodeWithText(text(R.string.remote_pairing_title)).assertIsDisplayed()
        compose.onNodeWithText("123 456").assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_pairing_waiting)).assertIsDisplayed()
    }

    @Test fun aDroppedLinkSaysItIsReconnecting() {
        showTree(
            tree(listOf(host("h1")), connection("h1", RemoteConnectionPhaseFfi.RECONNECTING, everReady = true), liveBots("h1")),
        )
        compose.onNodeWithText(text(R.string.remote_reconnecting)).assertIsDisplayed()
    }

    @Test fun aFailedConnectionShowsItsMessageAndARetry() {
        val failure = RemoteFailureFfi(RemoteFailureKindFfi.NO_ANSWER, null, false)
        showTree(tree(listOf(host("h1")), connection("h1", RemoteConnectionPhaseFfi.FAILED, failure = failure)))
        compose.onNodeWithText(text(R.string.remote_fail_no_answer)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEvents("retryConnection")
    }

    @Test fun aRevokedPairingOffersToPairAgain() {
        val failure = RemoteFailureFfi(RemoteFailureKindFfi.REVOKED, null, false)
        showTree(tree(listOf(host("h1")), connection("h1", RemoteConnectionPhaseFfi.FAILED, failure = failure)))
        compose.onNodeWithText(text(R.string.remote_fail_revoked)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_pair_again)).performClick()
        assertEvents("repair:h1")
        compose.onNodeWithText(text(R.string.common_retry)).assertDoesNotExist()
    }

    // --- Bot rows ------------------------------------------------------------------------------------------------------

    private val digest = liveBot("b1", "Daily digest", "Sums up the night", RemoteBotStatusFfi.RUNNING, waiting = 2)

    @Test fun aBotRowShowsItsNameDescriptionStatusAndWaitingCount() {
        showTree(tree(listOf(host("h1")), ready("h1"), liveBots("h1", digest)))
        compose.onNodeWithText("Daily digest").assertIsDisplayed()
        compose.onNodeWithText("Sums up the night").assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.BOT_RUNNING, useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_status_running)).assertIsDisplayed()
        compose.onNodeWithContentDescription(text(R.string.remote_bot_waiting_fmt, 2)).assertIsDisplayed()
    }

    @Test fun aBotThatNeedsTheUserSaysSoAndAnIdleOneIsQuiet() {
        showTree(
            tree(
                listOf(host("h1")), ready("h1"),
                liveBots("h1", liveBot("b1", "Needy", status = RemoteBotStatusFfi.REQUIRES_ACTION), liveBot("b2", "Calm")),
            ),
        )
        compose.onNodeWithText(text(R.string.remote_status_requires_action)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_status_idle)).assertIsDisplayed()
    }

    @Test fun aBotThatWaitsOnNobodyShowsNoWaitingBadge() {
        showTree(tree(listOf(host("h1")), ready("h1"), liveBots("h1", liveBot("b1", "Calm"))))
        compose.onNodeWithContentDescription(text(R.string.remote_bot_waiting_fmt, 0)).assertDoesNotExist()
    }

    @Test fun tappingABotAsksToToggleIt() {
        showTree(tree(listOf(host("h1")), ready("h1"), liveBots("h1", digest)))
        compose.onNodeWithTag(BotsTags.bot("h1", "b1")).performClick()
        assertEvents("toggleBot:h1/b1")
    }

    @Test fun botsAreListedByActivityThenName() {
        showTree(tree(listOf(host("h1")), ready("h1"), liveBots("h1", liveBot("a", "Zed"), liveBot("b", "Alpha"))))
        assertTrue(below("Alpha", "Zed"))
    }

    // --- an open Bot ---------------------------------------------------------------------------------------------------

    private fun openTree(chats: RemoteBotChatsState = RemoteBotChatsState(), connection: RemoteConnectionStateFfi = ready("h1")) =
        tree(listOf(host("h1")), connection, liveBots("h1", digest), chats, expanded = setOf("h1/b1"))

    @Test fun anOpenBotOffersNewChatAboveItsChatsInTheHostsOrder() {
        showTree(openTree(heldChats("h1", "b1", listOf(liveChat("s2", "Tuesday run"), liveChat("s1", "Monday run")))))
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsEnabled()
        compose.onNodeWithText(text(R.string.remote_bot_new_chat)).assertIsDisplayed()
        assertTrue(below(text(R.string.remote_bot_new_chat), "Tuesday run"))
        assertTrue(below("Tuesday run", "Monday run"))
    }

    @Test fun tappingNewChatAsksForOneOnThatBot() {
        showTree(openTree(heldChats("h1", "b1", emptyList())))
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsDisplayed().assertIsEnabled().performClick()
        assertEvents("newChat:b1")
    }

    @Test fun newChatIsOffWhileTheLinkIsNotReady() {
        showTree(openTree(heldChats("h1", "b1", emptyList()), connection("h1", RemoteConnectionPhaseFfi.RECONNECTING, everReady = true)))
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsNotEnabled()
    }

    @Test fun newChatIsOffOnAnOfflineComputer() {
        showTree(
            tree(
                listOf(host("h1", online = false)),
                snapshots = listOf(saved("h1", savedBot("a", chats = listOf(ChatItem("s1", "Saved chat"))))),
                expanded = setOf("h1/a"),
            ),
        )
        compose.onNodeWithTag(BotsTags.newChat("h1", "a")).assertIsNotEnabled()
        compose.onNodeWithText("Saved chat").assertIsDisplayed()
    }

    @Test fun newChatIsOffWhileOneIsBeingMade() {
        showTree(openTree(heldChats("h1", "b1", emptyList())), creating = listOf("h1/b1"))
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsNotEnabled()
    }

    @Test fun aChatThatCouldNotBeStartedSaysWhyUnderNewChat() {
        showTree(openTree(heldChats("h1", "b1", emptyList())), errors = mapOf("h1/b1" to R.string.remote_err_capacity))
        compose.onNodeWithTag(BotsTags.chatError("h1", "b1")).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.remote_err_capacity)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsEnabled()
    }

    @Test fun anOpenBotWhoseChatsLoadSaysSo() {
        showTree(openTree())
        compose.onNodeWithText(text(R.string.mobile_bots_chats_loading)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsEnabled()
    }

    @Test fun anOpenBotWhoseChatsFailedOffersARetry() {
        showTree(openTree(heldChats("h1", "b1", null, RemoteSessionErrorFfi("timeout", "slow"))))
        compose.onNodeWithText(text(R.string.mobile_bots_chats_failed)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEvents("retryChats:h1/b1")
    }

    @Test fun aFailedListingKeepsTheChatsThatWereHeld() {
        showTree(openTree(heldChats("h1", "b1", listOf(liveChat("s1", "Monday run")), RemoteSessionErrorFfi("internal", "offline"))))
        compose.onNodeWithText("Monday run").assertIsDisplayed()
        compose.onNodeWithText(text(R.string.mobile_bots_chats_failed)).assertIsDisplayed()
    }

    @Test fun anOpenBotWithNoChatsSaysSo() {
        showTree(openTree(heldChats("h1", "b1", emptyList())))
        compose.onNodeWithText(text(R.string.remote_bot_no_chats)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertIsEnabled()
    }

    @Test fun aBotThatIsGoneSaysSoAndOffersNoNewChat() {
        showTree(openTree(heldChats("h1", "b1", null, RemoteSessionErrorFfi("not_remote_enabled", "off"))))
        compose.onNodeWithText(text(R.string.remote_bot_gone)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.newChat("h1", "b1")).assertDoesNotExist()
    }

    // --- chats ---------------------------------------------------------------------------------------------------------

    @Test fun tappingAChatOpensIt() {
        showTree(openTree(heldChats("h1", "b1", listOf(liveChat("s1", "Monday run")))))
        compose.onNodeWithTag(BotsTags.chat("h1", "b1", "s1")).performClick()
        assertEvents("openChat:s1")
    }

    @Test fun aBlankChatTitleReadsAsUntitled() {
        showTree(openTree(heldChats("h1", "b1", listOf(liveChat("s1", "")))))
        compose.onNodeWithText(text(R.string.remote_untitled)).assertIsDisplayed()
    }

    @Test fun aChatShowsWhatItWaitsOnOrThatItRuns() {
        showTree(
            openTree(
                heldChats(
                    "h1", "b1",
                    listOf(
                        liveChat("s1", "Asking", RemoteSessionStatusFfi.REQUIRES_ACTION, RemotePendingActionFfi.PERMISSION),
                        liveChat("s2", "Working", RemoteSessionStatusFfi.RUNNING),
                    ),
                ),
            ),
        )
        compose.onNodeWithText(text(R.string.remote_needs_permission)).assertIsDisplayed()
        compose.onNodeWithTag(BotsTags.chat("h1", "b1", "s2")).assertIsDisplayed()
    }

    // --- the window of chats -------------------------------------------------------------------------------------------

    private fun manyChats(count: Int) = (1..count).map { liveChat("c$it", "Run $it") }

    @Test fun aBotShowsFiveChatsThenOffersTheRest() {
        showTree(openTree(heldChats("h1", "b1", manyChats(6))))
        revealText("Run 5").assertIsDisplayed()
        compose.onNodeWithText("Run 6").assertDoesNotExist()
        revealText(text(R.string.mobile_bots_show_more_fmt, 1)).performClick()
        assertEvents("more:h1/b1")
    }

    @Test fun showingAllOffersToShowFewer() {
        val rows = tree(
            listOf(host("h1")), ready("h1"), liveBots("h1", digest), heldChats("h1", "b1", manyChats(6)),
            expanded = setOf("h1/b1"), showAll = setOf("h1/b1"),
        )
        showTree(rows)
        revealText("Run 6").assertIsDisplayed()
        revealText(text(R.string.chat_tool_show_less)).performClick()
        assertEvents("less:h1/b1")
    }

    @Test fun fiveChatsOfferNothingMore() {
        showTree(openTree(heldChats("h1", "b1", manyChats(5))))
        compose.onNodeWithTag(BotsTags.showMore("h1", "b1")).assertDoesNotExist()
        compose.onNodeWithTag(BotsTags.showLess("h1", "b1")).assertDoesNotExist()
    }
}

private const val HOUR = 3_600_000L
private const val DAY = 24 * HOUR
