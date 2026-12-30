package com.lingxi.code.inbox

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.R
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotificationsScreenUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val latest = NotificationEntry(
        id = "a".repeat(64), key = "team:qa:channel", generation = 1, through = 2, kind = "message",
        title = "Weekly updates", sourceLabel = "Launch", lastActivityAt = System.currentTimeMillis(),
        seen = true, messageId = "latest", taskId = null, offerId = null, result = null,
    )

    @Test fun collapsedGroupReportsOlderUnreadAndOpensOnlyTheSelectedChild() {
        val older = latest.copy(id = "b".repeat(64), through = 1, seen = false, messageId = "earlier",
            lastActivityAt = latest.lastActivityAt - 1000, title = "Earlier update")
        val snapshot = NotificationSnapshot(entries = listOf(latest, older))
        var opened: String? = null
        compose.setContent {
            LingXiTheme(darkTheme = false) {
                Column { NotificationsContent(snapshot, { opened = it }, {}, {}) }
            }
        }
        val group = compose.onNodeWithTag("notifications.group")
        val child = compose.onNodeWithTag("notifications.entry." + older.id)
        val unseen = compose.activity.getString(R.string.notifications_unseen)
        fun description(label: Int) = SemanticsMatcher.expectValue(
            SemanticsProperties.StateDescription, compose.activity.getString(label) + ", " + unseen,
        )
        group.assert(description(R.string.teams_section_collapsed))
            .assert(hasText("Launch · " + compose.activity.getString(R.string.notifications_messages_fmt, 2)))
        child.assertDoesNotExist()
        group.performClick()
        group.assert(description(R.string.teams_section_expanded))
        compose.runOnIdle { assertEquals(null, opened) }
        child.assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, unseen)).performClick()
        compose.runOnIdle { assertEquals(older.id, opened) }
        group.performClick()
        child.assertDoesNotExist()
    }

    @Test fun resolvedActionUsesNeutralKindAndEmptyStateWaitsForRecovery() {
        val approved = latest.copy(kind = "approval", result = "approved")
        val snapshot = mutableStateOf(NotificationSnapshot(entries = listOf(approved)))
        compose.setContent {
            LingXiTheme(darkTheme = true) {
                Column(Modifier.width(320.dp)) {
                    NotificationsContent(snapshot.value, {}, {}, { snapshot.value = NotificationSnapshot() })
                }
            }
        }
        val activity = compose.activity
        val metadata = listOf("Launch", activity.getString(R.string.teams_approval_tag),
            activity.getString(R.string.notifications_approved)).joinToString(" · ")
        compose.onNodeWithText(metadata).assertIsDisplayed()
        compose.runOnIdle { snapshot.value = NotificationSnapshot(storageFailed = true) }
        val empty = compose.onNodeWithText(activity.getString(R.string.notifications_empty))
        empty.assertDoesNotExist()
        compose.onNodeWithText(activity.getString(R.string.common_retry)).performClick()
        empty.assertIsDisplayed()
    }
}
