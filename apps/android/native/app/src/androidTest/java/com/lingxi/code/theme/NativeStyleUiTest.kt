package com.lingxi.code.theme

import android.graphics.Bitmap
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.components.LXToggle
import com.lingxi.code.components.UiTags
import com.lingxi.code.settings.*
import com.lingxi.code.tabs.SettingsJump
import com.lingxi.code.conversation.*
import com.lingxi.code.model.EngineModelCatalog
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.SessionRef
import com.lingxi.code.onboarding.SetupWizardOverlay
import org.junit.Assert.*
import com.lingxi.code.testing.finishComposeFixture
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class NativeStyleUiTest {
    @After fun closeFixture() = finishComposeFixture(rule.activity)

    @get:Rule val rule = createAndroidComposeRule<androidx.activity.ComponentActivity>()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun capture(name: String, tag: String? = null) {
        rule.waitForIdle()
        val file = File(context.getExternalFilesDir("native-ui-audit"), "$name.png")
        file.parentFile?.mkdirs()
        val image = if (tag == null) rule.onRoot().captureToImage().asAndroidBitmap() else {
            // A bottom sheet is in a separate window. Cropping its local bounds
            // against the activity can capture only the scrim on a short sheet.
            rule.onNodeWithTag(tag).assertIsDisplayed()
            checkNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
        }
        file.outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    @Test fun everySettingsDestinationInBothAppearances() {
        val routes = (settingsGroupEntries(true).map { it.route } + SettingsRoutes.MAIN + SettingsRoutes.ACCOUNT).distinct()
        File(context.getExternalFilesDir("native-ui-audit"), "routes.tsv").apply {
            parentFile?.mkdirs()
            writeText(routes.mapIndexed { index, value -> "$index\t$value" }.joinToString("\n"))
        }
        val route = mutableStateOf(routes.first())
        val dark = mutableStateOf(false)
        val appearance = AppearanceStore(context)
        rule.setContent {
            LingXiTheme(darkTheme = dark.value) {
                key(route.value, dark.value) {
                    // Each route gets a fresh host (the key above), opened the way a deep link opens it.
                    SettingsHost(appearanceStore = appearance, isDark = dark.value,
                        accentId = Accents.DEFAULT_ID, jump = SettingsJump(id = 1L, route = route.value, origin = null))
                }
            }
        }
        for (night in listOf(false, true)) for ((index, target) in routes.withIndex()) {
            rule.runOnIdle { dark.value = night; route.value = target }
            capture("settings-${if (night) "dark" else "light"}-$index")
            rule.onRoot().assertIsDisplayed()
        }
    }

    @Test fun discordEditorInBothAppearances() {
        val dark = mutableStateOf(false)
        val appearance = AppearanceStore(context)
        rule.setContent {
            LingXiTheme(darkTheme = dark.value) {
                SettingsHost(appearanceStore = appearance, isDark = dark.value, accentId = Accents.DEFAULT_ID,
                    jump = SettingsJump(id = 1L, route = SettingsRoutes.CONNECT, origin = null))
            }
        }
        rule.waitUntil(timeoutMillis = 15_000) {
            rule.onAllNodesWithTag("connect.add").fetchSemanticsNodes().isNotEmpty()
        }
        rule.onNodeWithTag("connect.add").performScrollTo().performClick()
        val discord = rule.onNodeWithTag("connect.choose.discord")
        discord.performScrollTo().assertIsDisplayed()
        capture("connect-chooser-light", "connect.sheet")
        discord.performClick()
        val senders = rule.onNodeWithTag("connect.field.ALLOW")
        val token = rule.onNodeWithTag("connect.field.BOT_TOKEN")
        val save = rule.onNodeWithTag("connect.save")
        senders.assertIsDisplayed()
        token.assertIsDisplayed()
        save.assertIsNotEnabled()
        capture("connect-discord-light", "connect.sheet")
        rule.runOnIdle { dark.value = true }
        capture("connect-discord-dark", "connect.sheet")
        // Use fake, in-memory values and never submit the draft to device storage.
        senders.performTextInput("abc")
        token.performTextInput("test-only")
        save.assertIsNotEnabled()
        senders.performTextReplacement("100,200")
        save.assertIsEnabled()
    }

    @Test fun voiceSettingsRateInBothAppearances() {
        val dark = mutableStateOf(false)
        val appearance = AppearanceStore(context)
        rule.setContent {
            LingXiTheme(darkTheme = dark.value) {
                key(dark.value) {
                    SettingsHost(appearanceStore = appearance, isDark = dark.value, accentId = Accents.DEFAULT_ID)
                }
            }
        }
        val slider = rule.onNodeWithTag("voice.rate")
        fun rate() = slider.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        for (night in listOf(false, true)) {
            rule.runOnIdle { dark.value = night }
            val theme = if (night) "dark" else "light"
            rule.onNodeWithTag(UiTags.settingsGroup("voice")).performScrollTo().performClick()
            rule.onNodeWithText(context.getString(R.string.audio_settings_input), ignoreCase = true).assertIsDisplayed()
            rule.onNodeWithText("auto").assertDoesNotExist()
            capture("voice-input-$theme")
            slider.performScrollTo().assertIsDisplayed()
            val original = rate()
            val increase = rule.onNodeWithTag("voice.rate.increase")
            val decrease = rule.onNodeWithTag("voice.rate.decrease")
            val (adjust, restore) = if (original < 2f) increase to decrease else decrease to increase
            adjust.performClick()
            rule.waitUntil(timeoutMillis = 5_000) { rate() != original }
            val changed = rate()
            capture("voice-output-$theme")
            restore.performClick()
            rule.waitUntil(timeoutMillis = 5_000) { rate() == original }
            assertEquals(0.1f, kotlin.math.abs(changed - original), 0.001f)
        }
    }

    @Test fun largeTextRowsWrapAndNativeControlsRemainOperable() {
        val checked = mutableStateOf(false)
        val selected = mutableStateOf("a")
        val label = "A long settings label that must remain readable at the largest font size"
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, 2f)) {
                    Surface {
                        Column(Modifier.fillMaxWidth()) {
                            SettingsRow(label, sub = "Supporting text also wraps instead of disappearing", chevron = false,
                                trailing = { LXToggle(checked.value, { checked.value = it }) })
                            RadioList(listOf(RadioOption("a", "First option"), RadioOption("b", "Second option")),
                                selected.value, { selected.value = it })
                        }
                    }
                }
            }
        }
        rule.onNodeWithContentDescription(label).assertIsOff().performClick().assertIsOn()
        val layouts = mutableListOf<TextLayoutResult>()
        rule.onNodeWithText(label).performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertTrue(layouts.isNotEmpty())
        assertFalse(layouts.single().hasVisualOverflow)
        rule.onNodeWithText("Second option").performClick().assertIsSelected()
        assertTrue(checked.value)
        capture("settings-large-text")
    }

    @Test fun chatAndOnboardingInBothAppearances() {
        val dark = mutableStateOf(false)
        val onboarding = mutableStateOf(false)
        rule.setContent {
            LingXiTheme(darkTheme = dark.value) {
                Surface(Modifier.fillMaxSize()) {
                    if (onboarding.value) SetupWizardOverlay(visible = true, onFinish = { onboarding.value = false })
                    else ChatScreen(state = ChatState(session = SessionRef("native-audit", "Conversation"), messages = listOf(
                            com.lingxi.code.model.Message(com.lingxi.code.model.Role.User, "Help me review the project and plan the next steps."),
                            com.lingxi.code.model.Message(com.lingxi.code.model.Role.Ai,
                                "## Project review\nI’ll check the current implementation, verify the important flows, and summarize the next steps.\n\n- Review the main screens\n- Check light and dark appearance\n- Verify accessibility and keyboard behavior")),
                        model = EngineModelCatalog.pending), onSend = {}, onNewChat = {}, onSelectModel = {}, isDark = dark.value)
                }
            }
        }
        for (night in listOf(false, true)) {
            rule.runOnIdle { dark.value = night; onboarding.value = false }
            capture("chat-${if (night) "dark" else "light"}")
            rule.runOnIdle { onboarding.value = true }
            rule.onNodeWithText(context.getString(R.string.onboarding_welcome_title)).assertIsDisplayed()
            rule.onNode(hasSetTextAction()).assertDoesNotExist()
            rule.onNodeWithContentDescription(context.getString(R.string.onboarding_back)).assertDoesNotExist()
            capture("onboarding-${if (night) "dark" else "light"}")
            rule.onNodeWithText(context.getString(R.string.onboarding_cta_finish)).performClick()
            rule.runOnIdle { assertFalse(onboarding.value) }
        }
    }
    @Test fun primaryPagesInBothAppearances() {
        val dark = mutableStateOf(false)
        val apps = mutableStateOf(false)
        val localApps = com.lingxi.code.apps.UnifiedLocalApps.get(context)
        rule.setContent {
            LingXiTheme(darkTheme = dark.value) {
                Surface(Modifier.fillMaxSize()) {
                    if (apps.value) com.lingxi.code.apps.UnifiedAppsPage(localApps, {}, {}, {}, { _, _, _ -> }, {})
                    else com.lingxi.code.drawer.SessionHomePage(
                        SessionMode.Code, com.lingxi.code.drawer.rememberSessionListState(), com.lingxi.code.model.EngineSessionState(), emptyList(), null, null, null,
                        com.lingxi.code.drawer.SessionHomeActions({}, {}, {}, {}, {}, { _, _ -> }, {}, {}, {}))
                }
            }
        }
        for (night in listOf(false, true)) {
            rule.runOnIdle { dark.value = night; apps.value = false }
            capture("code-${if (night) "dark" else "light"}")
            rule.runOnIdle { apps.value = true }
            capture("apps-${if (night) "dark" else "light"}")
        }
    }

    @Test fun newChatEmptyStateFitsShortViewport() {
        val draft = mutableStateOf("")
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                Surface(Modifier.fillMaxWidth().height(460.dp)) {
                    ChatScreen(state = ChatState(session = SessionRef("new", "New conversation"), isNew = true, messages = emptyList(),
                        model = EngineModelCatalog.pending), onSend = {}, onNewChat = {}, onSelectModel = {},
                        isDark = false, draft = draft.value, onDraftChange = { draft.value = it })
                }
            }
        }
        val title = rule.onNodeWithText(context.getString(R.string.chat_start_new_conversation))
        title.assertIsDisplayed()
        val input = rule.onNode(hasSetTextAction())
        assertTrue(title.getUnclippedBoundsInRoot().bottom <= input.getUnclippedBoundsInRoot().top)
        input.performTextInput("Draft remains editable")
        input.assertTextContains("Draft remains editable")
        capture("chat-short-viewport")
    }

}
