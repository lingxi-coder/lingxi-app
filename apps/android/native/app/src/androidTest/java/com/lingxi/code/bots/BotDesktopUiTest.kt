package com.lingxi.code.bots

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lingxi.code.bindings.android.BotDesktopGrantInterface
import com.lingxi.code.bindings.android.BotDesktopStateFfi
import com.lingxi.code.bindings.android.RemoteHostFfi
import com.lingxi.code.testing.finishComposeFixture
import com.lingxi.code.theme.LingXiTheme
import kotlinx.coroutines.channels.Channel
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class BotDesktopUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    @After fun finish() = finishComposeFixture(compose.activity)

    @Test fun grantPairReviewStartStopAndRevokeUseOnlyTheSelectedComputer() {
        val host = RemoteHostFfi("target", "Studio", "darwin", "1", true, 0u, true)
        val prefix = "bots.device.target."
        val events = mutableListOf<String>()
        val states = Channel<BotDesktopStateFfi>(Channel.UNLIMITED)
        val ready = BotDesktopStateFfi(3u, null, "Mac Bot", 0u, "ready", false, true, 0u, true, false, false)
        val active = ready.copy(change = 4u, seq = 1u, canStart = false, canStop = true, phase = "working")
        var latest = ready
        val grant = object : BotDesktopGrantInterface {
            override suspend fun nextState(after: ULong) = states.receive()
            override fun revoke() { if (events.lastOrNull() != "revoke") events += "revoke" }
            override suspend fun startTask(botId: String, hostId: String, change: ULong, task: String, observeOnly: Boolean): Boolean {
                events += "$botId $hostId $task $observeOnly"
                latest = active.copy(change = change + 1u, seq = latest.seq + 1u, observeOnly = observeOnly)
                states.send(latest)
                return true
            }
            override suspend fun stopTask(botId: String, hostId: String, seq: ULong): Boolean {
                events += "stop $seq"
                latest = latest.copy(change = latest.change + 1u, phase = "stopping", canStop = false)
                states.send(latest)
                return true
            }
        }
        compose.setContent {
            LingXiTheme {
                BotDesktopPanel("writer", "Writer", { true },
                    { listOf(host, host.copy(hostId = "offline", online = false), host.copy(hostId = "linux", platform = "linux")) },
                    { events += "grant ${it.hostId}"; grant })
            }
        }
        fun tap(key: String) = compose.onNodeWithTag(prefix + key).performScrollTo().performClick()
        compose.onNodeWithTag("bots.device.offline.grant").assertDoesNotExist()
        compose.onNodeWithTag("bots.device.linux.grant").assertDoesNotExist()
        tap("grant")
        compose.runOnIdle { assertTrue(events.isEmpty()) }
        compose.onNodeWithTag(prefix + "allow").performClick()
        states.trySend(ready.copy(change = 2u, phase = "pairing", code = "042123", canStart = false))
        compose.onNodeWithTag(prefix + "code").assertTextEquals("042123")
        compose.onNodeWithTag(prefix + "start").assertDoesNotExist()
        states.trySend(ready)
        compose.onNodeWithTag(prefix + "start").assertIsNotEnabled()
        compose.onNodeWithTag(prefix + "task").performScrollTo().performTextInput("Inspect")
        tap("start")
        compose.runOnIdle { assertEquals(listOf("grant target"), events) }
        compose.onNodeWithTag(prefix + "send").performClick()
        tap("stop")
        compose.onNodeWithTag(prefix + "start").assertDoesNotExist()
        states.trySend(ready.copy(change = 6u, phase = "stopped", seq = 1u))
        compose.onNodeWithTag(prefix + "observe").assertIsSelected()
        tap("confirm")
        compose.onNodeWithTag(prefix + "confirm").assertIsSelected()
        compose.onNodeWithTag(prefix + "task").performScrollTo().performTextInput("Update")
        tap("start")
        compose.onNodeWithTag(prefix + "send").performClick()
        compose.onNodeWithTag(prefix + "runningMode").assertTextEquals(
            compose.activity.getString(com.lingxi.code.R.string.bot_desktop_confirm_actions))
        tap("stop")
        compose.runOnIdle {
            latest = latest.copy(change = 9u, phase = "unconfirmed", canStop = true)
            states.trySend(latest)
        }
        compose.onNodeWithTag(prefix + "start").assertDoesNotExist()
        tap("stop")
        states.trySend(ready.copy(change = 11u, phase = "stopped", seq = 2u, observeOnly = false))
        compose.onNodeWithTag(prefix + "observe").assertIsSelected()
        tap("revoke")
        compose.runOnIdle {
            assertEquals(listOf("grant target", "writer target Inspect true", "stop 1",
                "writer target Update false", "stop 2", "stop 2", "revoke"), events)
        }
    }
}
