package com.lingxi.code.teams

import androidx.activity.ComponentActivity
import androidx.compose.material3.Text
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TeamLiveRecordsUiTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    @After fun closeFixture() = finishComposeFixture(rule.activity)

    @Test fun lazyPagesKeepDraftAndExposeOnlyVisibleRowsUntilAccessExpires() {
        val table = LiveTable("Orders", listOf(LiveColumn("order", LiveColumn.Kind.Text)), listOf("order"))
        val requests = mutableListOf<JSONObject>()
        var retries = 0
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                TeamLiveRecords(table, onReauthorize = { retries++ }, header = { Text("Shop") }) { query ->
                    requests.add(query)
                    if (query.has("where")) throw TeamMessageFailure("LIVE_GRANT_CHANGED")
                    val start = if (query.has("after")) 100 else 0
                    val rows = JSONArray()
                    repeat(100) { rows.put(JSONObject().put("order", "row-${start + it}")) }
                    JSONObject().put("rows", rows).put("truncated", start == 0).put("after", JSONArray().put(100))
                }
            }
        }
        val list = rule.onNode(hasScrollToIndexAction())
        fun text(id: Int) = rule.activity.getString(id)
        rule.onNodeWithContentDescription("order row-0").assertExists()
        rule.onNodeWithContentDescription("order row-99").assertDoesNotExist()
        rule.onNodeWithText(text(R.string.teams_live_filter), substring = true).performClick()
        rule.onNodeWithText("order").performClick()
        rule.onNode(hasSetTextAction()).performTextInput("pending")
        rule.runOnIdle { assertEquals(1, requests.size) }
        list.performScrollToIndex(102)
        rule.onNodeWithText(text(R.string.teams_live_load_more)).performClick()
        list.performScrollToIndex(201)
        rule.onNodeWithContentDescription("order row-199").assertExists()
        rule.onNodeWithContentDescription("order row-0").assertDoesNotExist()
        list.performScrollToIndex(0)
        rule.onNode(hasSetTextAction()).assertTextContains("pending")
        rule.runOnIdle { assertEquals(2, requests.size) }
        rule.onNodeWithText(text(R.string.teams_live_apply)).performClick()
        rule.onNodeWithText(text(R.string.teams_live_access)).assertExists()
        rule.onNodeWithContentDescription("order row-0").assertDoesNotExist()
        rule.onNodeWithText(text(R.string.common_retry)).performClick()
        rule.runOnIdle {
            assertEquals("pending", requests.last().getJSONObject("where").getString("value"))
            assertEquals(1, retries)
        }
    }
}
