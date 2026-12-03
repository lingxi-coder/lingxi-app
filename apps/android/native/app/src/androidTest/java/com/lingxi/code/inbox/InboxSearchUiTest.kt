package com.lingxi.code.inbox

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class InboxSearchUiTest {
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

    @Test fun searchSurvivesSectionChangesOnlyForTheSameSignedInAccount() {
        val owner = androidx.compose.runtime.mutableStateOf<String?>("account-a")
        val visible = androidx.compose.runtime.mutableStateOf(true)
        val controller = InboxController.get(compose.activity)
        compose.setContent {
            LingXiTheme(darkTheme = false) {
                AccountInboxViewState(uid = owner.value, visible = visible.value) {
                    InboxScreenContent(InboxState(uid = owner.value), controller, onOpen = {}, onOpenWorkspace = {})
                }
            }
        }
        compose.onNodeWithContentDescription(compose.activity.getString(R.string.inbox_search)).performClick()
        compose.onNodeWithTag("inbox.search").performTextInput("private search")
        compose.runOnIdle { visible.value = false }
        compose.onNodeWithTag("inbox.search").assertDoesNotExist()
        compose.runOnIdle { visible.value = true }
        compose.onNodeWithText("private search").assertIsDisplayed()
        compose.runOnIdle { visible.value = false }
        compose.runOnIdle { owner.value = null }
        compose.runOnIdle { owner.value = "account-b" }
        compose.runOnIdle { visible.value = true }
        compose.onNodeWithTag("inbox.search").assertDoesNotExist()
        compose.runOnIdle { owner.value = "account-a" }
        compose.onNodeWithTag("inbox.search").assertDoesNotExist()
    }

    @Test fun searchOpensOnTapAndClosingRestoresAllMessages() {
        val activity = compose.activity
        val controller = InboxController.get(activity)
        val state = InboxState(rows = listOf(
            InboxItem(InboxRef("team", "alpha", "friend_chat", 1), category = "friend", title = "Alpha review"),
            InboxItem(InboxRef("team", "beta", "friend_chat", 1), category = "friend", title = "Beta planning"),
        ))
        compose.setContent {
            LingXiTheme(darkTheme = false) {
                InboxScreenContent(state, controller, onOpen = {}, onOpenWorkspace = {})
            }
        }

        val search = compose.onNodeWithTag("inbox.search")
        val alpha = compose.onNodeWithText("Alpha review")
        val beta = compose.onNodeWithText("Beta planning")
        search.assertDoesNotExist()
        alpha.assertIsDisplayed()
        beta.assertIsDisplayed()

        compose.onNodeWithContentDescription(activity.getString(R.string.inbox_search)).performClick()
        search.assertIsFocused().performTextInput("Alpha")
        alpha.assertIsDisplayed()
        beta.assertDoesNotExist()

        compose.onNodeWithContentDescription(activity.getString(R.string.common_close)).performClick()
        search.assertDoesNotExist()
        alpha.assertIsDisplayed()
        beta.assertIsDisplayed()
    }
}
