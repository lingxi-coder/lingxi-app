package com.lingxi.code.conversation

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.components.UiTags
import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.model.SessionRef
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class ComputerUseSetupUiTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun activeSessionRetainsSettingsAndStopActions() {
        var opened = false
        var stopped = false
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                ChatScreen(
                    state = ChatState(SessionRef("new", "New"), emptyList(), isNew = true, model = EngineModelCatalog.pending),
                    onSend = {}, onNewChat = {}, onSelectModel = {}, isDark = false,
                    computerUseSetup = ComputerUseSetupStatus(true, true, true),
                    onOpenComputerUseSettings = { opened = true },
                    onStopComputerUse = { stopped = true },
                )
            }
        }

        rule.onNodeWithTag(UiTags.COMPUTER_USE_SETUP_BANNER).assertDoesNotExist()
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.computer-use").assertIsDisplayed().performClick()
        rule.runOnIdle { assertTrue(opened); opened = false }
        rule.onNodeWithTag("conversation.computer-use.status").assertIsDisplayed().performClick()
        rule.onNodeWithTag("conversation.computer-use.stop").assertIsDisplayed().performClick()
        rule.runOnIdle { assertTrue(opened && stopped) }
    }

    @Test
    fun unavailableComputerUseShowsMissingStepsAndOpensSettings() {
        var opened = false
        var dismissed = false
        rule.setContent {
            LingXiTheme(darkTheme = true) {
                ComputerUseSetupBanner(
                    status = ComputerUseSetupStatus(
                        accessibilityEnabled = false,
                        appAuthorized = false,
                        sessionActive = false,
                    ),
                    onOpenComputerUseSettings = { opened = true },
                    onDismiss = { dismissed = true },
                )
            }
        }

        rule.onNodeWithTag(UiTags.COMPUTER_USE_SETUP_BANNER).assertIsDisplayed()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val steps = listOf(R.string.chat_computer_use_missing_accessibility,
            R.string.chat_computer_use_missing_app, R.string.settings_cu_start_session)
            .joinToString("、") { context.getString(it) }
        rule.onNodeWithText(context.getString(R.string.chat_computer_use_unavailable_detail, steps))
            .assertIsDisplayed()
        rule.onNodeWithTag(UiTags.COMPUTER_USE_SETUP_ACTION).performClick()
        rule.runOnIdle { assertTrue(opened) }
        rule.onNodeWithTag(UiTags.COMPUTER_USE_SETUP_DISMISS).performClick()
        rule.runOnIdle { assertTrue(dismissed) }
    }
}
