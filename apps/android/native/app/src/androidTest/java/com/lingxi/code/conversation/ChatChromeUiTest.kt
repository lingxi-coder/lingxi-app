package com.lingxi.code.conversation

import android.graphics.Bitmap
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.components.UiTags
import com.lingxi.code.model.*
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.voice.AudioSetupGuidance
import com.lingxi.code.voice.DictationSession
import com.lingxi.code.voice.VoiceCapturePhase
import com.lingxi.code.voice.VoiceCaptureUiState
import com.lingxi.code.voice.voiceLevelStream
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ChatChromeUiTest {
    @get:Rule val rule = createComposeRule()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun snapshot(name: String) {
        rule.waitForIdle()
        File(context.getExternalFilesDir("chat-chrome-audit"), "$name.png").apply {
            parentFile?.mkdirs()
            outputStream().use { InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot().compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }
    private fun state() = ChatState(SessionRef("new", "新对话"), emptyList(), isNew = true, model = EngineModelCatalog.pending)

    @Test fun chatAndCodeExposeTheSameWaveformAndSeparateFlowAction() {
        var mode by mutableStateOf(SessionMode.Chat)
        var session by mutableStateOf<DictationSession?>(null)
        val levels = voiceLevelStream()
        val events = mutableListOf<String>()
        rule.setContent {
            val owner = mode
            LingXiTheme(false) {
                ChatScreen(
                    state = state().copy(sessionMode = owner),
                    sessionMode = owner, dictation = session, draft = "",
                    onMicClick = {
                        session = DictationSession(
                            VoiceCaptureUiState(phase = VoiceCapturePhase.Listening), levels,
                            cancel = { events += "cancel:${owner.wireValue}"; session = null },
                            finish = { events += "finish:${owner.wireValue}"; session = null },
                        )
                    },
                    onFlowModeClick = { events += "flow:${owner.wireValue}" },
                    onSend = { fail("Dictation controls must never submit a chat turn") },
                    onNewChat = {}, onSelectModel = {}, isDark = false,
                )
            }
        }
        val mic = rule.onNodeWithContentDescription(context.getString(R.string.composer_record))
        val wave = rule.onNodeWithContentDescription(context.getString(R.string.desktop_chat_microphone_amplitude))
        val flow = rule.onNodeWithContentDescription(context.getString(R.string.composer_flow_mode))
        for (next in listOf(SessionMode.Chat, SessionMode.Code)) {
            rule.runOnIdle { mode = next }
            mic.assertIsDisplayed().performTouchInput { click() }
            wave.assertIsDisplayed()
            flow.assertDoesNotExist()
            rule.runOnIdle { levels.tryEmit(0.08f) }
            rule.onNodeWithContentDescription(context.getString(R.string.desktop_chat_cancel_dictation)).performClick()
            wave.assertDoesNotExist()
            mic.performClick()
            wave.assertIsDisplayed()
            rule.onNodeWithContentDescription(context.getString(R.string.desktop_chat_stop_dictation)).performClick()
            wave.assertDoesNotExist()
            flow.assertIsDisplayed().performClick()
        }
        rule.runOnIdle {
            assertEquals(listOf("cancel:chat", "finish:chat", "flow:chat", "cancel:code", "finish:code", "flow:code"), events)
        }
    }

    @Test fun unreadDraftCannotBeOverwrittenByAnEmptyComposer() {
        val ready = mutableStateOf(false)
        val draft = mutableStateOf("")
        rule.setContent {
            LingXiTheme(false) {
                ChatScreen(
                    state = state().copy(session = SessionRef("saved", "草稿")),
                    draft = draft.value, draftReady = ready.value, onDraftChange = { draft.value = it },
                    onSend = { fail("Restoring a draft must not send") },
                    onNewChat = {}, onSelectModel = {}, isDark = false,
                )
            }
        }
        val editor = rule.onNode(SemanticsMatcher.keyIsDefined(androidx.compose.ui.semantics.SemanticsProperties.EditableText))
        editor.assertIsNotEnabled()
        rule.runOnIdle { draft.value = "原稿"; ready.value = true }
        editor.assertIsEnabled().assertTextContains("原稿").performTextInput("续写")
        rule.runOnIdle { assertEquals("原稿续写", draft.value) }
    }

    @Test fun handoffSourceAndModeNavigationDoNotSendTheEditableDraft() {
        val actions = mutableListOf<String>()
        val mode = mutableStateOf(SessionMode.Code)
        val resumed = mutableStateOf(false)
        rule.setContent {
            val source = if (mode.value == SessionMode.Chat) SessionMode.Code else SessionMode.Chat
            LingXiTheme(false) {
                ChatScreen(
                    state = state().copy(session = SessionRef("handoff", "草稿"), isNew = !resumed.value,
                        sessionMode = mode.value),
                    sessionMode = mode.value,
                    handoffSourceMode = source,
                    onOpenHandoffSource = { actions += "source:${source.wireValue}" },
                    onSelectNewChatMode = { actions += "mode:${it.wireValue}" },
                    draft = "可编辑摘要",
                    onSend = { fail("An unsent handoff must not submit a prompt") },
                    onNewChat = {}, onSelectModel = {}, isDark = false,
                )
            }
        }
        rule.onNodeWithTag("conversation.handoff-source").assertIsDisplayed().performClick()
        rule.onNodeWithTag(UiTags.newChatMode("chat")).performClick()
        rule.runOnIdle { resumed.value = true; mode.value = SessionMode.Chat }
        rule.onNodeWithTag("conversation.handoff-source").assertIsDisplayed().performClick()
        rule.onNodeWithTag(UiTags.newChatMode("code")).performClick()
        rule.runOnIdle { assertEquals(listOf("source:chat", "mode:chat", "source:code", "mode:code"), actions) }
    }

    @Test fun moreMenuOffersBothHandoffDirectionsOnNonemptyConversations() {
        val mode = mutableStateOf(SessionMode.Chat)
        val sources = mutableListOf<SessionMode>()
        val switches = mutableListOf<SessionMode>()
        rule.setContent {
            LingXiTheme(false) {
                ChatScreen(
                    state = ChatState(SessionRef("saved", "会话"), listOf(Message(Role.User, "问题")),
                        sessionMode = mode.value, model = EngineModelCatalog.pending),
                    sessionMode = mode.value,
                    onSwitchSpace = { switches += it },
                    onContinueInOtherMode = { sources += mode.value },
                    onSend = { fail("Handoff must not send") }, onNewChat = {}, onSelectModel = {}, isDark = false,
                )
            }
        }
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.switch-to.code").performClick()
        rule.runOnIdle { assertTrue(sources.isEmpty()) }
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.continue-in.code").performClick()
        rule.runOnIdle { mode.value = SessionMode.Code }
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.switch-to.chat").performClick()
        rule.onNodeWithTag("conversation.more").performClick()
        rule.onNodeWithTag("conversation.continue-in.chat").performClick()
        rule.runOnIdle {
            assertEquals(listOf(SessionMode.Chat, SessionMode.Code), sources)
            assertEquals(listOf(SessionMode.Code, SessionMode.Chat), switches)
        }
    }

    @Test fun longSessionTitleKeepsPrimaryActionsVisibleAndSecondaryActionsInMenu() {
        val title = "检查移动端聊天界面的会话标题和导航按钮"
        val chat = ChatState(SessionRef("saved", title), listOf(Message(Role.User, "检查项目进度")), model = EngineModelCatalog.pending)
        val compact = mutableStateOf(false)
        val actions = mutableListOf<String>()
        rule.setContent {
            LingXiTheme(compact.value) {
                val density = LocalDensity.current
                val width = if (compact.value) Modifier.width(320.dp) else Modifier.fillMaxWidth()
                CompositionLocalProvider(LocalDensity provides Density(density.density, if (compact.value) 2f else 1f)) {
                    Surface(width.systemBarsPadding()) {
                        ChatScreen(
                            state = chat, onSend = {}, onSelectModel = {}, isDark = compact.value,
                            onBack = { actions += "back" }, onOpenSessionPanel = { actions += "title" },
                            onNewChat = { actions += "new" }, onOpenSideChats = { actions += "side" },
                            onOpenSettings = { actions += "settings" }, onOpenFiles = {}, onOpenComputerUseSettings = {},
                        )
                    }
                }
            }
        }
        val back = rule.onNodeWithTag(UiTags.CONVERSATION_BACK)
        val header = rule.onNodeWithTag(UiTags.SESSION_TITLE)
        val create = rule.onNodeWithContentDescription(context.getString(R.string.chat_new_chat))
        val more = rule.onNodeWithTag("conversation.more")
        for (narrow in listOf(false, true)) {
            rule.runOnIdle { compact.value = narrow }
            header.assertTextContains(title)
            val bounds = listOf(back, header, create, more).map { it.assertIsDisplayed().fetchSemanticsNode().boundsInRoot }
            bounds.zipWithNext().forEach { (left, right) ->
                assertTrue(left.right <= right.left)
                assertEquals(left.center.y, right.center.y, 1f)
            }
            rule.onNodeWithTag("conversation.side-chats").assertDoesNotExist()
            rule.onNodeWithTag("settings.gear").assertDoesNotExist()
            snapshot(if (narrow) "top-bar-large-text" else "top-bar")
            header.performClick()
            create.performClick()
            back.performClick()
            more.performClick()
            if (!narrow) snapshot("top-bar-menu")
            rule.onNodeWithTag("conversation.side-chats").assertIsDisplayed().performClick()
            more.performClick()
            rule.onNodeWithTag("settings.gear").performScrollTo().assertIsDisplayed().performClick()
            rule.runOnIdle {
                assertEquals(listOf("title", "new", "back", "side", "settings"), actions)
                actions.clear()
            }
        }
    }

    @Test fun runningToolGroupRevealsCallsOnlyAfterTapInBothThemes() {
        val dark = mutableStateOf(false)
        val expanded = mutableStateOf(emptySet<String>())
        val calls = listOf(
            ToolCallUi("settled", "Read", status = AgentToolStatus.Completed,
                header = ToolHeaderUi(ToolVerbUi.Read, "Read", "settled.md", title = "Read(settled.md)")),
            ToolCallUi("first", "Read", status = AgentToolStatus.Running,
                header = ToolHeaderUi(ToolVerbUi.Read, "Read", "first.md", title = "Read(first.md)")),
            ToolCallUi("second", "Read", status = AgentToolStatus.Running,
                header = ToolHeaderUi(ToolVerbUi.Read, "Read", "second.md", title = "Read(second.md)")),
        )
        rule.setContent {
            LingXiTheme(dark.value) {
                Surface(Modifier.fillMaxWidth().systemBarsPadding()) { ToolGroupView(TranscriptBlock.Tools(calls), expanded.value, { id ->
                    expanded.value = if (id in expanded.value) expanded.value - id else expanded.value + id
                }) }
            }
        }
        for (night in listOf(false, true)) {
            rule.runOnIdle { dark.value = night; expanded.value = emptySet() }
            rule.onNodeWithText("first.md", substring = true).assertDoesNotExist()
            rule.onNodeWithText("second.md", substring = true).assertDoesNotExist()
            snapshot("tools-collapsed-${if (night) "dark" else "light"}")
            rule.onNodeWithTag("conversation.tool.group").performClick()
            rule.onNodeWithText("settled.md", substring = true).assertDoesNotExist()
            rule.onNodeWithText("first.md", substring = true).assertIsDisplayed()
            rule.onNodeWithText("second.md", substring = true).assertIsDisplayed()
            snapshot("tools-expanded-${if (night) "dark" else "light"}")
            rule.onNodeWithTag("conversation.tool.group").performClick()
            rule.onNodeWithText("second.md", substring = true).assertDoesNotExist()
        }
    }

    @Test fun skillInstructionsRevealTheDocumentWithoutHostMetadata() {
        val expanded = mutableStateOf(false)
        val document = "Base directory for this skill: /skills/lingxi-api\nResolve relative references and assets from this directory; use their exact paths instead of searching the application home directory. Use read-only file tools for skill assets; keep project writes in the project directory.\n\n# Skill guide\n\nSupporting instructions."
        rule.setContent {
            LingXiTheme(false) { Surface(Modifier.fillMaxWidth().systemBarsPadding()) { SkillInstructionsView("lingxi-api", document, expanded.value,
                { expanded.value = !expanded.value }, {}) } }
        }
        rule.onNodeWithTag("conversation.skill-instructions.body").assertDoesNotExist()
        snapshot("skill-instructions-collapsed")
        rule.onNodeWithTag("conversation.skill-instructions.toggle").performClick()
        rule.onNodeWithText("Skill guide").assertIsDisplayed()
        rule.onNodeWithText("Supporting instructions.").assertIsDisplayed()
        rule.onNodeWithText("Base directory", substring = true).assertDoesNotExist()
        val header = rule.onNodeWithTag("conversation.skill-instructions.toggle").fetchSemanticsNode().boundsInRoot
        val panel = rule.onNodeWithTag("conversation.skill-instructions.body").fetchSemanticsNode().boundsInRoot
        assertEquals(header.left, panel.left, 1f)
        assertEquals(header.right, panel.right, 1f)
        snapshot("skill-instructions-expanded")
        rule.onNodeWithTag("conversation.skill-instructions.toggle").performClick()
        rule.onNodeWithTag("conversation.skill-instructions.body").assertDoesNotExist()
    }

    @Test fun phoneUsesOneActionRowAndAttachmentWorks() {
        var camera = 0; var permission = 0
        val draft = mutableStateOf("")
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                Surface { ChatScreen(state = state(), onSend = {}, onNewChat = {}, onSelectModel = {}, isDark = false, draft = draft.value, onDraftChange = { draft.value = it },
                    onCameraClick = { camera++ }, onOpenPermissionSettings = { permission++ }, modelSetupRequired = true) }
            }
        }
        val attach = rule.onNodeWithTag(UiTags.COMPOSER_CAMERA).fetchSemanticsNode().boundsInRoot
        val permissionBounds = rule.onNodeWithTag("composer.permission").fetchSemanticsNode().boundsInRoot
        val model = rule.onNodeWithTag(UiTags.MODEL_SETUP_CHIP).fetchSemanticsNode().boundsInRoot
        assertTrue(kotlin.math.abs(attach.center.y - permissionBounds.center.y) < 2f)
        assertTrue(kotlin.math.abs(attach.center.y - model.center.y) < 12f)
        assertTrue(attach.right <= permissionBounds.left + 1f)
        rule.onNodeWithTag(UiTags.COMPOSER_CAMERA).performClick()
        rule.onNodeWithTag("composer.permission").performClick()
        assertEquals(1, camera); assertEquals(1, permission)
        snapshot("phone-compact")
        rule.onNode(hasSetTextAction()).performClick().performTextInput("继续输入")
        rule.onNodeWithTag(UiTags.COMPOSER_SEND).assertIsDisplayed()
        snapshot("phone-keyboard")
    }

    @Test fun moreCategoriesOpenRealSessionDataAndEmptyStates() {
        val call = ToolCallUi("tool-ui", "Read", status = AgentToolStatus.Completed,
            display = ToolResultDisplayUi(headline = "README result", body = "Tool body from engine", bodyLines = 1))
        val data = state().copy(messages = listOf(Message(Role.Ai, "", blocks = listOf(MessageContent.Tool(call)))),
            planTasks = listOf(PlanTaskUi(subject = "Review the real project", state = PlanTaskStateUi.InProgress)))
        rule.setContent { LingXiTheme(false) { Surface { ChatScreen(state = data, onSend = {}, onNewChat = {}, onSelectModel = {}, isDark = false) } } }
        for (category in ConversationSummaryCategory.entries) {
            rule.onNodeWithTag("conversation.more").performClick()
            rule.onNodeWithTag("conversation.summary.${category.name}").performClick()
            rule.onNodeWithTag("conversation.summary-sheet.${category.name}").assertIsDisplayed()
            when (category) {
                ConversationSummaryCategory.Tools -> {
                    val sheet = hasAnyAncestor(hasTestTag("conversation.summary-sheet.Tools"))
                    rule.onNode(hasText("Read") and sheet).assertIsDisplayed().performClick()
                    rule.onNode(hasText("Tool body from engine") and sheet).assertIsDisplayed()
                }
                ConversationSummaryCategory.Plan -> rule.onNode(hasText("Review the real project") and hasAnyAncestor(hasTestTag("conversation.summary-sheet.Plan"))).assertIsDisplayed()
                else -> rule.onNodeWithText(context.getString(category.empty)).assertIsDisplayed()
            }
            snapshot("more-${category.name}")
            rule.onNodeWithTag("conversation.summary.close").performClick()
            rule.waitForIdle()
        }
    }

    @Test fun guidanceRemainsReadableAndActionsWorkInBothThemes() {
        val dark = mutableStateOf(false); var settings = 0; var computer = 0; var dismiss = 0
        rule.setContent {
            LingXiTheme(dark.value) {
                Surface { ChatScreen(state = state(), onSend = {}, onNewChat = {}, onSelectModel = {}, isDark = dark.value, modelSetupRequired = true,
                    computerUseSetup = ComputerUseSetupStatus(false, false, false), audioGuidance = AudioSetupGuidance.Configuration,
                    onOpenModelSettings = { settings++ }, onOpenComputerUseSettings = { computer++ },
                    onDismissComputerUseSetup = { dismiss++ }) }
            }
        }
        for (night in listOf(false, true)) {
            rule.runOnIdle { dark.value = night }
            rule.onNodeWithTag(UiTags.COMPUTER_USE_SETUP_ACTION).assertIsDisplayed().performClick()
            rule.onNodeWithTag(UiTags.MODEL_SETUP_ACTION).assertIsDisplayed().performClick()
            rule.onNodeWithTag(UiTags.COMPUTER_USE_SETUP_DISMISS).performClick()
            snapshot("guidance-${if (night) "dark" else "light"}")
        }
        assertEquals(2, settings); assertEquals(2, computer); assertEquals(2, dismiss)
    }

    @Test fun largeTextUsesAdaptiveRowsWithoutLosingControls() {
        rule.setContent {
            LingXiTheme(false) {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, 2f)) {
                    Surface { Composer("", {}, EngineModelCatalog.pending, {}, {},
                        onCameraClick = {}, modelSetupRequired = true) }
                }
            }
        }
        rule.onNodeWithTag(UiTags.COMPOSER_CAMERA).assertIsDisplayed()
        rule.onNodeWithTag("composer.permission").assertIsDisplayed()
        rule.onNodeWithTag(UiTags.MODEL_SETUP_CHIP).assertIsDisplayed()
        snapshot("composer-large-text")
    }
}
