package com.lingxi.code.inbox

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class InboxScreenUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test fun exactNoticeDoesNotOfferAConversationWideReadAction() {
        val ref = InboxRef("team", "qa", "channel", 1)
        val target = InboxNoticeTarget(ref, "a".repeat(64), "mention", 10, Long.MAX_VALUE, messageId = "earlier")
        val newerSummary = InboxItem(ref, "team", "Channel", sourceCursor = 11, readThrough = 9, unreadCount = 2)
        val preview = InboxNoticePreview(target, newerSummary, listOf("Mentioned at ten"), 0)
        var opened: InboxNoticeTarget? = null
        compose.setContent {
            LingXiTheme(darkTheme = false) {
                InboxNoticeDialog(preview, loading = false, onDismiss = {}, onOpen = { opened = it.target })
            }
        }

        compose.onNodeWithText("Mentioned at ten").assertIsDisplayed()
        compose.onNodeWithText(compose.activity.getString(R.string.inbox_mark_read)).assertDoesNotExist()
        compose.onNodeWithText(compose.activity.getString(R.string.inbox_open_conversation)).performClick()
        compose.runOnIdle { assertEquals(target, opened) }
    }

    private var contacts = 0

    @Test fun filterSurvivesSectionChangesOnlyForTheSameSignedInAccount() {
        val owner = androidx.compose.runtime.mutableStateOf<String?>("account-a")
        val visible = androidx.compose.runtime.mutableStateOf(true)
        val controller = InboxController.get(compose.activity)
        val read = InboxItem(InboxRef("team", "alpha", "friend_chat", 1), category = "friend", title = "Alpha review")
        compose.setContent {
            LingXiTheme(darkTheme = false) {
                AccountInboxViewState(uid = owner.value, visible = visible.value) {
                    InboxScreenContent(InboxState(uid = owner.value, rows = listOf(read), online = true), controller, onOpen = {}, requests = 0, scrollTop = 0, onOpenContacts = { contacts++ }, onAddFriend = {})
                }
            }
        }
        val row = compose.onNodeWithText(read.title)
        val empty = compose.onNodeWithText(compose.activity.getString(R.string.inbox_no_matches))
        row.assertIsDisplayed()
        compose.onNodeWithContentDescription(compose.activity.getString(R.string.inbox_options)).performClick()
        compose.onNodeWithText(compose.activity.getString(R.string.inbox_unread)).performClick()
        empty.assertIsDisplayed()
        compose.runOnIdle { visible.value = false }
        empty.assertDoesNotExist()
        compose.runOnIdle { visible.value = true }
        empty.assertIsDisplayed()
        compose.runOnIdle { visible.value = false }
        compose.runOnIdle { owner.value = null }
        compose.runOnIdle { owner.value = "account-b" }
        compose.runOnIdle { visible.value = true }
        row.assertIsDisplayed()
        compose.runOnIdle { owner.value = "account-a" }
        row.assertIsDisplayed()
    }

    @Test fun messagesListsPrivateChatsAndLeadsToContacts() {
        val activity = compose.activity
        val controller = InboxController.get(activity)
        val state = InboxState(rows = listOf(
            InboxItem(InboxRef("team", "alpha", "friend_chat", 1), category = "friend", title = "Alpha review",
                pinOrder = 1, unreadCount = 3, mentionCount = 2, pendingActionCount = 1),
            InboxItem(InboxRef("team", "beta", "friend_chat", 1), category = "friend", title = "Beta planning"),
            InboxItem(InboxRef("team", "qa", "channel", 1), category = "team", title = "Alpha channel"),
        ))
        compose.setContent {
            LingXiTheme(darkTheme = false) {
                InboxScreenContent(state, controller, onOpen = {}, requests = 2, scrollTop = 0, onOpenContacts = { contacts++ }, onAddFriend = {})
            }
        }

        compose.onNode(hasText(activity.getString(R.string.inbox_title)) and
            SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)).assertIsDisplayed()
        compose.onNodeWithText(activity.getString(R.string.teams_title)).assertDoesNotExist()
        compose.onNodeWithContentDescription(activity.getString(R.string.inbox_search)).assertDoesNotExist()
        compose.onNodeWithTag(com.lingxi.code.components.UiTags.FRIENDS_CONTACTS).assertDoesNotExist()
        val pinned = compose.onNodeWithText(activity.getString(R.string.inbox_pinned))
        val recent = compose.onNodeWithText(activity.getString(R.string.inbox_recent))
        pinned.assertIsDisplayed()
        recent.assertIsDisplayed()
        compose.onNodeWithContentDescription(activity.getString(R.string.inbox_mentions_fmt, 2)).assertIsDisplayed()
        compose.onNodeWithContentDescription(activity.getString(R.string.inbox_pending_fmt, 1)).assertIsDisplayed()
        compose.onNodeWithContentDescription(activity.getString(R.string.tabs_badge_unread_fmt, 3)).assertIsDisplayed()
        compose.onNodeWithTag("inbox.search").assertDoesNotExist()
        compose.onNodeWithText("Alpha channel").assertDoesNotExist()
        val more = compose.onNodeWithContentDescription(activity.getString(R.string.inbox_options))
        val alpha = compose.onNodeWithText("Alpha review")
        val beta = compose.onNodeWithText("Beta planning")
        alpha.assertIsDisplayed()
        beta.assertIsDisplayed()

        more.performClick()
        compose.onNodeWithText(activity.getString(R.string.tabs_badge_unread_fmt, 2)).assertIsDisplayed()
        compose.onNodeWithTag(com.lingxi.code.components.UiTags.FRIENDS_CONTACTS).performClick()
        compose.runOnIdle { assertEquals(1, contacts) }

        more.assertIsDisplayed().performClick()
        compose.onNodeWithText(activity.getString(R.string.inbox_unread)).performClick()
        alpha.assertIsDisplayed()
        beta.assertDoesNotExist()
        pinned.assertIsDisplayed()
        recent.assertDoesNotExist()

        more.performClick()
        compose.onNodeWithText(activity.getString(R.string.inbox_all)).performClick()
        alpha.assertIsDisplayed()
        beta.assertIsDisplayed()

        more.performClick()
        compose.onNodeWithText(activity.getString(R.string.inbox_search)).performClick()
        compose.onNodeWithTag("inbox.search").performTextInput("ALP")
        alpha.assertIsDisplayed()
        beta.assertDoesNotExist()
        pinned.assertDoesNotExist()
        recent.assertDoesNotExist()
        compose.onNodeWithText("Alpha channel").assertDoesNotExist()
        compose.onNodeWithTag("inbox.search").performTextInput("zzz")
        compose.onNodeWithText(activity.getString(R.string.inbox_no_matches)).assertIsDisplayed()
        compose.onNodeWithContentDescription(activity.getString(R.string.inbox_close_search)).performClick()
        compose.onNodeWithTag("inbox.search").assertDoesNotExist()
        beta.assertIsDisplayed()
        pinned.assertIsDisplayed()
        recent.assertIsDisplayed()
        more.performClick()
        compose.onNodeWithText(activity.getString(R.string.inbox_archived)).performClick()
        compose.onNodeWithText(activity.getString(R.string.inbox_empty_archived)).assertIsDisplayed()
    }

    @Test fun privateChatShowsStatusAndRecalledPreviewWithTouchActions() {
        val activity = compose.activity
        val controller = InboxController.get(activity)
        val row = InboxItem(InboxRef("team", "alpha", "friend_chat", 1), "friend", "Alpha review",
            preview = "Old message", previewRecalled = true, state = "waiting_for_input",
            offline = true, context = "Chris", manualUnread = true, pinOrder = 2)
        val hidden = InboxItem(InboxRef("assistant", "local", "session", 0), "assistant", "Local", pinOrder = 1)
        compose.setContent {
            LingXiTheme(darkTheme = true) {
                InboxScreenContent(InboxState(rows = listOf(hidden, row)), controller, onOpen = {},
                    requests = 0, scrollTop = 0, onOpenContacts = {}, onAddFriend = {})
            }
        }
        compose.onNodeWithText("Old message").assertDoesNotExist()
        compose.onNodeWithText("Chris").assertIsDisplayed()
        compose.onNodeWithText(activity.getString(R.string.inbox_input) + " · " +
            activity.getString(R.string.teams_message_recalled)).assertIsDisplayed()
        compose.onNodeWithContentDescription(activity.getString(R.string.inbox_unread)).assertIsDisplayed()
        compose.onNodeWithText(row.title).performTouchInput { longClick() }
        compose.onNodeWithText(activity.getString(R.string.inbox_unpin)).assertIsDisplayed()
        compose.onNodeWithText(activity.getString(R.string.inbox_mark_read)).assertIsDisplayed()
        compose.onNodeWithText(activity.getString(R.string.inbox_pin_move_up)).assertDoesNotExist()
        compose.onNodeWithText(activity.getString(R.string.inbox_notifications_all)).assertIsDisplayed()
        compose.onNodeWithText(activity.getString(R.string.inbox_notifications_mentions)).assertIsDisplayed()
    }
}
