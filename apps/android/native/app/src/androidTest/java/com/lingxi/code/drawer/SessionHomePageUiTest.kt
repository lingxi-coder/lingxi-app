package com.lingxi.code.drawer

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.components.UiTags
import com.lingxi.code.model.EngineSessionState
import com.lingxi.code.model.Project
import com.lingxi.code.model.ProjectSession
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.SessionRow
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The Chat and Code lists: what they show, where a tap leads, and that nothing is listed twice. */
@RunWith(AndroidJUnit4::class)
class SessionHomePageUiTest {
    @get:Rule val rule = createComposeRule()

    private val events = mutableListOf<String>()
    private lateinit var list: SessionListState
    private val now = System.currentTimeMillis() / 1000L

    private fun session(id: String, mode: SessionMode, age: Long) =
        ProjectSession(id, id, "", "", msgs = 1, mode = mode, updatedAtEpochMillis = (now - age) * 1000)

    private val project = Project(
        id = "p1", wsId = "local", name = "Alpha", icon = "", color = Color.Blue, desc = "",
        sessions = (1..4).map { session("code-$it", SessionMode.Code, it.toLong()) } + session("project-chat", SessionMode.Chat, 1),
    )
    private val loose = listOf(
        SessionRow("loose-chat", "loose-chat", 1, "", mode = SessionMode.Chat, modifiedAtEpochSeconds = now - 9,
            transcriptPath = "/sessions/loose-chat.jsonl"),
        SessionRow("loose-code", "loose-code", 1, "", mode = SessionMode.Code, modifiedAtEpochSeconds = now - 9),
    )

    private fun show(mode: SessionMode) {
        rule.setContent {
            list = rememberSessionListState()
            LingXiTheme {
                SessionHomePage(
                    mode, list, EngineSessionState(rows = loose), listOf(project), null, null, null,
                    SessionHomeActions(
                        onNewSession = { events += "new" }, onOpenSession = { events += "open:${it.uuid}" }, onOpenProject = { events += "project:$it" },
                        onToggleSessionPinned = {}, onToggleProjectPinned = {}, onContinueInMode = { row, target -> events += "fork:${row.uuid}:${target.wireValue}" },
                        onCreateProject = { events += "create" }, onOpenTerminal = { events += "terminal" }, onOpenApps = null,
                        onPrepareRename = { row ->
                            SessionTitleEdit { title -> events += "rename:${row.uuid}:${row.transcriptPath}:$title" }
                        },
                        onArchive = { events += "archive:${it.uuid}:${it.transcriptPath}" },
                        onSetOrder = { group, ids ->
                            list.sessionOrders = list.sessionOrders + (group to ids)
                            events += "order:$group:${ids.joinToString()}"
                        },
                        readStatus = { row -> SessionReadStatus(false) { events += "unread:${row.uuid}" } },
                    ),
                )
            }
        }
    }

    private fun string(id: Int) = InstrumentationRegistry.getInstrumentation().targetContext.getString(id)

    @Test fun chatListsItsOwnModeAndNamesTheProject() {
        show(SessionMode.Chat)
        rule.onNodeWithTag(UiTags.homeSession("loose-code")).assertDoesNotExist()
        rule.onNodeWithTag(UiTags.projectRow("p1")).assertDoesNotExist()
        rule.onNodeWithTag(UiTags.homeSession("loose-chat")).assertIsDisplayed().performClick()
        rule.onNodeWithTag(UiTags.homeSessionProject("project-chat")).assertIsDisplayed().performClick()
        rule.onNodeWithTag(UiTags.HOME_NEW_SESSION).performClick()
        assertEquals(listOf("open:loose-chat", "project:p1", "new"), events)
    }

    private fun visibleRow(tag: String) = rule.onNodeWithTag(tag).also {
        rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasTestTag(tag))
        it.assertIsDisplayed()
    }

    @Test fun aProjectExpandsInPlaceToItsLatestThreeSessions() {
        show(SessionMode.Code)
        rule.onNodeWithTag(UiTags.homeSession("loose-code")).assertIsDisplayed()
        rule.onNodeWithTag(UiTags.homeSession("code-1")).assertDoesNotExist()
        rule.onNodeWithTag(UiTags.projectExpand("p1")).performClick()
        (1..3).forEach { rule.onNodeWithTag(UiTags.homeSession("code-$it")).assertIsDisplayed() }
        rule.onNodeWithTag(UiTags.homeSession("code-4")).assertDoesNotExist()
        rule.onNodeWithTag(UiTags.homeSession("code-2")).performClick()
        visibleRow(UiTags.projectAll("p1")).performClick()
        visibleRow(UiTags.projectRow("p1")).performClick()
        assertEquals(listOf("open:code-2", "project:p1", "project:p1"), events)
    }

    @Test fun aPinMovesTheEntryToTheTopWithoutRepeatingIt() {
        show(SessionMode.Code)
        rule.runOnIdle {
            list.toggleWorkspacePinned(SessionMode.Code, "project.p1")
            list.toggleSessionPinned("loose-code")
        }
        rule.onNodeWithText(string(R.string.drawer_recents_pinned)).assertIsDisplayed()
        assertEquals(1, rule.onAllNodesWithTag(UiTags.projectRow("p1")).fetchSemanticsNodes().size)
        assertEquals(1, rule.onAllNodesWithTag(UiTags.homeSession("loose-code")).fetchSemanticsNodes().size)
        rule.onNodeWithText(string(R.string.home_no_project)).assertDoesNotExist()
    }

    @Test fun showMoreAndLessKeepTheProjectOpen() {
        show(SessionMode.Code)
        rule.onNodeWithTag(UiTags.projectExpand("p1")).performClick()
        visibleRow("home.more.p1").performClick()
        visibleRow(UiTags.homeSession("code-4"))
        visibleRow("home.more.p1").performClick()
        rule.onNodeWithTag(UiTags.homeSession("code-4")).assertDoesNotExist()
        visibleRow(UiTags.homeSession("code-1"))
    }

    @Test fun renameKeepsTheSelectedTranscriptWithoutOpeningIt() {
        show(SessionMode.Chat)
        rule.onNodeWithTag(UiTags.homeSession("loose-chat")).performSemanticsAction(SemanticsActions.OnLongClick)
        rule.onNodeWithTag("home.rename.loose-chat").performClick()
        rule.onNodeWithTag("home.rename.input").performTextReplacement(" New name ")
        rule.onNodeWithText(string(R.string.common_save)).performClick()
        rule.waitForIdle()
        assertEquals(listOf("rename:loose-chat:/sessions/loose-chat.jsonl:New name"), events)
    }

    @Test fun gripReordersTheProjectPreviewAndRetainsTheHiddenRow() {
        show(SessionMode.Code)
        rule.onNodeWithTag(UiTags.projectExpand("p1")).performClick()
        rule.onNodeWithTag(UiTags.homeSession("code-1")).performSemanticsAction(SemanticsActions.OnLongClick)
        rule.onNodeWithText(string(R.string.home_session_reorder)).performClick()
        rule.onNodeWithTag("home.order.code-1").performTouchInput {
            swipe(Offset(width - 8f, centerY), Offset(width - 8f, centerY + height), durationMillis = 320)
        }
        rule.onNodeWithText(string(R.string.common_save)).performClick()
        assertEquals(listOf("order:code:project.p1:code-2, code-1, code-3, code-4"), events)
    }

    @Test fun movesReorderOnlyTheVisibleProjectAndSearchDoesNotOfferThem() {
        show(SessionMode.Code)
        rule.onNodeWithTag(UiTags.projectExpand("p1")).performClick()
        rule.onNodeWithTag(UiTags.homeSession("code-2")).performSemanticsAction(SemanticsActions.OnLongClick)
        rule.onNodeWithText(string(R.string.home_session_move_up)).performClick()
        assertEquals(listOf("order:code:project.p1:code-2, code-1, code-3, code-4"), events)
        rule.onNodeWithTag(UiTags.HOME_SEARCH).performTextInput("code-1")
        rule.onNodeWithTag(UiTags.homeSession("code-1")).performSemanticsAction(SemanticsActions.OnLongClick)
        rule.onNodeWithText(string(R.string.home_session_move_up)).assertDoesNotExist()
        rule.onNodeWithText(string(R.string.home_session_move_down)).assertDoesNotExist()
    }

    @Test fun readAndArchiveTargetTheDisplayedSessionWithoutOpeningIt() {
        show(SessionMode.Chat)
        fun openMenu() = rule.onNodeWithTag(UiTags.homeSession("loose-chat")).performSemanticsAction(SemanticsActions.OnLongClick)
        openMenu()
        rule.onNodeWithText(string(R.string.inbox_mark_unread)).performClick()
        openMenu()
        rule.onNodeWithText(string(R.string.settings_parity_archive)).performClick()
        rule.onNodeWithText(string(R.string.common_cancel)).performClick()
        assertEquals(listOf("unread:loose-chat"), events)
        openMenu()
        rule.onNodeWithText(string(R.string.settings_parity_archive)).performClick()
        rule.onNodeWithTag("home.archive.confirm").performClick()
        assertEquals(listOf("unread:loose-chat", "archive:loose-chat:/sessions/loose-chat.jsonl"), events)
    }

    @Test fun searchFindsSessionsInsideClosedProjects() {
        show(SessionMode.Code)
        rule.onNodeWithTag(UiTags.HOME_SEARCH).performTextInput("code-4")
        visibleRow(UiTags.homeSession("code-4"))
        rule.onNodeWithTag(UiTags.homeSession("loose-code")).assertDoesNotExist()
        rule.onNodeWithTag(UiTags.projectRow("p1")).assertDoesNotExist()
    }

    @Test fun aLongPressOffersToContinueInTheOtherMode() {
        show(SessionMode.Chat)
        rule.onNodeWithTag(UiTags.homeSession("loose-chat")).performSemanticsAction(SemanticsActions.OnLongClick)
        rule.onNodeWithTag(UiTags.homeSessionFork("loose-chat", "code")).performClick()
        assertEquals(listOf("fork:loose-chat:code"), events)
    }
}
