package com.lingxi.code.runtimeintegration

import com.lingxi.code.bindings.android.AndroidLaunchModeFfi
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.PermissionKindDto
import com.lingxi.code.bindings.client.PermissionRequest
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeEngineLaunchScenarioTest {
    private fun permission() = PermissionRequest(
        requestId = 17uL,
        kind = PermissionKindDto.ToolUseConfirm(
            toolName = "Bash",
            toolInputJson = "{}",
            defaultAllow = false,
        ),
        worker = null,
        owner = null,
        suppressAlwaysAllowRule = false,
    )

    @Test
    fun interactivePreservesTheOwnedListenerAndPermissionSink() = runBlocking {
        val event = ClientEvent.SessionEnded
        val permission = permission()
        var receivedEvent: ClientEvent? = null
        var receivedPermission: PermissionRequest? = null
        val callbacks = NativeEngineCallbacks(
            onEvent = { receivedEvent = it },
            onPermission = { receivedPermission = it },
        )
        val policy = nativeEngineLaunchPolicy(NativeEngineScenario.Interactive(callbacks))

        assertEquals(AndroidLaunchModeFfi.INTERACTIVE, policy.launchMode)
        assertFalse(policy.appAgentHost)
        assertSame(callbacks, policy.callbacks)
        val listener = policy.callbacks.eventListener()
        listener.onEvent(event)
        policy.callbacks.permissionSink().onRequest(permission)
        assertSame(event, receivedEvent)
        assertSame(permission, receivedPermission)
    }

    @Test
    fun scheduledAndLocalAppLaunchesKeepTheirDistinctPermissionPolicies() = runBlocking {
        val scheduled = nativeEngineLaunchPolicy(NativeEngineScenario.ScheduledHeadless)
        assertEquals(AndroidLaunchModeFfi.SCHEDULED_HEADLESS, scheduled.launchMode)
        assertFalse(scheduled.appAgentHost)

        val localApp = nativeEngineLaunchPolicy(NativeEngineScenario.LocalAppAgent)
        assertEquals(AndroidLaunchModeFfi.INTERACTIVE, localApp.launchMode)
        assertTrue(localApp.appAgentHost)

        // Neither path has an interactive event or permission consumer. These
        // callbacks must be harmless even when the Android Log stub is absent.
        for (policy in listOf(scheduled, localApp)) {
            policy.callbacks.eventListener().onEvent(ClientEvent.SessionEnded)
            policy.callbacks.permissionSink().onRequest(permission())
        }
    }
}
