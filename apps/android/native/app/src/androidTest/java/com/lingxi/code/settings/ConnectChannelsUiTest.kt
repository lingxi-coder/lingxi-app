package com.lingxi.code.settings

import android.graphics.Bitmap
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.tabs.SettingsJump
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.Accents
import com.lingxi.code.theme.AppearanceStore
import com.lingxi.code.theme.LingXiTheme
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConnectChannelsUiTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    @After fun closeFixture() = finishComposeFixture(rule.activity)

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val dark = mutableStateOf(false)

    // Only opt in for an isolated emulator with empty account and credential storage.
    private fun capture(name: String) {
        if (InstrumentationRegistry.getArguments().getString("captureConnect") != "true") return
        rule.waitForIdle()
        val bitmap = checkNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
        try {
            File(context.getExternalFilesDir("connect-audit"), "$name.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally {
            bitmap.recycle()
        }
    }

    private fun openPicker(fontScale: Float = 1f) {
        val appearance = AppearanceStore(context)
        rule.setContent {
            val display = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(display.density, fontScale)) {
                LingXiTheme(darkTheme = dark.value) {
                    SettingsHost(appearanceStore = appearance, isDark = dark.value, accentId = Accents.DEFAULT_ID,
                        jump = SettingsJump(id = 1L, route = SettingsRoutes.CONNECT, origin = null))
                }
            }
        }
        rule.waitUntil(15_000) { rule.onAllNodesWithTag("connect.add").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("connect.add").performScrollTo().performClick()
        rule.onNodeWithTag("connect.search").assertIsDisplayed()
        rule.onNodeWithTag("connect.close").assertIsDisplayed()
        rule.onNodeWithTag("connect.back").assertDoesNotExist()
    }

    private fun choose(id: String) {
        rule.onNodeWithTag("connect.choose.$id").performScrollTo().assertIsDisplayed().performClick()
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("connect.save").fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun allChannelEditorsHaveReachableFieldsInBothThemes() {
        val channels = context.assets.open("channels.json").bufferedReader().use { connectChannels(it.readText()) }
        assertEquals(17, channels.size)
        openPicker()
        capture("chooser")
        for (channel in channels) {
            choose(channel.id)
            for (night in listOf(false, true)) {
                rule.runOnIdle { dark.value = night }
                rule.onNodeWithTag("connect.back").assertIsDisplayed()
                rule.onNodeWithTag("connect.close").assertDoesNotExist()
                rule.onNodeWithTag("connect.save").assertIsDisplayed().apply {
                    if (channel.id == "fakechat") assertIsEnabled() else assertIsNotEnabled()
                }
                val name = channel.id + if (night) "-dark" else "-light"
                rule.onNodeWithTag("connect.field." + channel.fields.first()).performScrollTo()
                capture(name)
                for (group in channel.fieldGroups()) {
                    group.label?.let { rule.onNodeWithText(context.getString(it)).performScrollTo().assertIsDisplayed() }
                    for (field in group.fields) {
                        val input = rule.onNodeWithTag("connect.field." + field).performScrollTo().assertIsDisplayed()
                        if (connectSecret(field)) input.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
                    }
                }
                if (channel.fields.size >= 4) capture("$name-end")
            }
            rule.onNodeWithTag("connect.back").performClick()
            rule.onNodeWithTag("connect.choose." + channel.id).assertExists()
            rule.onNodeWithTag("connect.close").assertIsDisplayed()
        }
    }

    @Test fun channelSearchSurvivesBackAndDiscardClearsSensitiveDraft() {
        openPicker(fontScale = 1.4f)
        val search = rule.onNodeWithTag("connect.search")
        search.performTextReplacement("missing-channel")
        rule.onNodeWithText(context.getString(R.string.connect_no_results)).assertIsDisplayed()
        capture("no-results-large")
        rule.onNodeWithTag("connect.clear").performClick()
        search.performTextReplacement("FeiShu")
        choose("feishu")
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        search.assertTextContains("FeiShu")
        search.performTextReplacement("Discord")
        choose("discord")
        capture("discord-large")
        val token = rule.onNodeWithTag("connect.field.BOT_TOKEN")
        token.performScrollTo().performTextInput("test-only")
        rule.onNodeWithTag("connect.back").performClick()
        rule.onNodeWithTag("connect.discard").performClick()
        search.assertTextContains("Discord")
        choose("discord")
        token.performScrollTo().assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText,
            androidx.compose.ui.text.AnnotatedString("")))
    }
}
