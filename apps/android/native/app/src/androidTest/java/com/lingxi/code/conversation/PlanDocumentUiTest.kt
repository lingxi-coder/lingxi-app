package com.lingxi.code.conversation

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.click
import androidx.compose.ui.geometry.Offset
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.theme.LingXiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PlanDocumentUiTest {
    @get:Rule val rule = createComposeRule()

    @Test fun previewOpensCompleteNativeDocument() {
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                PlanDocumentCard("# Plan title\n\n## Approach\n\n" + "- Preserve sessions\n".repeat(40), false)
            }
        }
        // Tap the card header, outside the selectable Markdown region.
        rule.onNodeWithTag("conversation.plan.preview").assertIsDisplayed().performTouchInput {
            click(Offset(center.x, height * 0.1f))
        }
        rule.waitUntil(5_000) {
            rule.onAllNodesWithTag("conversation.plan.detail").fetchSemanticsNodes().isNotEmpty()
        }
        rule.onNodeWithTag("conversation.plan.detail").assertIsDisplayed()
    }
}
