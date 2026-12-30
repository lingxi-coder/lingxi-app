package com.lingxi.code.friends

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.settings.SettingsRoutes
import com.lingxi.code.tabs.AppTab
import com.lingxi.code.tabs.FriendsRequest
import com.lingxi.code.tabs.LocalTabHost
import com.lingxi.code.tabs.TabHost
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamLastMessage
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamMessagingState
import com.lingxi.code.teams.TeamsTags
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The Friends screens on a device (docs/FRIENDS-CLIENTS.md D3 to D8, D11, D12, D21, D23, D26, D27): the list with its Team invitations, Add
 * friend, the friend-link dialog, Profile settings, Blocked people, the friendship's Bots and the Invite friends sheet are driven with
 * hand-made state and callbacks, so no Firebase project or account is needed. The signed-out
 * gate of the tab runs against the real default app and is skipped when someone is signed in on the device. The rules behind the
 * screens (order, filter, unread, badge, query kinds, relation actions, errors) run on the JVM in `FriendsLogicTest` against the shared
 * vectors; the workspace and the lookup flow in `FriendsWorkspaceTest` and `FriendLookupTest`.
 *
 * The content is laid out at a fixed dp size under a small fixed density, so every row is composed whatever the device is.
 */
@RunWith(AndroidJUnit4::class)
class FriendsScreensUiTest {
    @After fun closeFixture() = finishComposeFixture(rule.activity)

    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val events = mutableListOf<String>()
    private val lookups = mutableListOf<FriendProof>()
    private val searches = mutableListOf<Pair<String, Boolean>>()
    private val notes = mutableListOf<String>()
    private val forms = mutableListOf<ProfileForm>()
    private var state by mutableStateOf(FriendsState())
    private var lookup by mutableStateOf(LookupState())

    private val uid = "u1"
    private val base = 1_793_606_400_000L
    private val code = "c".repeat(32)

    // --- Fixtures ----------------------------------------------------------------------------------------------------

    private fun friend(
        id: String, name: String, handle: String? = null, lastSeq: Long = 0, readSeq: Long = 0, at: Long? = null, preview: String = "hi", author: String = "u9",
        recalled: Boolean = false,
    ) = FriendCard(
        id, FriendState.Friends, name, handle, null, 0, PairRef("f_$id", 1), lastSeq, readSeq,
        at?.let { TeamLastMessage("m$id", maxOf(lastSeq, 1), it, "user", author, null, preview, recalled) },
    )

    private fun request(id: String, kind: FriendState, name: String, handle: String? = null, note: String? = null, since: Long = base) =
        FriendCard(id, kind, name, handle, note, since)

    private fun profile(name: String = "Me", handle: String? = "me_1", linkOn: Boolean = true, byHandle: Boolean = true, byEmail: Boolean = true) =
        FriendProfile(uid, name, handle, byHandle, byEmail, if (linkOn) FriendCode(code, "https://lingxios.net/open/friend/add?code=$code") else null)

    private fun loaded(vararg cards: FriendCard, profile: FriendProfile? = profile()) =
        FriendsState(uid = uid, cards = cards.toList(), cardsLoaded = true, profile = profile)

    private fun found(relation: FriendRelation, proof: FriendProof = FriendProof.Handle("ann"), name: String = "Ann", handle: String? = "ann") =
        LookupState(proof = proof, result = LookupResult("u2", name, handle, relation))

    // --- Hosting -----------------------------------------------------------------------------------------------------

    private fun show(height: Dp = 1600.dp, content: @Composable () -> Unit) {
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                CompositionLocalProvider(LocalDensity provides Density(density = 0.5f, fontScale = 1f)) {
                    Box(Modifier.requiredSize(400.dp, height)) { content() }
                }
            }
        }
        rule.waitForIdle()
    }

    private fun showList(initial: FriendsState, height: Dp = 1600.dp) {
        state = initial
        show(height) {
            FriendsListScreen(
                state = state, uid = uid, onClose = { events += "close" }, listState = rememberLazyListState(), scrollToRequests = 0,
                onOpenChat = { events += "chat:$it" }, onAdd = { events += "add" }, onMe = { events += "me" }, onProfile = { events += "profile" }, onBlocked = { events += "blocked" },
                onRetry = { events += "retry" }, onRetryProfile = { events += "retryProfile" },
                onAccept = { events += "accept:$it" }, onDecline = { events += "decline:$it" }, onCancel = { events += "cancel:$it" },
                onJoinOffer = { events += "join:$it" }, onDeclineOffer = { events += "declineOffer:$it" },
            )
        }
    }

    private fun showAdd(initial: FriendsState = loaded(), lookupState: LookupState = LookupState(), showBack: Boolean = true) {
        state = initial
        lookup = lookupState
        show {
            AddFriendScreen(
                state = state, lookup = lookup, showBack = showBack, onClose = { events += "close" }, onOpenChat = { events += "chat:$it" },
                onLookup = { lookups += it }, onSearchHandles = { query, debounce -> searches += query to debounce },
                onBackToResults = { events += "backToResults" }, onSelect = { events += "select:${it.uid}" }, onConfirm = { notes += it }, onClear = { events += "clear" },
            )
        }
    }

    private fun showMyCard(initial: FriendsState = loaded()) {
        state = initial
        show {
            MyFriendCardScreen(
                state = state, showBack = true, onClose = { events += "close" },
                onLoadProfile = { events += "load" }, onRotateCode = { events += "rotate" },
                onRevokeCode = { events += "revoke" }, onProfile = { events += "profile" },
                onBlocked = { events += "blocked" },
            )
        }
    }

    private fun showDialog(initial: LookupState) {
        lookup = initial
        show {
            FriendLinkDialog(
                lookup = lookup, onConfirm = { events += "confirm" }, onRetry = { events += "retry" }, onOpenChat = { events += "chat:$it" },
                onDismiss = { events += "dismiss" },
            )
        }
    }

    private fun showProfile(initial: FriendsState, showBack: Boolean = true) {
        state = initial
        show {
            FriendProfileScreen(
                state = state, showBack = showBack, onClose = { events += "close" }, onLoad = { events += "load" }, onSave = { forms += it },
            )
        }
    }

    private fun showBlocked(initial: FriendsState, showBack: Boolean = true) {
        state = initial
        show {
            BlockedPeopleScreen(
                state = state, showBack = showBack, onClose = { events += "close" }, onRetry = { events += "retry" }, onUnblock = { events += "unblock:$it" },
            )
        }
    }

    private fun text(id: Int, vararg args: Any): String = rule.activity.getString(id, *args)
    private fun top(tag: String) = rule.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.top
    private fun inDialog(label: String) = hasText(label) and hasAnyAncestor(isDialog())
    private fun update(change: () -> Unit) {
        rule.runOnUiThread(change)
        rule.waitForIdle()
    }

    // --- The list (D3, D4, D5) --------------------------------------------------------------------------------------

    @Test fun requestsComeFirstThenFriendsByActivityThenName() {
        showList(
            loaded(
                request("i1", FriendState.Incoming, "Ivy", since = base - 1_000), request("i2", FriendState.Incoming, "Ian", since = base),
                request("o1", FriendState.Outgoing, "Oz"),
                friend("f_cy", "Cy"), friend("f_dee", "dee"), friend("f_bob", "Bob", at = base, lastSeq = 1), friend("f_ann", "Ann", at = base + 3_600_000, lastSeq = 1),
            ),
        )
        val order = listOf(
            FriendsTags.REQUESTS, FriendsTags.row("i2"), FriendsTags.row("i1"), FriendsTags.row("o1"),
            FriendsTags.row("f_ann"), FriendsTags.row("f_bob"), FriendsTags.row("f_cy"), FriendsTags.row("f_dee"),
        )
        order.forEach { rule.onNodeWithTag(it).assertIsDisplayed() }
        val tops = order.map(::top)
        assertEquals("rows are not in the expected order: $tops", tops.sorted(), tops)
        rule.onNodeWithText(text(R.string.friends_requests_received)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_requests_sent)).assertIsDisplayed()
    }

    @Test fun aFriendRowShowsTheNameThePreviewAndTheUnreadCountCappedAt99() {
        showList(
            loaded(
                friend("a", "Ann", at = base, lastSeq = 9, readSeq = 4, preview = "see you"),
                friend("b", "Bob", at = base - 1, lastSeq = 250, readSeq = 0, preview = "lots"),
                friend("c", "Cy", at = base - 2, lastSeq = 3, readSeq = 3, preview = "read"),
            ),
        )
        rule.onNodeWithTag(FriendsTags.row("a")).assert(hasText("Ann") and hasText("see you") and hasContentDescription(text(R.string.tabs_badge_unread_fmt, 5)))
        assertEquals("99+", com.lingxi.code.tabs.TabLogic.tabBadgeText(250))
        rule.onNodeWithTag(FriendsTags.row("b")).assert(hasContentDescription(text(R.string.tabs_badge_unread_fmt, 250)))
        rule.onNodeWithTag(FriendsTags.row("c")).assert(hasText("read") and hasContentDescription(text(R.string.tabs_badge_unread_fmt, 3)).not())
    }

    @Test fun theLinePreviewIsTheTeamsPreviewAndAFriendWithoutMessagesSaysSo() {
        showList(
            loaded(
                friend("a", "Ann"),
                friend("b", "Bob", at = base - 1, lastSeq = 1, author = uid, preview = "mine"),
                friend("c", "Cy", at = base - 2, lastSeq = 1, preview = "", recalled = true),
                friend("d", "Dee", at = base - 3, lastSeq = 1, preview = ""),
            ),
        )
        rule.onNodeWithTag(FriendsTags.row("a")).assert(hasText(text(R.string.teams_preview_none)))
        rule.onNodeWithTag(FriendsTags.row("b")).assert(hasText(text(R.string.teams_preview_you), substring = true) and hasText("mine", substring = true))
        rule.onNodeWithTag(FriendsTags.row("c")).assert(hasText(text(R.string.teams_message_recalled)))
        rule.onNodeWithTag(FriendsTags.row("d")).assert(hasText(text(R.string.teams_preview_non_text)))
    }

    @Test fun tappingARowOpensThatFriendsChat() {
        showList(loaded(friend("a", "Ann"), friend("b", "Bob")))
        rule.onNodeWithTag(FriendsTags.row("b")).performClick()
        assertEquals(listOf("chat:b"), events)
    }

    // --- Requests (D4) ---------------------------------------------------------------------------------------------

    @Test fun aReceivedRequestShowsItsNoteAndAcceptAndDeclineAnswerIt() {
        showList(loaded(request("i1", FriendState.Incoming, "Ivy", handle = "ivy_1", note = "from the book club")))
        rule.onNodeWithTag(FriendsTags.row("i1")).assert(
            hasAnyDescendant(hasText("Ivy")) and hasAnyDescendant(hasText("@ivy_1")) and hasAnyDescendant(hasText("from the book club")),
        )
        rule.onNodeWithTag(FriendsTags.cancel("i1")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.accept("i1")).performClick()
        rule.onNodeWithTag(FriendsTags.decline("i1")).performClick()
        assertEquals(listOf("accept:i1", "decline:i1"), events)
    }

    @Test fun aSentRequestSaysSoAndCancelWithdrawsIt() {
        showList(loaded(request("o1", FriendState.Outgoing, "Oz")))
        rule.onNodeWithTag(FriendsTags.row("o1")).assert(hasAnyDescendant(hasText(text(R.string.friends_request_sent))))
        rule.onNodeWithTag(FriendsTags.accept("o1")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.cancel("o1")).performClick()
        assertEquals(listOf("cancel:o1"), events)
    }

    @Test fun aRowWithACallInFlightIsDisabledAndAFailedOneShowsItsError() {
        showList(
            loaded(request("i1", FriendState.Incoming, "Ivy"), request("i2", FriendState.Incoming, "Ian", since = base - 1))
                .copy(rowOps = mapOf("i1" to FriendsOp(busy = true), "i2" to FriendsOp(error = FriendsError.RateLimited))),
        )
        rule.onNodeWithTag(FriendsTags.accept("i1")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.decline("i1")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.accept("i2")).assertIsEnabled()
        rule.onNodeWithText(text(R.string.friends_error_rate_limited)).assertIsDisplayed()
    }

    @Test fun aNoteIsAtMostTwoLines() {
        val long = (1..60).joinToString(" ") { "word$it" }
        showList(
            loaded(
                request("i1", FriendState.Incoming, "Ivy", note = long),
                request("i2", FriendState.Incoming, "Ian", note = "hi", since = base - 1),
            ),
        )
        // The space between baselines need not equal a single line's measured height.
        fun noteLayout(note: String): TextLayoutResult {
            val layouts = mutableListOf<TextLayoutResult>()
            rule.onNodeWithText(note, useUnmergedTree = true).assertIsDisplayed()
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            return layouts.single()
        }
        val tall = noteLayout(long)
        val short = noteLayout("hi")
        assertEquals(2, tall.lineCount)
        assertTrue("the long note should end in an ellipsis", tall.isLineEllipsized(1))
        assertEquals(1, short.lineCount)
        assertFalse("the short note should be complete", short.isLineEllipsized(0))
    }

    @Test fun aGroupPastTwentyRowsEndsWithShowAllWhichExpandsIt() {
        val many = (1..23).map { request("i%02d".format(it), FriendState.Incoming, "P$it", since = base - it) }
        showList(loaded(*many.toTypedArray()), height = 8000.dp)
        val showAll = text(R.string.friends_show_all_fmt, 23)

        (1..20).forEach { rule.onNodeWithTag(FriendsTags.row("i%02d".format(it))).assertExists() }
        rule.onNodeWithTag(FriendsTags.row("i21")).assertDoesNotExist()
        rule.onNodeWithText(showAll).performClick()
        rule.waitForIdle()

        rule.onNodeWithTag(FriendsTags.row("i23")).assertExists()
        rule.onNodeWithText(showAll).assertDoesNotExist()
    }

    // --- Loading, empty and failed (D3) ----------------------------------------------------------------------------

    @Test fun loadingEmptyAndFailedAreThreeDifferentStates() {
        showList(FriendsState(uid = uid))
        rule.onNodeWithTag(FriendsTags.LOADING).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.EMPTY).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.LOAD_FAILED).assertDoesNotExist()

        update { state = FriendsState(uid = uid, cardsFailed = true) }
        rule.onNodeWithTag(FriendsTags.LOAD_FAILED).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.LOADING).assertDoesNotExist()
        rule.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEquals(listOf("retry"), events)

        update { state = FriendsState(uid = uid, cardsLoaded = true) }
        rule.onNodeWithTag(FriendsTags.EMPTY).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_empty_title)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_add)).performClick()
        assertEquals(listOf("retry", "add"), events)
    }

    @Test fun aListenerThatFailsLaterKeepsTheListAndOffersRetryInline() {
        showList(loaded(friend("a", "Ann")).copy(cardsFailed = true))
        rule.onNodeWithTag(FriendsTags.row("a")).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_load_error)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEquals(listOf("retry"), events)
    }

    // --- The filter (D5) -------------------------------------------------------------------------------------------

    @Test fun theFilterNarrowsFriendsByNameOrUsernameAndLeavesTheRequestsAlone() {
        showList(
            loaded(
                request("i1", FriendState.Incoming, "Ivy"),
                friend("a", "Zoe", handle = "zoe_m"), friend("b", "Bob", handle = "bobby"), friend("c", "Cy"),
            ),
        )
        rule.onNodeWithTag(FriendsTags.SEARCH).performClick()
        rule.onNodeWithTag(FriendsTags.FILTER_FIELD).performTextInput("ZOE")
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.row("a")).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.row("b")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.row("c")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.row("i1")).assertIsDisplayed()

        rule.onNodeWithTag(FriendsTags.FILTER_FIELD).performTextReplacement("@bobby")
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.row("b")).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.row("a")).assertDoesNotExist()

        rule.onNodeWithTag(FriendsTags.FILTER_FIELD).performTextReplacement("nobody at all")
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.FILTER_EMPTY).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.row("i1")).assertIsDisplayed()

        rule.onNodeWithContentDescription(text(R.string.common_close)).performClick()
        rule.waitForIdle()
        listOf("a", "b", "c", "i1").forEach { rule.onNodeWithTag(FriendsTags.row(it)).assertIsDisplayed() }
        rule.onNodeWithTag(FriendsTags.FILTER_EMPTY).assertDoesNotExist()
    }

    // --- The name banner and the header (D3) -----------------------------------------------------------------------

    @Test fun theFallbackNameShowsTheBannerThatOpensTheProfile() {
        showList(loaded(friend("a", "Ann"), profile = profile(name = FriendsLogic.FALLBACK_NAME)))
        rule.onNodeWithTag(FriendsTags.NAME_BANNER).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_name_prompt)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_name_prompt_action)).performClick()
        assertEquals(listOf("profile"), events)
    }

    @Test fun aChosenNameOrAnUnknownProfileShowsNoBanner() {
        showList(loaded(friend("a", "Ann"), profile = profile(name = "Mia")))
        rule.onNodeWithTag(FriendsTags.NAME_BANNER).assertDoesNotExist()
        update { state = loaded(friend("a", "Ann"), profile = null) }
        rule.onNodeWithTag(FriendsTags.NAME_BANNER).assertDoesNotExist()
    }

    @Test fun aProfileThatFailedToLoadShowsAnInlineRetry() {
        showList(loaded(friend("a", "Ann"), profile = null).copy(profileOp = FriendsOp(error = FriendsError.Network)))
        rule.onNodeWithTag(FriendsTags.PROFILE_ERROR).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_error_network)).assertIsDisplayed()
        rule.onNode(hasText(text(R.string.common_retry)) and hasAnyAncestor(hasTestTag(FriendsTags.PROFILE_ERROR))).performClick()
        assertEquals(listOf("retryProfile"), events)
    }

    @Test fun theHeaderOffersAddAndAMenuWithExactlyProfileSettingsAndBlockedPeople() {
        showList(loaded(friend("a", "Ann")))
        rule.onNodeWithText(text(R.string.friends_contacts)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.ADD).performClick()
        assertEquals(listOf("add"), events)

        rule.onNodeWithTag(FriendsTags.MORE).performClick()
        rule.onNodeWithText(text(R.string.friends_profile_title)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_blocked_title)).assertIsDisplayed()
        rule.onAllNodes(hasClickAction() and hasAnyAncestor(isPopup())).assertCountEquals(2)
        rule.onNodeWithText(text(R.string.friends_profile_title)).performClick()
        rule.waitForIdle()
        assertEquals(listOf("add", "profile"), events)

        rule.onNodeWithTag(FriendsTags.MORE).performClick()
        rule.onNodeWithText(text(R.string.friends_blocked_title)).performClick()
        rule.waitForIdle()
        assertEquals(listOf("add", "profile", "blocked"), events)
    }

    // --- Add friend (D6, D7) ---------------------------------------------------------------------------------------

    @Test fun meIsAvailableWithNoFriends() {
        showList(loaded())
        rule.onNodeWithTag(FriendsTags.ME).performClick()
        assertEquals(listOf("me"), events)
    }

    @Test fun addFriendShowsSearchWithoutMyInviteLink() {
        showAdd()
        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.LINK_CARD).assertDoesNotExist()
        assertTrue(events.isEmpty())
    }

    @Test fun myLinkCardShowsTheLinkItsFourActionsAndTheDisclosureBelowIt() {
        showMyCard()
        assertTrue("the profile is asked for on every open: $events", "load" in events)
        rule.onNodeWithTag(FriendsTags.LINK_CARD).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.LINK_QR).assertIsDisplayed()
        rule.onNodeWithText("https://lingxios.net/open/friend/add?code=$code").assertIsDisplayed()
        listOf(FriendsTags.LINK_COPY, FriendsTags.LINK_SHARE, FriendsTags.LINK_RESET, FriendsTags.LINK_OFF).forEach { rule.onNodeWithTag(it).assertIsDisplayed() }
        rule.onNodeWithTag(FriendsTags.LINK_CREATE).assertDoesNotExist()

        val card = rule.onNodeWithTag(FriendsTags.LINK_CARD).fetchSemanticsNode().boundsInRoot
        val disclosure = rule.onNodeWithText(text(R.string.friends_link_disclosure)).fetchSemanticsNode().boundsInRoot
        assertTrue("the disclosure (top ${disclosure.top}) sits under the card (bottom ${card.bottom})", disclosure.top >= card.bottom - 1f)
    }

    @Test fun copyingTheLinkSaysSoInline() {
        showMyCard()
        rule.onNodeWithText(text(R.string.friends_link_copied)).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.LINK_COPY).performClick()
        rule.onNodeWithText(text(R.string.friends_link_copied)).assertIsDisplayed()
    }

    @Test fun resetAndTurnOffAskBeforeTheyActAndCancelChangesNothing() {
        showMyCard()
        rule.onNodeWithTag(FriendsTags.LINK_RESET).performClick()
        rule.onNodeWithText(text(R.string.friends_link_reset_title)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_link_reset_body)).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.common_cancel))).performClick()
        rule.waitForIdle()
        assertTrue("nothing was sent: $events", "rotate" !in events && "revoke" !in events)

        rule.onNodeWithTag(FriendsTags.LINK_RESET).performClick()
        rule.onNode(inDialog(text(R.string.friends_link_reset))).performClick()
        rule.waitForIdle()
        assertEquals(1, events.count { it == "rotate" })

        rule.onNodeWithTag(FriendsTags.LINK_OFF).performClick()
        rule.onNodeWithText(text(R.string.friends_link_off_title)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_link_off_body)).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.friends_link_off))).performClick()
        rule.waitForIdle()
        assertEquals(1, events.count { it == "revoke" })
    }

    @Test fun withoutALinkTheCardOffersToCreateOne() {
        showMyCard(loaded(profile = profile(linkOn = false)))
        rule.onNodeWithText(text(R.string.friends_link_is_off)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.LINK_COPY).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.LINK_QR).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.LINK_CREATE).performClick()
        assertEquals(1, events.count { it == "rotate" })

        update { state = state.copy(linkOp = FriendsOp(busy = true)) }
        rule.onNodeWithTag(FriendsTags.LINK_CREATE).assertIsNotEnabled()
    }

    @Test fun aRotateThatFailedShowsItsErrorInTheCard() {
        showMyCard(loaded().copy(linkOp = FriendsOp(error = FriendsError.Network)))
        rule.onNodeWithText(text(R.string.friends_error_network)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.LINK_COPY).assertIsDisplayed()
    }

    @Test fun theLinkCardWaitsForTheProfileAndOffersRetryWhenItFails() {
        showMyCard(FriendsState(uid = uid))
        rule.onNodeWithTag(FriendsTags.LINK_COPY).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.PROFILE_ERROR).assertDoesNotExist()

        update { state = FriendsState(uid = uid, profileOp = FriendsOp(error = FriendsError.Network)) }
        rule.onNodeWithTag(FriendsTags.PROFILE_ERROR).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEquals(2, events.count { it == "load" })
    }

    @Test fun backOnAPhoneAndCloseBesideTheListBothLeaveTheScreen() {
        showAdd(showBack = true)
        rule.onNodeWithTag(FriendsTags.BACK).assert(hasContentDescription(text(R.string.remote_back)))
        rule.onNodeWithTag(FriendsTags.BACK).performClick()
        assertEquals(1, events.count { it == "close" })
    }

    @Test fun besideTheListTheHeaderOffersCloseInsteadOfBack() {
        showAdd(showBack = false)
        rule.onNodeWithTag(FriendsTags.BACK).assert(hasContentDescription(text(R.string.common_close)))
    }

    @Test fun typingSearchesUsernamesAndEmailOrLinksRequireSubmission() {
        showAdd()
        rule.onNodeWithTag(FriendsTags.SEARCH_ACTION).assertIsNotEnabled()

        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).performTextInput("@ann_1")
        rule.waitForIdle()
        assertEquals(listOf("ann_1" to true), searches)
        assertTrue(lookups.isEmpty())
        assertTrue("editing the field drops the card: $events", "clear" in events)
        rule.onNodeWithTag(FriendsTags.SEARCH_ACTION).assertIsEnabled().performClick()

        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).performTextReplacement("Ann@Example.com")
        rule.onNodeWithTag(FriendsTags.SEARCH_ACTION).performClick()

        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).performTextReplacement("https://lingxios.net/open/friend/add?code=$code")
        rule.onNodeWithTag(FriendsTags.SEARCH_ACTION).performClick()

        assertEquals(listOf(FriendProof.Email("ann@example.com"), FriendProof.Code(code)), lookups)
        assertTrue(("ann_1" to false) in searches)
    }

    @Test fun theKeyboardsSearchKeyLooksUpLikeTheButton() {
        showAdd()
        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).performTextInput("ann_1")
        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).performImeAction()
        assertTrue(("ann_1" to false) in searches)
    }

    @Test fun textThatIsNoneOfTheThreeKindsShowsTheHintAndCannotBeLookedUp() {
        showAdd()
        rule.onNodeWithText(text(R.string.friends_search_hint)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.SEARCH_ACTION).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).performTextInput("not a person!")
        rule.waitForIdle()
        rule.onNodeWithText(text(R.string.friends_search_hint)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.SEARCH_ACTION).assertIsNotEnabled()
    }

    // --- The result card (D6) --------------------------------------------------------------------------------------

    @Test fun aStrangerOffersAnOptionalNoteAndAddSendsIt() {
        showAdd(lookupState = found(FriendRelation.None))
        rule.onNodeWithTag(FriendsTags.RESULT).assertIsDisplayed()
        rule.onNodeWithText("Ann").assertIsDisplayed()
        rule.onNodeWithText("@ann").assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).performTextInput("from the book club")
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).assertIsEnabled().performClick()
        assertEquals(listOf("from the book club"), notes)
    }

    @Test fun theNoteStopsAtTwoHundredCharacters() {
        showAdd(lookupState = found(FriendRelation.None))
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).performTextInput("x".repeat(FriendsLogic.NOTE_MAX))
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).performTextInput("y")
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).assert(hasText("x".repeat(FriendsLogic.NOTE_MAX)))
    }

    @Test fun aPersonFoundByFriendLinkHasNoNoteField() {
        showAdd(lookupState = found(FriendRelation.None, proof = FriendProof.Code(code)))
        rule.onNodeWithTag(FriendsTags.RESULT).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).performClick()
        assertEquals(listOf(""), notes)
    }

    @Test fun someoneWhoAskedFirstOffersAcceptWithNoNote() {
        showAdd(lookupState = found(FriendRelation.Incoming))
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).assert(hasText(text(R.string.friends_request_accept)))
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).performClick()
        assertEquals(listOf(""), notes)
    }

    @Test fun aRequestAlreadySentShowsADisabledRequestSent() {
        showAdd(lookupState = found(FriendRelation.Outgoing))
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).assertIsNotEnabled().assert(hasText(text(R.string.friends_request_sent)))
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).assertDoesNotExist()
    }

    @Test fun aFriendShowsFriendsWithOpenChat() {
        showAdd(lookupState = found(FriendRelation.Friends))
        rule.onNodeWithText(text(R.string.friends_relation_friends)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).assert(hasText(text(R.string.friends_open_chat))).performClick()
        assertEquals(listOf("chat:u2"), events.filter { it.startsWith("chat:") })
    }

    @Test fun afterARequestWentOutTheCardSaysSoAndOffersNothingMore() {
        showAdd(lookupState = found(FriendRelation.None).copy(outcome = FriendOutcome.RequestSent("Ann")))
        rule.onNodeWithText(text(R.string.friends_request_sent_to_fmt, "Ann")).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).assertDoesNotExist()
    }

    @Test fun aNewFriendshipClearsTheCardAndOpensTheChat() {
        showAdd(lookupState = found(FriendRelation.None))
        update { lookup = lookup.copy(outcome = FriendOutcome.NowFriends("u2", "Ann")) }
        assertTrue("the card is dropped: $events", "clear" in events)
        assertTrue("the chat opens: $events", "chat:u2" in events)
    }

    @Test fun whileConfirmingTheFieldsAndTheActionAreLocked() {
        showAdd(lookupState = found(FriendRelation.None).copy(confirming = true))
        rule.onNodeWithTag(FriendsTags.RESULT_ACTION).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.RESULT_NOTE).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.SEARCH_INPUT).assertIsNotEnabled()
    }

    @Test fun aFailedLookupShowsItsErrorUnderTheFieldAndAFailedConfirmationInsideTheCard() {
        showAdd(lookupState = LookupState(proof = FriendProof.Handle("nobody"), error = FriendsError.NotFound))
        rule.onNodeWithTag(FriendsTags.SEARCH_ERROR).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_error_not_found)).assertIsDisplayed()

        update { lookup = found(FriendRelation.None).copy(error = FriendsError.FriendLimit) }
        rule.onNodeWithTag(FriendsTags.SEARCH_ERROR).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.RESULT).assert(hasAnyDescendant(hasText(text(R.string.friends_error_friend_limit))))
    }

    // --- Opening a friend link (D8) --------------------------------------------------------------------------------

    @Test fun aFriendLinkIsLookedUpBehindASpinnerThatCanBeCancelled() {
        showDialog(LookupState(proof = FriendProof.Code(code), looking = true))
        rule.onNodeWithTag(FriendsTags.LINK_DIALOG).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.common_cancel))).performClick()
        assertEquals(listOf("dismiss"), events)
    }

    @Test fun theLinkDialogNamesThePersonAndOnlyAddingRedeemsIt() {
        showDialog(found(FriendRelation.None, proof = FriendProof.Code(code)))
        rule.onNodeWithText(text(R.string.friends_confirm_title_fmt, "Ann")).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_confirm_link_body)).assertIsDisplayed()
        assertTrue("nothing is confirmed by opening the link: $events", events.isEmpty())
        rule.onNode(inDialog(text(R.string.friends_add))).performClick()
        assertEquals(listOf("confirm"), events)
        rule.onNode(inDialog(text(R.string.common_cancel))).performClick()
        assertEquals(listOf("confirm", "dismiss"), events)
    }

    @Test fun aLinkOfSomeoneAlreadyAFriendOpensTheirChat() {
        showDialog(found(FriendRelation.Friends, proof = FriendProof.Code(code)))
        rule.onNodeWithText(text(R.string.friends_relation_friends)).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.friends_open_chat))).performClick()
        assertEquals(listOf("dismiss", "chat:u2"), events)
    }

    @Test fun aLinkThatFindsNobodyIsNoLongerValid() {
        showDialog(LookupState(proof = FriendProof.Code(code), error = FriendsError.NotFound))
        rule.onNodeWithText(text(R.string.friends_link_invalid)).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.common_close))).performClick()
        assertEquals(listOf("dismiss"), events)
    }

    @Test fun aLinkThatCouldNotBeReachedOffersRetryWithTheSameLink() {
        showDialog(LookupState(proof = FriendProof.Code(code), error = FriendsError.Network))
        rule.onNodeWithText(text(R.string.friends_error_network)).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.common_retry))).performClick()
        rule.onNode(inDialog(text(R.string.common_cancel))).performClick()
        assertEquals(listOf("retry", "dismiss"), events)
    }

    @Test fun whileTheLinkIsBeingRedeemedAddIsLockedAndAFailureShowsInsideTheDialog() {
        showDialog(found(FriendRelation.None, proof = FriendProof.Code(code)).copy(confirming = true))
        rule.onNode(inDialog(text(R.string.common_cancel))).assertIsNotEnabled()

        update { lookup = found(FriendRelation.None, proof = FriendProof.Code(code)).copy(error = FriendsError.Network) }
        rule.onNodeWithText(text(R.string.friends_error_network)).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.friends_add))).assertIsEnabled()
    }

    // --- Profile settings (D11) ------------------------------------------------------------------------------------

    @Test fun theProfileIsAskedForOnOpenAndShowsAProgressUntilItArrives() {
        showProfile(FriendsState(uid = uid))
        assertTrue("the profile is asked for on every open: $events", "load" in events)
        rule.onNodeWithTag(FriendsTags.LOADING).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).assertDoesNotExist()

        update { state = loaded(profile = profile(name = "Mia", handle = "mia_9")) }
        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).assert(hasText("Mia"))
        rule.onNodeWithTag(FriendsTags.PROFILE_HANDLE).assert(hasText("mia_9"))
    }

    @Test fun aProfileThatCannotBeLoadedOffersRetry() {
        showProfile(FriendsState(uid = uid, profileOp = FriendsOp(error = FriendsError.Network)))
        rule.onNodeWithTag(FriendsTags.PROFILE_ERROR).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEquals(2, events.count { it == "load" })
    }

    @Test fun saveStaysDisabledUntilSomethingChangesAndThenSendsOnlyTheForm() {
        val current = profile()
        showProfile(loaded(profile = current))
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsNotEnabled()

        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).performTextReplacement("Mia")
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsEnabled().performClick()
        val form = forms.single()
        assertEquals(ProfileForm("Mia", "me_1", true, true, editedFields = setOf("displayName")), form)
        assertEquals(mapOf<String, Any>("displayName" to "Mia"), form.changes(current))
    }

    @Test fun anEmptyNameOrAMalformedUsernameDisablesSaveButAnEmptyUsernameDoesNot() {
        showProfile(loaded(profile = profile(handle = null)))
        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).performTextReplacement("")
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsNotEnabled()

        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).performTextReplacement("Mia")
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsEnabled()

        rule.onNodeWithTag(FriendsTags.PROFILE_HANDLE).performTextReplacement("ab")
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsNotEnabled()

        rule.onNodeWithTag(FriendsTags.PROFILE_HANDLE).performTextReplacement("mia_9")
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsEnabled()

        rule.onNodeWithTag(FriendsTags.PROFILE_HANDLE).performTextReplacement("")
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsEnabled()

        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).performTextReplacement("n".repeat(FriendsLogic.DISPLAY_NAME_MAX + 1))
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsNotEnabled()
    }

    @Test fun disablingHandleLookupAlsoDisablesPartialMatching() {
        val current = profile().copy(findByHandlePart = true)
        showProfile(loaded(profile = current))
        rule.onAllNodes(isToggleable()).assertCountEquals(3)
        rule.onAllNodes(isToggleable())[0].performClick()
        rule.onAllNodes(isToggleable())[1].assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsEnabled().performClick()
        assertEquals(mapOf<String, Any>("findByHandle" to false, "findByHandlePart" to false), forms.single().changes(current))
    }

    @Test fun aTakenUsernameIsShownUnderTheFieldInsteadOfTheHint() {
        showProfile(loaded().copy(saveOp = FriendsOp(error = FriendsError.HandleTaken)))
        rule.onNodeWithText(text(R.string.friends_error_handle_taken)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_profile_handle_hint)).assertDoesNotExist()
    }

    @Test fun anotherSaveErrorShowsBelowTheSwitchesAndKeepsTheHint() {
        showProfile(loaded().copy(saveOp = FriendsOp(error = FriendsError.Network)))
        rule.onNodeWithText(text(R.string.friends_error_network)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_profile_handle_hint)).assertIsDisplayed()
    }

    @Test fun whileSavingTheFormIsLocked() {
        showProfile(loaded().copy(saveOp = FriendsOp(busy = true)))
        rule.onNodeWithTag(FriendsTags.PROFILE_NAME).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.PROFILE_HANDLE).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.PROFILE_SAVE).assertIsNotEnabled()
    }

    // --- Blocked people (D12) --------------------------------------------------------------------------------------

    @Test fun blockedPeopleAreListedNewestFirstAndUnblockNeedsNoConfirmation() {
        showBlocked(
            FriendsState(
                uid = uid, blocksLoaded = true,
                blocks = listOf(
                    BlockEntry("b1", base - 2_000, "Old", "old_h"), BlockEntry("b2", base, "New", null), BlockEntry("b3", base - 1_000, "", null),
                ),
            ),
        )
        val order = listOf(FriendsTags.unblock("b2"), FriendsTags.unblock("b3"), FriendsTags.unblock("b1"))
        order.forEach { rule.onNodeWithTag(it).assertIsDisplayed() }
        val tops = order.map(::top)
        assertEquals("rows are not newest first: $tops", tops.sorted(), tops)
        rule.onNodeWithText("@old_h").assertIsDisplayed()
        rule.onNodeWithText(text(R.string.teams_member)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_unblock_footer)).assertIsDisplayed()

        rule.onNodeWithTag(FriendsTags.unblock("b3")).performClick()
        assertEquals(listOf("unblock:b3"), events)
    }

    @Test fun anUnblockInFlightIsDisabledAndAFailedOneShowsItsError() {
        showBlocked(
            FriendsState(
                uid = uid, blocksLoaded = true, blocks = listOf(BlockEntry("b1", base, "Old", null), BlockEntry("b2", base - 1, "Other", null)),
                rowOps = mapOf("b1" to FriendsOp(busy = true), "b2" to FriendsOp(error = FriendsError.Network)),
            ),
        )
        rule.onNodeWithTag(FriendsTags.unblock("b1")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.unblock("b2")).assertIsEnabled()
        rule.onNodeWithText(text(R.string.friends_error_network)).assertIsDisplayed()
    }

    @Test fun blockedPeopleLoadingEmptyAndFailedAreThreeDifferentStates() {
        showBlocked(FriendsState(uid = uid))
        rule.onNodeWithTag(FriendsTags.LOADING).assertIsDisplayed()

        update { state = FriendsState(uid = uid, blocksFailed = true) }
        rule.onNodeWithTag(FriendsTags.LOAD_FAILED).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.common_retry)).performClick()
        assertEquals(listOf("retry"), events)

        update { state = FriendsState(uid = uid, blocksLoaded = true) }
        rule.onNodeWithTag(FriendsTags.BLOCKED_EMPTY).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_blocked_empty_title)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_blocked_empty_body)).assertIsDisplayed()
    }

    @Test fun theBlockedPageHasItsTitleAndLeavesThroughBack() {
        showBlocked(FriendsState(uid = uid, blocksLoaded = true))
        rule.onNodeWithText(text(R.string.friends_blocked_title)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.BACK).performClick()
        assertEquals(listOf("close"), events)
    }

    // --- The notice line (D4, D7, D16) -----------------------------------------------------------------------------

    /** The notice as the tab roots show it (U12): one Snackbar with a Dismiss button, at the bottom of a Box that fills the tab. */
    private fun showNotice(notice: FriendsNotice) = show {
        Box(Modifier.fillMaxSize()) { NoticeSnackbar(notice, friendsNoticeText(notice)) { events += "dismiss" } }
    }

    private fun dismissButton() = rule.onNode(hasClickAction() and hasAnyAncestor(hasTestTag(FriendsTags.NOTICE)))

    @Test fun aNewFriendNoticeNamesThemAndItsDismissButtonClosesIt() {
        showNotice(FriendsNotice.NowFriends("Ann"))
        rule.onNodeWithTag(FriendsTags.NOTICE).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_now_friends_fmt, "Ann")).assertIsDisplayed()
        dismissButton().performClick()
        rule.waitUntil(timeoutMillis = 5_000) { "dismiss" in events }
    }

    @Test fun anUnavailableChatNoticeSaysSoAndDismissesItselfAfterAFewSeconds() {
        showNotice(FriendsNotice.ChatUnavailable)
        rule.onNodeWithText(text(R.string.friends_chat_unavailable)).assertIsDisplayed()
        assertTrue("it stays for a while: $events", events.isEmpty())
        rule.waitUntil(timeoutMillis = 20_000) { "dismiss" in events }
    }

    // --- Team invitations (D27, D28) --------------------------------------------------------------------------------

    private val clock = 1_762_000_000_000L
    private val hour = 3_600_000L
    private val day = 24 * hour
    private fun offer(teamId: String, teamName: String = "Crew $teamId", from: String = "Ann", inMs: Long) = TeamOffer(teamId, teamName, "u2", from, clock + inMs)
    private fun withOffers(vararg offers: TeamOffer, cards: List<FriendCard> = emptyList()) = loaded(*cards.toTypedArray()).copy(offers = offers.toList(), nowMs = clock)
    private fun expires(unit: OfferUnit, value: Int) =
        text(R.string.friends_offer_expires_fmt, offerExpiryText(OfferExpiry.Live(unit, value), rule.activity.resources.configuration.locales[0]))

    @Test fun teamInvitationsComeAboveTheRequestsNewestFirstAndSayWhoInvitedAndWhenItExpires() {
        showList(
            withOffers(
                offer("t2", "Chess", "Bo", inMs = 5 * hour), offer("old", "Old club", "Cy", inMs = -hour), offer("t1", "Book club", "Ann", inMs = 3 * day - hour),
                cards = listOf(request("i1", FriendState.Incoming, "Ivy"), friend("f_cy", "Cy")),
            ),
        )
        val order = listOf(
            FriendsTags.OFFERS, FriendsTags.offer("t1"), FriendsTags.offer("t2"), FriendsTags.offer("old"), FriendsTags.REQUESTS, FriendsTags.row("i1"), FriendsTags.row("f_cy"),
        )
        order.forEach { rule.onNodeWithTag(it).assertIsDisplayed() }
        val tops = order.map(::top)
        assertEquals("sections are not in the expected order: $tops", tops.sorted(), tops)
        rule.onNodeWithText(text(R.string.friends_section_offers)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.offer("t1")).assert(
            hasAnyDescendant(hasText("Book club")) and hasAnyDescendant(hasText(text(R.string.friends_offer_invited_by_fmt, "Ann"))),
        )
        rule.onNodeWithTag(FriendsTags.offerExpiry("t1")).assert(hasText(expires(OfferUnit.Day, 3)))
        rule.onNodeWithTag(FriendsTags.offerExpiry("t2")).assert(hasText(expires(OfferUnit.Hour, 5)))
        rule.onNodeWithTag(FriendsTags.offerExpiry("old")).assert(hasText(text(R.string.friends_offer_expired)))
    }

    @Test fun joinAndDeclineAnswerALiveInvitationAndItNeverOffersDismiss() {
        showList(withOffers(offer("t1", inMs = day)))
        rule.onNodeWithTag(FriendsTags.offerDismiss("t1")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.offerJoin("t1")).assert(hasText(text(R.string.friends_offer_join))).performClick()
        rule.onNodeWithTag(FriendsTags.offerDecline("t1")).assert(hasText(text(R.string.friends_request_decline))).performClick()
        assertEquals(listOf("join:t1", "declineOffer:t1"), events)
    }

    @Test fun anExpiredInvitationOffersOnlyDismiss() {
        showList(withOffers(offer("old", inMs = -1), offer("edge", inMs = 0)))
        for (id in listOf("old", "edge")) {
            rule.onNodeWithTag(FriendsTags.offerJoin(id)).assertDoesNotExist()
            rule.onNodeWithTag(FriendsTags.offerDecline(id)).assertDoesNotExist()
            rule.onNodeWithTag(FriendsTags.offerExpiry(id)).assert(hasText(text(R.string.friends_offer_expired)))
            rule.onNodeWithTag(FriendsTags.offerDismiss(id)).assert(hasText(text(R.string.friends_offer_dismiss))).performClick()
        }
        assertEquals(listOf("declineOffer:old", "declineOffer:edge"), events)
    }

    @Test fun anInvitationTurnsExpiredWhenTheClockPassesItAndJoinGoesAway() {
        showList(withOffers(offer("t1", inMs = hour)))
        rule.onNodeWithTag(FriendsTags.offerJoin("t1")).assertIsDisplayed()
        update { state = state.copy(nowMs = clock + hour) }
        rule.onNodeWithTag(FriendsTags.offerJoin("t1")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.offerDismiss("t1")).assertIsDisplayed()
    }

    @Test fun anInvitationWithACallInFlightIsDisabledAndAFailedOneShowsItsOfferText() {
        showList(
            withOffers(offer("t1", inMs = day), offer("t2", inMs = 2 * day), offer("old", inMs = -hour))
                .copy(offerOps = mapOf("t1" to FriendsOp(busy = true), "t2" to FriendsOp(error = FriendsError.TeamLimit), "old" to FriendsOp(busy = true))),
        )
        rule.onNodeWithTag(FriendsTags.offerJoin("t1")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.offerDecline("t1")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.offerDismiss("old")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.offerJoin("t2")).assertIsEnabled()
        rule.onNodeWithText(text(R.string.friends_error_team_limit)).assertIsDisplayed()
    }

    @Test fun onlyInvitationsIsNotTheEmptyStateAndNoInvitationsShowNoSection() {
        showList(withOffers(offer("t1", inMs = day)))
        rule.onNodeWithTag(FriendsTags.EMPTY).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.OFFERS).assertIsDisplayed()
        update { state = loaded(friend("a", "Ann")) }
        rule.onNodeWithTag(FriendsTags.OFFERS).assertDoesNotExist()
        update { state = loaded() }
        rule.onNodeWithTag(FriendsTags.EMPTY).assertIsDisplayed()
    }

    @Test fun moreThanTwentyInvitationsEndWithShowAllWhichExpandsThem() {
        val many = (1..23).map { offer("t%02d".format(it), inMs = day - it * hour) }
        showList(withOffers(*many.toTypedArray()), height = 8000.dp)
        val showAll = text(R.string.friends_show_all_fmt, 23)
        (1..20).forEach { rule.onNodeWithTag(FriendsTags.offer("t%02d".format(it))).assertExists() }
        rule.onNodeWithTag(FriendsTags.offer("t21")).assertDoesNotExist()
        rule.onNodeWithText(showAll).performClick()
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.offer("t23")).assertExists()
        rule.onNodeWithText(showAll).assertDoesNotExist()
    }

    @Test fun aJoinedInvitationIsAnnouncedByTeamName() {
        showNotice(FriendsNotice.OfferJoined("Book club"))
        rule.onNodeWithText(text(R.string.friends_offer_joined_fmt, "Book club")).assertIsDisplayed()
        dismissButton().performClick()
        rule.waitUntil(timeoutMillis = 5_000) { "dismiss" in events }
    }

    @Test fun theInvitedFriendsAreAnnouncedAsAListInThePersonsLanguage() {
        val locale = rule.activity.resources.configuration.locales[0]
        val sent = text(R.string.friends_invite_sent_to_fmt, friendNamesText(listOf("Ann", "Bo"), locale))
        show { Box(Modifier.fillMaxSize()) { NoticeSnackbar("key", sent) { events += "dismiss" } } }
        rule.onNodeWithTag(FriendsTags.NOTICE).assert(hasAnyDescendant(hasText(sent)))
        assertTrue(friendNamesText(listOf("Ann", "Bo"), locale).let { "Ann" in it && "Bo" in it })
    }

    // --- Invite friends (D26) -----------------------------------------------------------------------------------------

    private fun showInvite(initial: FriendsState, members: Set<String> = setOf(uid)) {
        state = initial
        show {
            InviteFriendsSheet(
                teamName = "Crew", state = state, memberUids = members, onInvite = { events += "invite:$it" }, onDismiss = { events += "dismiss" },
            )
        }
    }

    private fun friendsForInvite() = loaded(
        friend("f_bob", "Bob", at = base, lastSeq = 1), friend("f_ann", "Ann", handle = "ann_w", at = base + hour, lastSeq = 1), friend("f_dee", "dee"), friend("f_cy", "Cy"),
        request("i1", FriendState.Incoming, "Ivy"), request("o1", FriendState.Outgoing, "Oz"),
    )

    @Test fun theInvitePickerListsTheFriendsWhoAreNotMembersInTheFriendsOrderUnderTheTeamTitle() {
        showInvite(friendsForInvite(), members = setOf(uid, "f_bob"))
        rule.onNodeWithTag(FriendsTags.INVITE_SHEET).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_invite_title_fmt, "Crew")).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.INVITE_FILTER).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.INVITE_DISCLOSURE).assert(hasText(text(R.string.friends_invite_disclosure)))
        val order = listOf(FriendsTags.invite("f_ann"), FriendsTags.invite("f_cy"), FriendsTags.invite("f_dee"))
        order.forEach { rule.onNodeWithTag(it).assertIsDisplayed() }
        val tops = order.map(::top)
        assertEquals("rows are not in the expected order: $tops", tops.sorted(), tops)
        for (excluded in listOf("f_bob", "i1", "o1")) rule.onNodeWithTag(FriendsTags.invite(excluded)).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.invite("f_ann")).assert(hasAnyDescendant(hasText("Ann")) and hasAnyDescendant(hasText("@ann_w")))
        rule.onNodeWithTag(FriendsTags.inviteSend("f_ann")).assert(hasText(text(R.string.friends_invite_send))).assertIsEnabled().performClick()
        assertEquals(listOf("invite:f_ann"), events)
    }

    @Test fun anInviteInFlightOrDoneDisablesItsRowAndAFailureShowsUnderIt() {
        showInvite(
            friendsForInvite().copy(
                invites = mapOf(
                    "f_ann" to InviteRow(busy = true), "f_cy" to InviteRow(sentTo = "Cy"), "f_dee" to InviteRow(error = FriendsError.OfferLimit),
                ),
            ),
        )
        rule.onNodeWithTag(FriendsTags.inviteSend("f_ann")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.inviteSend("f_cy")).assert(hasText(text(R.string.friends_invite_sent))).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.inviteSend("f_dee")).assert(hasText(text(R.string.friends_invite_send))).assertIsEnabled()
        rule.onNodeWithText(text(R.string.friends_error_offer_limit)).assertIsDisplayed()
    }

    @Test fun aFriendWhoIsAlreadyInTheTeamLeavesTheListAtOnce() {
        showInvite(friendsForInvite().copy(invites = mapOf("f_ann" to InviteRow(error = FriendsError.AlreadyMember))))
        rule.onNodeWithTag(FriendsTags.invite("f_ann")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.invite("f_cy")).assertIsDisplayed()
    }

    @Test fun theFilterNarrowsThePickerAndTheTwoEmptyStatesDiffer() {
        showInvite(friendsForInvite())
        rule.onNodeWithTag(FriendsTags.INVITE_FILTER).performTextInput("an")
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.invite("f_ann")).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.invite("f_cy")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.INVITE_FILTER).performTextReplacement("zzz")
        rule.waitForIdle()
        rule.onNodeWithTag(FriendsTags.INVITE_FILTER_EMPTY).assert(hasText(text(R.string.friends_filter_empty)))
        rule.onNodeWithTag(FriendsTags.INVITE_EMPTY).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.INVITE_DISCLOSURE).assertIsDisplayed()
    }

    @Test fun withNoFriendToInviteThePickerSaysSoAndCloseLeavesIt() {
        showInvite(loaded(request("i1", FriendState.Incoming, "Ivy")))
        rule.onNodeWithTag(FriendsTags.INVITE_EMPTY).assert(hasText(text(R.string.friends_invite_empty)))
        rule.onNodeWithTag(FriendsTags.INVITE_DISCLOSURE).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.common_close)).performClick()
        assertEquals(listOf("dismiss"), events)
    }

    // --- The friendship's Bots (D21, D23) ---------------------------------------------------------------------------

    private val ann = TeamMember("u9", "Ann", "member", 1)
    private val friendBot = TeamBotCard("sharedbot_helper", "Helper", "Answers questions", TeamMemberRef("u9", 1), 3, "published", true, true, 0, JSONObject().put("mode", "all"), JSONObject(), null)
    private val ownBot = TeamBotCard("sharedbot_mine", "Mine", "", TeamMemberRef(uid, 1), 2, "published", true, false, 0, JSONObject().put("mode", "all"), JSONObject(), null)

    private fun showBots(
        bots: List<TeamBotCard>, loaded: Boolean = true, failed: Boolean = false, offline: Boolean = false, members: List<TeamMember> = listOf(ann, TeamMember(uid, "Me", "member", 1)),
    ) {
        show {
            FriendBotsScreen(
                messaging = TeamMessagingState(bots = bots, botsLoaded = loaded, botsFailed = failed, offline = offline, directoryReady = true), members = members, uid = uid, generation = 1,
                showBack = true, onBack = { events += "back" }, onMessage = { events += "message:$it" }, onStop = { events += "stop:${it.sharedBotId}" }, onReconnect = { events += "reconnect" },
            )
        }
    }

    @Test fun theBotsPageListsEachBotWithItsMaintainerAndNoAudienceThenTheNoteAndTheShareHint() {
        showBots(listOf(friendBot, ownBot))
        rule.onNodeWithText(text(R.string.friends_bots_title)).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.bot(friendBot.sharedBotId)).assert(
            hasAnyDescendant(hasText("Helper")) and hasAnyDescendant(hasText("Answers questions")) and hasAnyDescendant(hasText(text(R.string.teams_bot_owner_fmt, "Ann"), substring = true)),
        )
        rule.onNodeWithTag(FriendsTags.bot(ownBot.sharedBotId)).assert(hasAnyDescendant(hasText(text(R.string.teams_bot_owner_fmt, "Me"), substring = true)))
        rule.onNodeWithText(text(R.string.teams_bot_use_all)).assertDoesNotExist()
        rule.onNodeWithText(text(R.string.teams_bot_use_listed)).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.BOTS_NOTE).assert(hasText(text(R.string.friends_bots_note)))
        rule.onNodeWithTag(FriendsTags.BOTS_SHARE_HINT).assert(hasText(text(R.string.friends_bots_share_hint)))
        rule.onNodeWithTag(FriendsTags.BACK).performClick()
        assertEquals(listOf("back"), events)
    }

    @Test fun messageOpensABotDmOnlyForAUsableBotAndAnUnpermittedOneCannotBeMessaged() {
        showBots(listOf(friendBot, friendBot.copy(sharedBotId = "sharedbot_nope", name = "Nope", permitted = false)))
        rule.onNodeWithTag(FriendsTags.botMessage(friendBot.sharedBotId)).assert(hasText(text(R.string.teams_bot_message))).assertIsEnabled().performClick()
        assertEquals(listOf("message:sharedbot_helper"), events)
        rule.onNodeWithTag(FriendsTags.botMessage("sharedbot_nope")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.bot("sharedbot_nope")).assert(hasAnyDescendant(hasText(text(R.string.teams_bot_not_permitted))))
    }

    @Test fun withoutAConnectionBotsCannotBeMessagedOrStoppedAndReconnectIsOffered() {
        showBots(listOf(friendBot, ownBot), offline = true)
        rule.onNodeWithTag(TeamsTags.OFFLINE).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.botMessage(friendBot.sharedBotId)).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.botStop(ownBot.sharedBotId)).assertIsNotEnabled()
        rule.onNodeWithTag(TeamsTags.OFFLINE).performClick()
        rule.onNodeWithText(text(R.string.teams_reconnect)).performClick()
        assertEquals(listOf("reconnect"), events)
    }

    @Test fun stopSharingIsOnTheOwnPublishedBotOnlyAndAsksBeforeItPauses() {
        showBots(listOf(friendBot, ownBot, ownBot.copy(sharedBotId = "sharedbot_old", name = "Old", state = "paused")))
        rule.onNodeWithTag(FriendsTags.botStop(friendBot.sharedBotId)).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.botStop("sharedbot_old")).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.botMessage("sharedbot_old")).assertIsNotEnabled()
        rule.onNodeWithTag(FriendsTags.botStop(ownBot.sharedBotId)).assert(hasText(text(R.string.friends_share_bot_stop))).performClick()
        // The one Stop sharing dialog of Teams and Friends: the Bot's name in the title, then what stops and what stays.
        rule.onNode(inDialog(text(R.string.teams_bot_stop_title_fmt, ownBot.name))).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.teams_bot_stop_detail))).assertIsDisplayed()
        rule.onNode(inDialog(text(R.string.common_cancel))).performClick()
        rule.waitForIdle()
        assertTrue("a cancel stops nothing: $events", events.isEmpty())
        rule.onNodeWithTag(FriendsTags.botStop(ownBot.sharedBotId)).performClick()
        rule.onNode(inDialog(text(R.string.friends_share_bot_stop)) and hasClickAction()).performClick()
        rule.waitForIdle()
        assertEquals(listOf("stop:sharedbot_mine"), events)
    }

    @Test fun theBotsPageSaysLoadingWhileTheReadIsOutAndAlwaysKeepsTheNoteAndTheHintUnderIt() {
        showBots(emptyList(), loaded = false)
        rule.onNodeWithTag(FriendsTags.BOTS_STATUS).assert(hasText(text(R.string.teams_bots_loading)))
        rule.onNodeWithTag(FriendsTags.BOTS_NOTE).assertIsDisplayed()
        rule.onNodeWithTag(FriendsTags.BOTS_SHARE_HINT).assertIsDisplayed()
    }

    @Test fun aFailedBotsReadSaysItCouldNotBeVerified() {
        showBots(emptyList(), failed = true)
        rule.onNodeWithTag(FriendsTags.BOTS_STATUS).assert(hasText(text(R.string.teams_bots_unverified)))
    }

    @Test fun anEmptyBotsReadSaysWhatIsEmptyAndHowABotGetsThereOnceAndKeepsTheNote() {
        showBots(emptyList())
        // U9: one empty state, title then body; the hint is its body, not a second copy under the note.
        rule.onNodeWithTag(FriendsTags.BOTS_STATUS).assert(
            hasAnyDescendant(hasText(text(R.string.friends_bots_none))) and hasAnyDescendant(hasText(text(R.string.friends_bots_share_hint))),
        )
        rule.onNodeWithTag(FriendsTags.BOTS_SHARE_HINT).assertDoesNotExist()
        rule.onNodeWithTag(FriendsTags.BOTS_NOTE).assertIsDisplayed()
    }

    // --- The tab against the real default app ------------------------------------------------------------------------

    private class RecordingHost : TabHost {
        val calls = mutableListOf<String>()
        override fun select(tab: AppTab) { calls += "select:${tab.key}" }
        override fun openSettings(route: String, origin: AppTab?) { calls += "settings:$route:${origin?.key}" }
        override fun reportDepth(tab: AppTab, depth: Int) { calls += "depth:${tab.key}:$depth" }
        override fun requestFriends(link: FriendLink) { calls += "friends:$link" }
    }

    private fun showTab(host: RecordingHost, request: FriendsRequest?, messages: Boolean = false) {
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                CompositionLocalProvider(LocalTabHost provides host) {
                    FriendsTab(request = request, onRequestHandled = { events += "handled:$it" },
                        conversations = if (messages) ({ _ -> }) else null)
                }
            }
        }
        rule.waitForIdle()
    }

    @Test fun signedOutTheTabShowsTheGateAndSignInJumpsToAccountSettingsFromFriends() {
        assumeTrue("A user is signed in on this device", FirebaseAuth.getInstance().currentUser == null)
        val host = RecordingHost()
        showTab(host, null)
        rule.onNodeWithTag(FriendsTags.SIGN_IN).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.friends_signin)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.remote_sign_in)).performClick()
        assertTrue(host.calls.toString(), "settings:${SettingsRoutes.ACCOUNT}:friends" in host.calls)
    }

    @Test fun signedOutMessagesReturnsFromAccountSettingsToMessages() {
        assumeTrue("A user is signed in on this device", FirebaseAuth.getInstance().currentUser == null)
        val host = RecordingHost()
        showTab(host, null, messages = true)
        rule.onNodeWithText(text(R.string.session_details_messages)).assertIsDisplayed()
        rule.onNodeWithText(text(R.string.remote_sign_in)).performClick()
        assertTrue(host.calls.toString(), "settings:${SettingsRoutes.ACCOUNT}:messages" in host.calls)
    }

    @Test fun aFriendLinkWaitsForSignInInsteadOfBeingConsumed() {
        assumeTrue("A user is signed in on this device", FirebaseAuth.getInstance().currentUser == null)
        showTab(RecordingHost(), FriendsRequest(1, FriendLink.Add(code)))
        rule.onNodeWithTag(FriendsTags.SIGN_IN).assertIsDisplayed()
        assertTrue("the link was handled while signed out: $events", events.none { it.startsWith("handled") })
        rule.onNodeWithTag(FriendsTags.LINK_DIALOG).assertDoesNotExist()
    }
}
