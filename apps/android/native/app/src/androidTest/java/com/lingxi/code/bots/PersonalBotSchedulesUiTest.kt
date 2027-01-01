package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.bindings.runtime.CronTaskDto
import com.lingxi.code.cron.AndroidCronRepositoryState
import com.lingxi.code.cron.AndroidCronTask
import com.lingxi.code.cron.CronAutomation
import com.lingxi.code.cron.CronSchedulingMode
import com.lingxi.code.cron.CronScope
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PersonalBotSchedulesUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    @After fun closeFixture() = finishComposeFixture(compose.activity)

    @Test fun onlyOpenThisBotsTaskAndOfferRetryForAnIncompleteScope() {
        fun scope(id: String) = CronScope(id, id, id, "/local/$id", "/workspace/$id", id)
        fun task(owner: CronScope, human: String) = AndroidCronTask(
            CronTaskDto(CronAutomation.defaults("model").json, "same-id", "0 8 * * *", "Check", 0uL,
                null, true, null, human, true, null, null), owner, CronSchedulingMode.Exact,
        )
        val writer = scope("writer")
        val other = scope("other")
        val state = mutableStateOf(AndroidCronRepositoryState(loading = false, scopes = listOf(writer, other),
            tasks = listOf(task(other, "Private reminder"), task(writer, "Every morning"))))
        var opened: String? = null
        var retries = 0
        compose.setContent {
            LingXiTheme {
                PersonalBotScheduleList("writer", state.value, { retries++ }) { opened = it }
            }
        }
        compose.onNodeWithText("Private reminder").assertDoesNotExist()
        compose.onNodeWithText("Every morning").assertExists()
        val row = compose.onNodeWithTag("bots.personal.schedule.same-id")
        row.performClick()
        compose.runOnIdle {
            assertEquals("same-id", opened)
            state.value = state.value.copy(incompleteScopes = setOf("writer"))
        }
        row.assertDoesNotExist()
        compose.onNodeWithText(compose.activity.getString(R.string.common_retry)).performClick()
        compose.runOnIdle { assertEquals(1, retries) }
    }
}
