package com.lingxi.code.voice

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lingxi.code.R
import com.lingxi.code.settings.VersionedAudioConfiguration
import com.lingxi.code.tabs.SessionHostLayer
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.voice.audio.AudioOwnerKey
import com.lingxi.code.voice.audio.DeviceAudioOperation
import com.lingxi.code.voice.audio.DeviceAudioRoutePolicy
import com.lingxi.code.voice.audio.RealtimeSpeechCallbacks
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class GlobalFlowUiTest {
    @get:Rule val rule = createComposeRule()

    private val service = object : FlowVoiceAudioService {
        override fun configurationSnapshot(): VersionedAudioConfiguration = error("no microphone request")
        override suspend fun perform(owner: AudioOwnerKey, operation: DeviceAudioOperation, routePolicy: DeviceAudioRoutePolicy) =
            error("no audio operation")
        override suspend fun openRealtimeListen(owner: AudioOwnerKey, operation: DeviceAudioOperation.Listen,
            callbacks: RealtimeSpeechCallbacks) = error("no microphone")
    }

    @Test fun setupControlOpensSettingsWithoutRecordingOrSending() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        var settings = 0
        var visible by mutableStateOf(true)
        val controller = FlowVoiceController(service, { false }, { error("no permission dialog") })
        controller.requestOpen(AudioSetupGuidance.Configuration)
        rule.setContent {
            LingXiTheme(false) {
                val host = remember { GlobalFlowHost() }
                if (visible) GlobalFlowPortal(host) {
                    FlowModeOverlay(
                        visible = true, onShowOwner = null, onOpenSettings = { settings++ },
                        foregroundSessionId = "first", canContinue = { true }, ownerLabel = "Code · First",
                        assistantName = "Assistant", inputDialog = false, assistantText = "",
                        onSend = { error("no submission") }, onCancel = {}, controller = controller,
                        onClose = { visible = false },
                    )
                }
                host.RenderGlobalFlow()
            }
        }
        rule.onNodeWithContentDescription(context.getString(R.string.audio_guide_settings)).assertIsDisplayed().performClick()
        rule.runOnIdle {
            assertEquals(1, settings)
            assertEquals(false, controller.hasAudioWork())
        }
        rule.onNodeWithContentDescription(context.getString(R.string.voice_close_flow_mode_a11y)).performClick()
        rule.runOnIdle {
            assertEquals(false, visible)
            controller.dispose()
        }
    }

    @Test fun hiddenConversationKeepsOneControlAndReturnsToOwnerWithoutReopeningTheMic() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        var selected by mutableStateOf(true)
        var visible by mutableStateOf(true)
        var underlyingClicks = 0
        var cancellations = 0
        val controller = FlowVoiceController(service, { false }, { error("no permission dialog") })
        rule.setContent {
            LingXiTheme(false) {
                val host = remember { GlobalFlowHost() }
                Box(Modifier.fillMaxSize()) {
                    SessionHostLayer(active = selected) {
                        if (visible) GlobalFlowPortal(host) {
                            FlowModeOverlay(
                                visible = true,
                                onOpenSettings = { error("unexpected settings") },
                                onShowOwner = if (!selected) ({ selected = true }) else null,
                                foregroundSessionId = "first".takeIf { selected }, canContinue = { selected },
                                ownerLabel = "Project A · First", assistantName = "Assistant", inputDialog = false,
                                assistantText = "", onSend = { error("no submission") }, onCancel = { cancellations++ },
                                controller = controller, onClose = { visible = false },
                            )
                        }
                    }
                    if (!selected) Text("Next tab", Modifier.align(Alignment.Center).clickable { underlyingClicks++ })
                    host.RenderGlobalFlow()
                }
            }
        }
        val close = rule.onNodeWithContentDescription(context.getString(R.string.voice_close_flow_mode_a11y))
        close.assertIsDisplayed()
        rule.runOnIdle { selected = false }
        close.assertIsDisplayed()
        rule.onNodeWithText("Next tab").performTouchInput { click() }
        rule.onNodeWithContentDescription(context.getString(R.string.inbox_open_conversation)).performClick()
        rule.runOnIdle {
            assertEquals(true, selected)
            assertEquals(1, underlyingClicks)
            assertEquals(OrbPhase.Idle, controller.state.value.phase)
            selected = false
        }
        close.performClick()
        close.assertDoesNotExist()
        rule.runOnIdle {
            assertEquals(1, cancellations)
            controller.dispose()
        }
    }
}
