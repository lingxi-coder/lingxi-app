package com.lingxi.code.settings

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.test.platform.app.InstrumentationRegistry
import android.graphics.Bitmap
import java.io.File
import com.lingxi.code.R
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.conversation.ConversationSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DesktopSettingsUiTest {
    @get:Rule val rule = createComposeRule()
    private fun label(id: Int) = InstrumentationRegistry.getInstrumentation().targetContext.getString(id)

    @Test fun sessionPlanToggleSendsOnlyPlanCommandsAndWaitsForConfirmation() {
        val active = mutableStateOf(false)
        val enabled = mutableStateOf(true)
        val commands = mutableListOf<ClientCommand>()
        val source = object : ConversationSource {
            override suspend fun submitClientCommand(command: ClientCommand) {
                commands.add(command)
            }
        }
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                SessionPlanControl(source, active.value, enabled.value)
            }
        }
        val toggle = rule.onNodeWithTag("chat.plan")
        toggle.assertIsOff().performClick()
        toggle.assertIsOff()
        rule.runOnIdle {
            assertEquals(listOf(ClientCommand.SetPlanMode(enabled = true)), commands)
            active.value = true
            enabled.value = false
        }
        toggle.assertIsOn().assertIsNotEnabled()
        rule.runOnIdle { enabled.value = true }
        toggle.assertIsEnabled().performClick()
        rule.runOnIdle {
            assertEquals(listOf(ClientCommand.SetPlanMode(enabled = true), ClientCommand.SetPlanMode(enabled = false)), commands)
        }
    }

    @Test fun pendingChangesRequireSavedDraftsBeforeReconnect() {
        val registry = SettingsDraftRegistry()
        var reconnects = 0
        val saving = mutableStateOf(false)
        rule.setContent {
            LingXiTheme(darkTheme = false) {
                androidx.compose.runtime.CompositionLocalProvider(LocalSettingsDraftRegistry provides registry) {
                    SettingsConnectionBanner(SettingsEngineBridge.State(connected = true, requiresReconnect = true, savingSettings = saving.value)) { reconnects++ }
                }
            }
        }
        val apply = rule.onNodeWithText(label(R.string.settings_parity_apply_saved))
        rule.runOnIdle { registry.set("provider", true) }
        apply.assertIsNotEnabled()
        rule.onNodeWithText(label(R.string.settings_parity_draft_reconnect_blocked)).assertIsDisplayed()
        rule.runOnIdle { registry.remove("provider"); saving.value = true }
        apply.assertIsNotEnabled()
        rule.runOnIdle { saving.value = false }
        apply.assertIsEnabled().performClick()
        rule.runOnIdle { assertEquals(1, reconnects) }
    }

    @Test fun captureNavigationLightAndDark() {
        val dark = mutableStateOf(false)
        rule.setContent { LingXiTheme(darkTheme = dark.value) { Column(Modifier.verticalScroll(rememberScrollState())) { DesktopSettingsNavigation(onNavigate = {}) } } }
        for (mode in listOf(false,true)) {
            rule.runOnIdle { dark.value = mode }
            rule.waitForIdle()
            val context = InstrumentationRegistry.getInstrumentation().targetContext
            val file = File(context.getExternalFilesDir("parity-screenshots"), "android-settings-${if(mode) "dark" else "light"}.png")
            file.outputStream().use { rule.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG,100,it) }
        }
    }

    @Test fun discordSearchKeepsTheConnectionSelectedAndCanBeCleared() {
        val selected = mutableStateOf(SettingsRoutes.GENERAL)
        val dark = mutableStateOf(false)
        rule.setContent {
            LingXiTheme(darkTheme = dark.value) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    DesktopSettingsNavigation(onNavigate = { selected.value = it }, selected = selected.value)
                }
            }
        }
        rule.onNode(hasSetTextAction()).performTextInput("Discord")
        rule.onNodeWithText(label(R.string.settings_appearance)).assertDoesNotExist()
        val connect = rule.onNodeWithText(label(R.string.settings_group_connect))
        connect.performScrollTo().assertIsNotSelected().performClick().assertIsSelected()
        rule.runOnIdle {
            assertEquals(SettingsRoutes.CONNECT, selected.value)
            dark.value = true
        }
        connect.assertIsSelected()
        rule.onNodeWithContentDescription(label(R.string.drawer_clear_search_a11y)).performScrollTo().performClick()
        rule.onNodeWithText(label(R.string.settings_appearance)).assertExists()
        connect.assertIsSelected()
    }

    @Test fun searchFindsProviderRoutingAndNavigates() {
        var destination = ""
        lateinit var focusManager: androidx.compose.ui.focus.FocusManager
        var keyboard: androidx.compose.ui.platform.SoftwareKeyboardController? = null
        rule.setContent { LingXiTheme(darkTheme = false) {
            focusManager = androidx.compose.ui.platform.LocalFocusManager.current
            keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
            Column(Modifier.verticalScroll(rememberScrollState())) { DesktopSettingsNavigation(onNavigate = { destination = it }) }
        } }
        rule.onNodeWithText(label(R.string.settings_parity_search)).performTextInput("routing")
        // Search navigation is independent of the IME; release its viewport before checking the result.
        rule.runOnIdle { focusManager.clearFocus(); keyboard?.hide() }
        val result = rule.onNodeWithText(label(R.string.settings_parity_custom_providers))
        result.performScrollTo()
        try {
            rule.waitUntil(5_000) { result.isDisplayed() }
        } catch (failure: Throwable) {
            rule.onRoot().printToLog("SettingsSearchFailure")
            val context = InstrumentationRegistry.getInstrumentation().targetContext
            val file = File(context.getExternalFilesDir("parity-screenshots"), "android-settings-search-failure.png")
            file.outputStream().use { rule.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it) }
            throw failure
        }
        result.assertIsDisplayed().performClick()
        assertEquals(SettingsRoutes.CUSTOM_PROVIDERS,destination)
        rule.onNodeWithText(label(R.string.settings_appearance)).assertDoesNotExist()
    }
    @Test fun disconnectedSettingsExplainRequiredConnection() {
        rule.setContent { LingXiTheme(darkTheme = true) { EngineSettingsPage(SettingsRoutes.CUSTOM_PROVIDERS,SettingsEngineBridge()) } }
        rule.onNodeWithText(label(R.string.settings_parity_disconnected)).assertIsDisplayed()
    }

    @Test fun skillCatalogSelectionSendsExactUtf16IdentityForGetDocument() {
        val catalogJson = """{"entries":[{"id":"\uD800","name":"Lone unit","source":"user"},{"id":"\uFFFD","name":"Replacement","source":"user"}],"trash":[]}"""
        val entries = JSONObject(catalogJson).getJSONArray("entries")
        val loneId = entries.getJSONObject(0).getString("id")
        val replacementId = entries.getJSONObject(1).getString("id")
        assertEquals(listOf(0xD800), loneId.map { it.code })
        assertEquals(listOf(0xFFFD), replacementId.map { it.code })

        val commands = Channel<ClientCommand>(Channel.UNLIMITED)
        val source = object : ConversationSource {
            override val clientEvents = MutableSharedFlow<ClientEvent>()
            override suspend fun submitClientCommand(command: ClientCommand) {
                commands.send(command)
            }
        }
        val bridge = SettingsEngineBridge()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val binding = scope.launch { bridge.bind(source) }
        try {
            // Binding requests the provider catalog and the settings/model listings
            // before SkillManager can request its own catalog.
            runBlocking {
                withTimeout(5_000) {
                    assertTrue(commands.receive() is ClientCommand.RefreshProviderCatalog)
                    assertTrue(commands.receive() is ClientCommand.RefreshListings)
                }
            }
            bridge.accept(ClientEvent.SkillCatalog(catalogJson))
            rule.setContent {
                LingXiTheme(darkTheme = false) {
                    Column(Modifier.verticalScroll(rememberScrollState())) { SkillManager(bridge) }
                }
            }
            rule.waitForIdle()
            val catalogRequest = runBlocking { withTimeout(5_000) { commands.receive() } }
            assertTrue(catalogRequest is ClientCommand.SkillAdmin)
            assertEquals("get_catalog", (catalogRequest as ClientCommand.SkillAdmin).command.action)

            rule.onNodeWithText("Lone unit · ${label(R.string.settings_parity_user_layer)}").performScrollTo().performClick()
            val loneRequest = runBlocking { withTimeout(5_000) { commands.receive() } }
            assertTrue(loneRequest is ClientCommand.SkillAdmin)
            val loneAdmin = loneRequest as ClientCommand.SkillAdmin
            assertEquals("get_document", loneAdmin.command.action)
            val loneTarget = loneAdmin.command.target
            assertEquals(listOf(0xD800.toUShort()), loneTarget?.codeUnits)

            rule.onNodeWithText("Replacement · ${label(R.string.settings_parity_user_layer)}").performScrollTo().performClick()
            val replacementRequest = runBlocking { withTimeout(5_000) { commands.receive() } }
            assertTrue(replacementRequest is ClientCommand.SkillAdmin)
            val replacementAdmin = replacementRequest as ClientCommand.SkillAdmin
            assertEquals("get_document", replacementAdmin.command.action)
            val replacementTarget = replacementAdmin.command.target
            assertEquals(listOf(0xFFFD.toUShort()), replacementTarget?.codeUnits)
            assertNotEquals(loneTarget?.codeUnits, replacementTarget?.codeUnits)
        } finally {
            binding.cancel()
            scope.cancel()
            commands.close()
        }
    }
    @Test fun toolSwitchEditsDraftAndCanInherit() {
        val draft = mutableStateOf("false")
        rule.setContent { LingXiTheme(darkTheme = false) { TypedSettingField("alwaysThinkingEnabled",draft.value,{draft.value=it},false,emptyList()) } }
        rule.onNode(isToggleable()).performClick()
        rule.runOnIdle { assertEquals("true",draft.value) }
        rule.onNodeWithText(label(R.string.settings_parity_inherit)).performClick()
        rule.runOnIdle { assertEquals("null",draft.value) }
    }
    @Test fun managedToolSwitchIsDisabled() {
        rule.setContent { LingXiTheme(darkTheme = true) { TypedSettingField("alwaysThinkingEnabled","true",{},true,emptyList()) } }
        rule.onNode(isToggleable()).assertIsNotEnabled()
    }
}
