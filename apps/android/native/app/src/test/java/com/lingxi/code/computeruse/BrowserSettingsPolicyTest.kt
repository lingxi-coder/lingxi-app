package com.lingxi.code.computeruse

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test

class BrowserSettingsPolicyTest {
    private val browsers = setOf("org.example.browser", "vendor.other.browser")
    private val configuration = ComputerUseConfiguration(
        listenEnabled = true,
        maxListenSeconds = 30,
        appSelections = mapOf("org.example.editor" to ComputerUseTier.Full),
    )

    @Test
    fun bulkBrowserDiscoveryUsesOneQueryAndPreservesOnlyOrderedCandidates() {
        val candidates = (0 until 500).mapTo(linkedSetOf()) { "app.$it" }
        var queries = 0
        val matches = selectBrowserPackages(
            candidates,
            queryHandlers = {
                queries++
                setOf("app.200", "not.launchable", "app.1")
            },
            resolvePackage = { throw AssertionError("Unexpected per-package lookup") },
        )
        assertEquals(1, queries)
        assertEquals(listOf("app.1", "app.200"), matches.toList())
    }

    @Test
    fun singleTargetAndFailedBulkQueriesUseScopedResolution() {
        var queries = 0
        val checked = mutableListOf<String>()
        fun resolve(candidates: Set<String>) = selectBrowserPackages(
            candidates,
            queryHandlers = {
                queries++
                throw SecurityException()
            },
            resolvePackage = {
                checked += it
                if (it == "blocked") throw SecurityException()
                it == "browser"
            },
        )
        assertEquals(emptySet<String>(), resolve(emptySet()))
        assertEquals(setOf("browser"), resolve(setOf("browser")))
        assertEquals(0, queries)
        assertEquals(setOf("browser"), resolve(setOf("editor", "blocked", "browser")))
        assertEquals(1, queries)
        assertEquals(listOf("browser", "editor", "blocked", "browser"), checked)
    }

    @Test
    fun browserChoicesShareAppPermissionsAndPreserveOtherAppsAndAudio() {
        val selected = browserAppSelection(
            configuration, ComputerUseSessionState.Inactive, browsers,
            "vendor.other.browser", ComputerUseTier.Click,
        )
        assertEquals(ComputerUseTier.Click, selected.appSelections["vendor.other.browser"])
        assertEquals(ComputerUseTier.Full, selected.appSelections["org.example.editor"])
        assertEquals(true, selected.listenEnabled)
        assertEquals(30, selected.maxListenSeconds)
        assertSame(selected, browserAppSelection(
            selected, ComputerUseSessionState.Inactive, browsers, "vendor.other.browser", ComputerUseTier.Click,
        ))
        assertSame(selected, browserAppSelection(
            selected, ComputerUseSessionState.Inactive, browsers, "org.example.browser", null,
        ))
        val removed = browserAppSelection(
            selected, ComputerUseSessionState.Inactive, browsers, "vendor.other.browser", null,
        )
        assertEquals(configuration, removed)
    }

    @Test
    fun permissionChangesWaitUntilTheOldSessionHasStopped() {
        for (state in ComputerUseSessionState.entries.filter { it != ComputerUseSessionState.Inactive }) {
            assertSame(configuration, browserAppSelection(configuration, state, browsers, "org.example.browser", ComputerUseTier.Full))
        }
        assertThrows(IllegalArgumentException::class.java) {
            browserAppSelection(configuration, ComputerUseSessionState.Inactive, browsers, "unknown.app", ComputerUseTier.Full)
        }
    }

    @Test
    fun savedBrowserPermissionsNeverAppearAsLiveGrants() {
        val selected = configuration.copy(appSelections = mapOf("org.example.browser" to ComputerUseTier.Full))
        assertEquals(ComputerUseTier.Full, browserControlTier(ComputerUseUiState(), selected, "org.example.browser"))
        val active = ComputerUseUiState(sessionState = ComputerUseSessionState.Active)
        assertNull(browserControlTier(active, selected, "org.example.browser"))
        assertEquals(
            ComputerUseTier.Read,
            browserControlTier(active.copy(grants = listOf(ComputerUseGrant("org.example.browser", "Browser", ComputerUseTier.Read))), selected, "org.example.browser"),
        )
    }
}
