package com.lingxi.code.conversation

import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import android.view.WindowManager
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.ui.Modifier
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.UiTags
import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.model.Message
import com.lingxi.code.model.Role
import com.lingxi.code.model.SessionRef
import com.lingxi.code.theme.LingXiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Real native chat layout driven only by immutable fixtures: no engine or credentials. */
@RunWith(AndroidJUnit4::class)
class DesktopConversationParityUiTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val first = ToolCallUi(
        id = "read-one", tool = "Read", status = AgentToolStatus.Completed,
        header = ToolHeaderUi(ToolVerbUi.Read, "ReadFile", "README.md", title = "ReadFile(README.md)"),
        display = ToolResultDisplayUi(body = "Read output", bodyLines = 1),
    )
    private val last = ToolCallUi(
        id = "write-two", tool = "Write", status = AgentToolStatus.Completed,
        header = ToolHeaderUi(ToolVerbUi.Create, "WriteFile", "result.kt", title = "WriteFile(result.kt)"),
        display = ToolResultDisplayUi(body = "Verified tool output", bodyLines = 1),
    )

    private fun fixture(running: Boolean = false) = ChatState(
        session = SessionRef("parity-fixture", "Conversation parity"),
        model = EngineModelCatalog.pending,
        streaming = running,
        agentRun = if (running) AgentRunState(1, tools = listOf(AgentToolRunState(
            last.id, last.tool, status = AgentToolStatus.Running, header = last.header,
        ))) else null,
        messages = listOf(
            Message(Role.User, "Show the implementation.", id = "user"),
            Message(Role.Ai, "", id = "assistant", blocks = listOf(
                MessageContent.Text("## Ready\n**Readable *native* output.**\n\n| File | State |\n| --- | --- |\n| result.kt | Ready |\n\n```kotlin\nval answer = 42\n```"),
                MessageContent.Tool(first),
                MessageContent.Tool(last.copy(status = if (running) AgentToolStatus.Running else AgentToolStatus.Completed)),
            )),
        ),
        sessionAgents = listOf(SessionAgentUi("fixture-verifier-42", "Verifier", "reviewer", "Local model", "completed", "Checks passed")),
    )

    @Composable
    private fun FixtureScreen(state: ChatState, dark: Boolean, onToggle: (String) -> Unit) {
        LingXiTheme(darkTheme = dark) {
            ChatScreen(state = state, onSend = {}, onNewChat = {}, onSelectModel = {},
                isDark = dark, onToggleToolCall = onToggle)
        }
    }

    @Test fun phoneLightDarkAndDisclosureRetainLastToolPresentation() {
        val dark = mutableStateOf(false)
        val state = mutableStateOf(fixture())
        rule.setContent { FixtureScreen(state.value, dark.value) { id ->
            val current = state.value.expandedToolCalls
            state.value = state.value.copy(expandedToolCalls = if (id in current) current - id else current + id)
        } }
        assertEquals(LXIconName.Edit, toolIconName(last.header, last.tool))
        rule.onNodeWithText("ReadFile(README.md)").assertDoesNotExist()
        rule.onNodeWithText("WriteFile(result.kt)").assertExists()
        rule.onNodeWithText("val answer = 42").assertExists()
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.summary.Agents").performClick()
        rule.onNodeWithText("Verifier").assertIsDisplayed()
        rule.onNodeWithTag("conversation.summary.close").performClick()
        for (mode in listOf(false, true)) {
            rule.runOnIdle { dark.value = mode }
            revealFirstMessage("Show the implementation.")
            capture("android-conversation-${if (mode) "dark" else "light"}")
        }
        rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasTestTag("conversation.tool.group"))
        rule.onNodeWithTag("conversation.tool.group").performClick()
        rule.onNodeWithText("ReadFile(README.md)").assertExists()
        rule.onAllNodesWithText("WriteFile(result.kt)").onLast().performScrollTo().assertIsDisplayed().performClick()
        rule.onNodeWithText("Verified tool output").performScrollTo().assertIsDisplayed()
        rule.onAllNodes(isDialog()).assertCountEquals(0)
        capture("android-conversation-inline-tool-detail")
        rule.onAllNodesWithText("WriteFile(result.kt)").onLast().performClick()
        rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasTestTag("conversation.tool.group"))
        rule.onNodeWithTag("conversation.tool.group").performClick()
        rule.onNodeWithText("ReadFile(README.md)").assertDoesNotExist()
        rule.onNodeWithText("Verified tool output").assertDoesNotExist()
    }

    @Test fun runningToolsHideSettledCalls() {
        rule.setContent { FixtureScreen(fixture(running = true), dark = true, onToggle = {}) }
        rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("WriteFile(result.kt)"))
        rule.onNodeWithText("WriteFile(result.kt)").assertIsDisplayed()
        rule.onNodeWithText("ReadFile(README.md)").assertDoesNotExist()
        rule.onNodeWithTag("conversation.tool.group").assertDoesNotExist()
        capture("android-conversation-running")
    }

    @Test fun wideToolAndAgentDetailsStayBesideConversation() {
        val initial = mutableStateOf(fixture())
        rule.setContent {
            val density = LocalDensity.current
            // Use actual tablet density when available; phones can still exercise the split path.
            val previewDensity = if (LocalConfiguration.current.screenWidthDp >= 840) density
                else Density(density.density * 0.35f, density.fontScale)
            CompositionLocalProvider(LocalDensity provides previewDensity) {
                FixtureScreen(initial.value, dark = false) { id ->
                    val expanded = initial.value.expandedToolCalls
                    initial.value = initial.value.copy(expandedToolCalls = if (id in expanded) expanded - id else expanded + id)
                }
            }
        }
        rule.onNodeWithTag("conversation.tool.group").performClick()
        rule.onAllNodesWithText("WriteFile(result.kt)").onLast().performClick()
        rule.onNodeWithText("Verified tool output").assertIsDisplayed()
        rule.onNodeWithText("Conversation parity").assertIsDisplayed()
        rule.onAllNodes(isDialog()).assertCountEquals(0)
        capture("android-conversation-wide-tool-detail")
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.summary.Agents").performClick()
        rule.onNodeWithText("Verifier").assertIsDisplayed().performClick()
        rule.onNodeWithText("fixture-verifier-42", substring = true).assertIsDisplayed()
        rule.onNodeWithText("Conversation parity").assertIsDisplayed()
        rule.onAllNodes(isDialog()).assertCountEquals(0)
        capture("android-conversation-wide-agent-detail")
    }

    @Test fun keyboardDraftAndHistoryAnchorSurviveIncomingMessages() {
        // Match MainActivity's portrait window. The generic test Activity
        // otherwise inherits the previous app's orientation, and a landscape
        // phone IME can occupy the entire area below the title bar.
        rule.runOnUiThread { rule.activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT }
        rule.waitUntil(timeoutMillis = 10_000) {
            rule.activity.resources.configuration.orientation == Configuration.ORIENTATION_PORTRAIT
        }
        rule.runOnUiThread {
            rule.activity.enableEdgeToEdge()
            rule.activity.window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        val state = mutableStateOf(fixture().copy(
            messages = List(35) { Message(Role.User, "History $it", id = "history-$it") },
            sessionAgents = emptyList(),
        ))
        val draft = mutableStateOf("")
        val sent = mutableListOf<String>()
        val imeVisible = java.util.concurrent.atomic.AtomicBoolean(false)
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                val keyboardBottom = WindowInsets.ime.getBottom(LocalDensity.current)
                SideEffect { imeVisible.set(keyboardBottom > 0) }
                ChatScreen(state = state.value, onSend = { sent += it }, onNewChat = {}, onSelectModel = {},
                    isDark = false, draft = draft.value, modifier = Modifier.safeDrawingPadding().imePadding(),
                    onDraftChange = { draft.value = it })
            }
        }
        rule.onNode(hasSetTextAction()).performClick().performTextInput("Draft survives history")
        rule.waitUntil(timeoutMillis = 10_000) { imeVisible.get() }
        val history = scrollToHistoryStart(keyboardOpen = true)
        val before = history.getBoundsInRoot().top
        rule.runOnIdle {
            state.value = state.value.copy(messages = state.value.messages + Message(Role.Ai, "New reply", id = "incoming"))
        }
        assertEquals(before, history.assertIsDisplayed().getBoundsInRoot().top)
        rule.onNodeWithText("New reply").assertIsNotDisplayed()
        rule.onNodeWithTag(UiTags.CHAT_JUMP_TO_LATEST).assertIsDisplayed()
        rule.onNode(hasSetTextAction()).assertTextContains("Draft survives history").assertIsFocused()
        assertTrue("Reading history must keep the keyboard open", imeVisible.get())
        capture("android-conversation-keyboard-history")
        rule.onNode(hasSetTextAction()).performImeAction()
        rule.runOnIdle {
            assertEquals(listOf("Draft survives history"), sent)
            assertEquals("", draft.value)
        }
    }

    /** The jump control is the only way back to the tail besides sending. */
    @Test fun jumpControlReturnsToTheNewestOutput() {
        val state = mutableStateOf(fixture().copy(
            messages = List(35) { Message(Role.User, "History $it", id = "history-$it") },
            sessionAgents = emptyList(),
        ))
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                ChatScreen(state = state.value, onSend = {}, onNewChat = {}, onSelectModel = {},
                    isDark = false, draft = "", modifier = Modifier.safeDrawingPadding(),
                    onDraftChange = {})
            }
        }
        // Park at the top: the reader is detached, so the newest output is off
        // screen and the control is the way back.
        scrollToHistoryStart()
        capture("android-conversation-jump-control")
        rule.onNodeWithTag(UiTags.CHAT_JUMP_TO_LATEST).performClick()
        // It re-armed the follow and caught up, and then retired itself.
        rule.onNodeWithText("History 34").assertIsDisplayed()
        rule.onNodeWithTag(UiTags.CHAT_JUMP_TO_LATEST).assertDoesNotExist()
    }

    private fun scrollToHistoryStart(keyboardOpen: Boolean = false): SemanticsNodeInteraction {
        val latest = rule.onNodeWithText("History 34")
        // The first nonzero IME inset starts a resize. Wait for the reader's
        // bottom anchor to catch up before starting a gesture in the list.
        rule.waitUntil(timeoutMillis = 10_000) { latest.isDisplayed() }
        latest.assertIsDisplayed()
        val first = revealFirstMessage("History 0", keyboardOpen)
        latest.assertIsNotDisplayed()
        rule.onNodeWithTag(UiTags.CHAT_JUMP_TO_LATEST).assertIsDisplayed()
        return first
    }

    private fun revealFirstMessage(text: String, keyboardOpen: Boolean = false): SemanticsNodeInteraction {
        val transcript = rule.onNode(hasScrollToIndexAction())
        val target = rule.onNodeWithText(text)
        // Use the interior of the transcript. A full-height swipe can start
        // under a floating window or cross the IME gesture boundary.
        repeat(35) {
            if (target.isDisplayed()) return target.assertIsDisplayed()
            if (keyboardOpen) {
                dragTranscriptWithIme(transcript)
            } else transcript.performTouchInput {
                swipe(
                    start = Offset(width * 0.16f, height * 0.28f),
                    end = Offset(width * 0.16f, height * 0.88f),
                    durationMillis = 240,
                )
            }
            rule.waitForIdle()
        }
        return target.assertIsDisplayed()
    }

    // The keyboard and the transcript share the system inset animation.
    // Deliver a real-time gesture through Android's input dispatcher so it
    // observes the same frames as the IME, outside Compose's virtual clock.
    private fun dragTranscriptWithIme(transcript: SemanticsNodeInteraction) {
        val bounds = transcript.fetchSemanticsNode().boundsInWindow
        check(!bounds.isEmpty)
        val origin = IntArray(2)
        rule.runOnUiThread {
            check(rule.activity.hasWindowFocus())
            rule.activity.window.decorView.getLocationOnScreen(origin)
        }
        val ui = InstrumentationRegistry.getInstrumentation().uiAutomation
        val x = origin[0] + bounds.left + bounds.width * 0.16f
        val down = SystemClock.uptimeMillis()
        for (step in 0..12) {
            val action = when (step) {
                0 -> MotionEvent.ACTION_DOWN
                12 -> MotionEvent.ACTION_UP
                else -> MotionEvent.ACTION_MOVE
            }
            val y = origin[1] + bounds.top + bounds.height * (0.28f + 0.05f * step)
            val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0)
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            try {
                check(ui.injectInputEvent(event, step == 12))
            } finally {
                event.recycle()
            }
            if (step < 12) SystemClock.sleep(14)
        }
    }

    private fun capture(name: String, dialog: Boolean = false) {
        rule.waitForIdle()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = requireNotNull(context.getExternalFilesDir("parity-screenshots")).apply { mkdirs() }
        val node = if (dialog) rule.onNode(isDialog()) else rule.onRoot()
        File(directory, "$name.png").outputStream().use {
            node.captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        if (name.endsWith("keyboard-history")) {
            File(directory, "android-conversation-keyboard-system.png").outputStream().use {
                requireNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
                    .compress(Bitmap.CompressFormat.PNG, 100, it)
            }
        }
    }
}
