package com.lingxi.code.settings

import android.graphics.Bitmap
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.bindings.client.ProviderModelCatalogEntryDto
import com.lingxi.code.model.ProviderKind
import com.lingxi.code.theme.LingXiTheme
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ProviderSetupUiTest {
    @get:Rule val rule = createComposeRule()
    private fun text(id: Int) = InstrumentationRegistry.getInstrumentation().targetContext.getString(id)

    private fun store() = SettingsStore().apply {
        setLlmCatalogEntries(ProviderKind.Llm.presets.filter { it.id != "custom" }.map {
            ProviderModelCatalogEntryDto(if (it.id == "google") "gemini" else it.id, null, it.name, emptyList(), null, null)
        } + ProviderModelCatalogEntryDto("openai-chatgpt", null, "ChatGPT", emptyList(), null, null))
    }

    private fun show(dark: Boolean = false, fontScale: Float = 1f, content: @androidx.compose.runtime.Composable () -> Unit) {
        rule.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                LingXiTheme(darkTheme = dark) {
                    Surface(color = LingXiTheme.palette.groupedBackground) {
                        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) { content() }
                    }
                }
            }
        }
    }

    @Test fun pickingAServiceSavesNothingAndSearchKeepsTheCustomEntry() {
        val store = store()
        var picked = ""
        show {
            val state by store.state.collectAsState()
            ProviderPickerPage(ProviderKind.Llm, state, store, onPicked = {}, onSetup = { picked = it })
        }
        capture("picker-light")
        rule.onNodeWithTag("provider.setup.search").performTextInput("deepseek")
        rule.onNodeWithTag("provider.preset.anthropic").assertDoesNotExist()
        rule.onNodeWithTag("provider.preset.custom").assertExists()
        rule.onNodeWithTag("provider.preset.deepseek").performClick()
        rule.runOnIdle { assertEquals("deepseek", picked); assertTrue(store.state.value.llmProviders.isEmpty()) }
    }

    @Test fun presetNeedsOnlyAKey() {
        val store = store()
        show {
            val state by store.state.collectAsState()
            ProviderSetupPage("deepseek", state, store, onReloadEngine = { true }, onDone = {})
        }
        rule.onNodeWithTag("provider.setup.url").assertDoesNotExist()
        rule.onNodeWithTag("provider.setup.submit").assertIsNotEnabled()
        capture("preset-light")
        rule.onNodeWithTag("provider.setup.api-key").performTextInput("sk-draft")
        rule.onNodeWithTag("provider.setup.submit").performScrollTo().assertIsEnabled().performClick()
        // Without an engine the attempt fails, the page recovers and nothing is saved.
        rule.onNodeWithText("Engine unavailable").assertIsDisplayed()
        rule.runOnIdle { assertTrue(store.state.value.llmProviders.isEmpty()) }
        rule.onNodeWithText(text(android.R.string.ok)).performClick()
        rule.onNodeWithTag("provider.setup.submit").assertIsEnabled()
    }

    @Test fun customEndpointAsksForAddressModelAndKey() {
        val store = store()
        show(dark = true) {
            val state by store.state.collectAsState()
            ProviderSetupPage("custom", state, store, onReloadEngine = { false }, onDone = {})
        }
        rule.onNodeWithTag("provider.setup.url").performTextInput("https://llm.example.com/v1")
        rule.onNodeWithTag("provider.setup.model-id").performTextInput("my-model")
        rule.onNodeWithTag("provider.setup.submit").assertIsNotEnabled()
        rule.onNodeWithTag("provider.setup.api-key").performTextInput("sk-draft")
        rule.onNodeWithTag("provider.setup.submit").assertIsEnabled()
        capture("custom-dark")
    }

    @Test fun chatGptSignsInWithoutAKey() {
        val store = store()
        show {
            val state by store.state.collectAsState()
            ProviderSetupPage("openai-chatgpt", state, store, onReloadEngine = { true }, onDone = {})
        }
        rule.onNodeWithTag("provider.setup.api-key").assertDoesNotExist()
        rule.onNodeWithText(text(R.string.provider_setup_sign_in)).assertIsEnabled()
        capture("chatgpt-light")
    }

    @Test fun largeTypeKeepsTheKeyAndSubmitReachable() {
        val store = store()
        show(fontScale = 2f) {
            val state by store.state.collectAsState()
            ProviderSetupPage("deepseek", state, store, onReloadEngine = { true }, onDone = {})
        }
        rule.onNodeWithTag("provider.setup.submit").performScrollTo().assertIsDisplayed()
        capture("preset-large")
    }

    private fun capture(name: String) {
        rule.waitForIdle()
        val file = File(InstrumentationRegistry.getInstrumentation().targetContext.getExternalFilesDir("model-ui"), "setup-$name.png")
        rule.onAllNodes(isRoot()).onLast().captureToImage().asAndroidBitmap().let { bitmap ->
            file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }
}
