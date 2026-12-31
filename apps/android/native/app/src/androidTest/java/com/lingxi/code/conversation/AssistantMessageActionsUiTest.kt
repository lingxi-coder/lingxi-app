package com.lingxi.code.conversation

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import com.lingxi.code.testing.createComponentComposeRule
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.Job
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AssistantMessageActionsUiTest {
    @get:Rule val rule = createComponentComposeRule()

    @Test fun settledAssistantReplyShowsOneRatingMenuAndKeepsShareAndReport() {
        val message = Message(role = Role.Ai, text = "Example", sentAtMs = 123456L, transcriptUuid = java.util.UUID.randomUUID().toString())
        var branch: String? = null
        val streaming = mutableStateOf(true)
        val reactions = mutableListOf<ResponseReaction>()
        val speech = Job()
        var shared: String? = null
        val actions = ResponseActions({ speech }, reactions::add)
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                CompositionLocalProvider(LocalResponseActions provides actions) {
                    MessageBubble(message, streaming = streaming.value, onShare = { shared = it }, onBranch = { branch = it })
                }
            }
        }
        fun button(tag: String) = rule.onNodeWithTag("conversation.message.assistant.$tag")
        button("feedback").assertDoesNotExist()
        rule.runOnIdle { streaming.value = false }
        button("copy").assertIsDisplayed()
        button("time").assertIsDisplayed()
        button("feedback").performClick()
        button("feedback.good").assertIsNotSelected()
        button("feedback.bad").assertIsNotSelected()
        rule.runOnIdle { assertTrue(reactions.isEmpty()) }
        button("feedback.good").performClick()
        button("feedback").performClick()
        button("feedback.good").assertIsSelected()
        button("feedback.bad").performClick()
        button("feedback").performClick()
        button("feedback.bad").assertIsSelected().performClick()
        rule.runOnIdle { assertEquals(listOf(ResponseRating.Good, ResponseRating.Bad, null), reactions.map { it.rating }) }
        button("read").performClick()
        button("read").performClick()
        rule.runOnIdle { assertTrue(speech.isCancelled) }
        button("more").performClick()
        button("branch").performClick()
        rule.runOnIdle { assertEquals(message.transcriptUuid, branch) }
        button("more").performClick()
        rule.onNodeWithText(rule.activity.getString(R.string.safety_report_ai)).assertIsDisplayed()
        rule.onNodeWithText(rule.activity.getString(R.string.chat_share_reply)).performClick()
        rule.runOnIdle { assertEquals(message.text, shared) }
    }
}
