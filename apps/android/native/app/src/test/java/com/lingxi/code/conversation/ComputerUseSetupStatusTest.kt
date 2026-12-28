package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.computerUseSetupStatus
import com.lingxi.code.shouldReshowComputerUseSetup
import com.lingxi.code.shouldShowComputerUseSetup
import com.lingxi.code.computeruse.ComputerUseGrant
import com.lingxi.code.computeruse.ComputerUseSessionState
import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.computeruse.ComputerUseUiState
import com.lingxi.code.computeruse.SYSTEM_UI_PACKAGE
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerUseSetupStatusTest {
    @Test
    fun missingImageRouteShowsActionableHeadlineEvenForModelIdsContaining401() {
        val prefix = "api call failed: media delegation unavailable: "
        assertEquals(ChatErrorKind.IMAGE_INPUT,
            classifyError(prefix + "model 'model-401' cannot accept images and no vision delegate is configured"))
        assertEquals(ChatErrorKind.IMAGE_INPUT, classifyError(prefix + "vision delegation is disabled"))
        assertEquals(ChatErrorKind.AUTH, classifyError("HTTP 401"))
        assertEquals(ChatErrorKind.GENERIC, classifyError(prefix + "other cause"))
    }

    @Test
    fun reportsOnlyMissingSetupSteps() {
        val status = ComputerUseSetupStatus(
            accessibilityEnabled = true,
            appAuthorized = false,
            sessionActive = false,
        )

        assertFalse(status.ready)
        assertEquals("授权目标应用、启动控制会话", status.missingSteps())
    }

    @Test
    fun allRequirementsReadyHidesSetupPrompt() {
        val status = ComputerUseSetupStatus(
            accessibilityEnabled = true,
            appAuthorized = true,
            sessionActive = true,
        )

        assertTrue(status.ready)
        assertEquals("", status.missingSteps())
    }

    @Test
    fun startingSessionWithBrowserGrantWaitsUntilTheHostIsActive() {
        val status = computerUseSetupStatus(
            state = ComputerUseUiState(
                serviceEnabled = true,
                sessionState = ComputerUseSessionState.Starting,
                grants = listOf(
                    ComputerUseGrant(
                        packageName = "com.android.browser",
                        label = "浏览器",
                        tier = ComputerUseTier.Full,
                    ),
                ),
            ),
            browserPackages = setOf("com.android.browser"),
        )

        assertFalse(status.ready)
        assertFalse(status.sessionActive)
        assertTrue(status.sessionStarting)
        assertEquals("启动中", status.missingSteps())
    }

    @Test
    fun savedBrowserSelectionOnlyLeavesSessionStartMissing() {
        val status = computerUseSetupStatus(
            state = ComputerUseUiState(serviceEnabled = true),
            configuredPackages = mapOf("com.android.browser" to ComputerUseTier.Full),
            requestedPackages = mapOf("com.android.browser" to ComputerUseTier.Full),
            browserPackages = setOf("com.android.browser"),
        )

        assertFalse(status.ready)
        assertEquals("启动控制会话", status.missingSteps())
    }

    @Test
    fun nonBrowserSelectionStillRequiresAuthorizationForASpecificBrowser() {
        val status = computerUseSetupStatus(
            state = ComputerUseUiState(serviceEnabled = true),
            configuredPackages = mapOf("com.miui.gallery" to ComputerUseTier.Full),
            requestedPackages = mapOf("org.example.browser" to ComputerUseTier.Full),
            browserPackages = setOf("org.example.browser"),
        )

        assertFalse(status.ready)
        assertEquals("授权浏览器、启动控制会话", status.missingSteps())
    }

    @Test
    fun savedBrowserChoicesCannotReplaceAnActiveSessionsRealGrants() {
        val status = computerUseSetupStatus(
            state = ComputerUseUiState(
                serviceEnabled = true,
                sessionState = ComputerUseSessionState.Active,
                grants = listOf(ComputerUseGrant("org.example.editor", "Editor", ComputerUseTier.Full)),
            ),
            configuredPackages = mapOf("org.example.browser" to ComputerUseTier.Full),
            requestedPackages = mapOf("org.example.browser" to ComputerUseTier.Full),
            browserPackages = setOf("org.example.browser"),
        )
        assertTrue(status.sessionActive)
        assertFalse(status.appAuthorized)
        assertFalse(status.ready)
        assertEquals("授权浏览器", status.missingSteps())
    }

    @Test
    fun anActiveNativeAppDoesNotRequireAnUnrelatedBrowser() {
        val state = ComputerUseUiState(
            serviceEnabled = true,
            sessionState = ComputerUseSessionState.Active,
            grants = listOf(ComputerUseGrant("org.example.editor", "Editor", ComputerUseTier.Click)),
        )
        assertTrue(computerUseSetupStatus(state).ready)
        val active = computerUseSetupStatus(state,
            requestedPackages = mapOf("org.example.editor" to ComputerUseTier.Read))
        assertTrue(active.ready)
        val missing = computerUseSetupStatus(state,
            requestedPackages = mapOf("org.example.reader" to ComputerUseTier.Read))
        assertEquals("授权目标应用", missing.missingSteps())
        val insufficient = computerUseSetupStatus(state,
            requestedPackages = mapOf("org.example.editor" to ComputerUseTier.Full))
        assertFalse(insufficient.ready)
        assertEquals("调整目标应用权限", insufficient.missingSteps())
    }

    @Test
    fun anotherBrowserCannotSatisfyAnExplicitBrowserRequest() {
        val status = computerUseSetupStatus(
            state = ComputerUseUiState(
                serviceEnabled = true,
                sessionState = ComputerUseSessionState.AwaitingApproval,
                grants = listOf(ComputerUseGrant("org.browser.one", "One", ComputerUseTier.Full)),
            ),
            requestedPackages = mapOf("org.browser.two" to ComputerUseTier.Full),
            browserPackages = setOf("org.browser.one", "org.browser.two"),
        )
        assertFalse(status.ready)
        assertEquals("授权浏览器", status.missingSteps())
    }

    @Test
    fun targetsAreLimitedToExplicitPackageRequests() {
        assertEquals(
            mapOf("org.editor" to ComputerUseTier.Click, "org.reader" to ComputerUseTier.Click),
            computerUseTargets("android_use",
                """{"action":"request_access","apps":["org.editor","org.reader",null],"tier":"click"}"""),
        )
        assertEquals(
            mapOf("org.editor" to ComputerUseTier.Full),
            computerUseTargets("android_use",
                """{"action":"batch","actions":[{"action":"open_app","package_name":"org.editor"},{"action":"tap","x":2,"y":4}]}"""),
        )
        val otherTool = """{"action":"open_app","package_name":"org.editor"}"""
        assertTrue(computerUseTargets("Read", otherTool).isEmpty())
        assertTrue(computerUseTargets("android_use", "invalid").isEmpty())
    }

    @Test
    fun systemUiAccessIsIndependentOfAppListAndHonorsTheRequestedTier() {
        val read = computerUseTargets("android_use",
            """{"action":"request_access","include_system_ui":true}""")
        val click = computerUseTargets("android_use",
            """{"action":"request_access","include_system_ui":true,"apps":[],"tier":"click"}""")
        assertEquals(mapOf(SYSTEM_UI_PACKAGE to ComputerUseTier.Read), read)
        assertEquals(mapOf(SYSTEM_UI_PACKAGE to ComputerUseTier.Click), click)
        assertTrue(computerUseTargets("android_use",
            """{"action":"request_access","include_system_ui":false}""").isEmpty())
        val ordinary = ComputerUseUiState(
            serviceEnabled = true,
            sessionState = ComputerUseSessionState.Active,
            grants = listOf(ComputerUseGrant("org.editor", "Editor", ComputerUseTier.Full)),
        )
        assertFalse(computerUseSetupStatus(ordinary, requestedPackages = read).ready)
        val withSystem = ordinary.copy(grants = ordinary.grants +
            ComputerUseGrant(SYSTEM_UI_PACKAGE, "Home", ComputerUseTier.Read, systemUi = true))
        assertTrue(computerUseSetupStatus(withSystem, requestedPackages = read).ready)
        assertTrue(computerUseSetupStatus(withSystem, requestedPackages = click).tierInsufficient)
    }

    @Test
    fun globalKeysAndBatchesNeedFullSystemAccessButOrdinaryKeysDoNot() {
        for (key in listOf("home", "recents", "notifications", "quick_settings")) {
            val input = """{"action":"key","key":"$key"}"""
            assertEquals(mapOf(SYSTEM_UI_PACKAGE to ComputerUseTier.Full), computerUseTargets("android_use", input))
            val batch = """{"action":"batch","actions":[{"action":"open_app","package_name":"org.editor"},$input]}"""
            assertEquals(mapOf("org.editor" to ComputerUseTier.Full, SYSTEM_UI_PACKAGE to ComputerUseTier.Full),
                computerUseTargets("android_use", batch))
        }
        for (key in listOf("back", "enter", "up", "down", "left", "right")) {
            assertTrue(computerUseTargets("android_use", """{"action":"key","key":"$key"}""").isEmpty())
        }
    }

    @Test
    fun nativeToolRequestKeepsTargetThroughResultUntilNextCall() {
        val viewModel = ChatViewModel()
        val started = ClientEvent.ToolUseStarted(
            id = "open", tool = "android_use",
            inputJson = """{"action":"open_app","package_name":"org.editor"}""",
            header = currentToolHeaderFixture(),
        )
        viewModel.reduce(checkNotNull(clientEventToReply(started)))
        viewModel.reduce(ReplyEvent.ToolActivity("Running", id = "open", tool = "android_use"))
        viewModel.reduce(ReplyEvent.ToolActivity("Failed", id = "open", tool = "android_use", status = AgentToolStatus.Failed))
        assertEquals(mapOf("org.editor" to ComputerUseTier.Full), viewModel.state.value.computerUseTargets)
        viewModel.reduce(ReplyEvent.ToolActivity("Status", id = "status", tool = "android_use"))
        assertTrue(viewModel.state.value.computerUseTargets.isEmpty())
    }

    @Test
    fun androidUseToolActivityCreatesAStableReshowKey() {
        val viewModel = ChatViewModel()

        viewModel.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 android_use…",
                id = "tool-7",
                tool = "android_use",
            ),
        )

        assertEquals("0:tool-7", viewModel.state.value.computerUseRequestKey)
    }

    @Test
    fun unrelatedToolDoesNotReplaceTheComputerUseReshowKey() {
        val viewModel = ChatViewModel()
        viewModel.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 android_use…",
                id = "tool-7",
                tool = "android_use",
            ),
        )

        viewModel.reduce(
            ReplyEvent.ToolActivity(
                label = "调用工具 Read…",
                id = "tool-8",
                tool = "Read",
            ),
        )

        assertEquals("0:tool-7", viewModel.state.value.computerUseRequestKey)
    }

    @Test
    fun dismissalStaysHiddenUntilANewAndroidUseRequestNeedsSetup() {
        val unavailable = ComputerUseSetupStatus(
            accessibilityEnabled = false,
            appAuthorized = false,
            sessionActive = false,
        )

        assertFalse(shouldShowComputerUseSetup(unavailable, dismissed = true))
        assertFalse(shouldReshowComputerUseSetup(unavailable, requestKey = null, handledRequestKey = null))
        assertTrue(
            shouldReshowComputerUseSetup(
                readiness = unavailable,
                requestKey = "42:tool-8",
                handledRequestKey = "42:tool-7",
            ),
        )
        assertFalse(
            shouldReshowComputerUseSetup(
                readiness = unavailable,
                requestKey = "42:tool-7",
                handledRequestKey = "42:tool-7",
            ),
        )
    }

    @Test
    fun configuredComputerUseNeverShowsOrReshowsSetup() {
        val ready = ComputerUseSetupStatus(
            accessibilityEnabled = true,
            appAuthorized = true,
            sessionActive = true,
        )

        assertFalse(shouldShowComputerUseSetup(ready, dismissed = false))
        assertFalse(
            shouldReshowComputerUseSetup(
                readiness = ready,
                requestKey = "42:tool-8",
                handledRequestKey = null,
            ),
        )
    }
}
