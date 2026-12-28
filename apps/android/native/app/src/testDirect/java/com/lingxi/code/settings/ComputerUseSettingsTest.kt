package com.lingxi.code.settings

import com.lingxi.code.computeruse.ComputerUseApp
import com.lingxi.code.computeruse.ComputerUseConfiguration
import com.lingxi.code.computeruse.ComputerUseGrant
import com.lingxi.code.computeruse.ComputerUseSessionState
import com.lingxi.code.computeruse.ComputerUseTier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerUseSettingsTest {
    private val apps = listOf(
        ComputerUseApp("system", "Home", systemUi = true),
        ComputerUseApp("notes", "Notes"),
        ComputerUseApp("browser", "Browser"),
    )

    @Test fun pickerKeepsSystemLastAndHidesSelectionsByPackageEvenWithDuplicateLabels() {
        val sameLabel = ComputerUseApp("notes.other", "Notes")
        val candidates = apps + sameLabel
        assertEquals(
            listOf(apps[2], sameLabel, apps[0]),
            availableComputerUseApps(candidates, setOf("notes")),
        )
        assertEquals(
            listOf(apps[1], apps[2], sameLabel),
            availableComputerUseApps(candidates, setOf("system")),
        )
    }

    @Test fun requestIncludesOnlySelectedInstalledAppsAtTheirExplicitTiers() {
        val choices = mapOf("gone" to ComputerUseTier.Full, "notes" to ComputerUseTier.Read)
        assertEquals(
            listOf(ComputerUseGrant("notes", "Notes", ComputerUseTier.Read)),
            requestedComputerUseGrants(apps, choices),
        )
        assertEquals(
            listOf(ComputerUseGrant("system", "Home", ComputerUseTier.Click, systemUi = true)),
            requestedComputerUseGrants(apps, mapOf("system" to ComputerUseTier.Click)),
        )
        assertTrue(requestedComputerUseGrants(emptyList(), choices).isEmpty())
        assertTrue(requestedComputerUseGrants(apps, emptyMap()).isEmpty())
    }

    @Test fun reviewRejectsChangedAudioOrAppAccessBeforeStartAndAfterProjection() {
        val choices = mutableMapOf("notes" to ComputerUseTier.Read)
        val config = ComputerUseConfiguration(
            appSelections = choices, listenEnabled = true, maxListenSeconds = 5, speakEnabled = false,
        )
        val request = ComputerUseSessionRequest(requestedComputerUseGrants(apps, choices), config, true)
        assertTrue(request.listeningAllowed)
        assertTrue(request.matches(config, true))
        assertFalse(request.matches(config, false))
        assertFalse(request.matches(config.copy(listenEnabled = false), true))
        assertFalse(request.matches(config.copy(maxListenSeconds = 60), true))
        assertFalse(request.matches(config.copy(speakEnabled = true), true))
        assertFalse(request.matches(config.copy(appSelections = emptyMap()), true))
        assertFalse(request.matches(config.copy(appSelections = choices + ("browser" to ComputerUseTier.Read)), true))
        choices["notes"] = ComputerUseTier.Full
        assertFalse(request.matches(config, true))
        assertEquals(ComputerUseTier.Read, request.grants.single().tier)
    }

    @Test fun reviewWithMissingMicrophonePermissionCannotSilentlyGainAudioAccess() {
        val choices = mapOf("notes" to ComputerUseTier.Click)
        val config = ComputerUseConfiguration(appSelections = choices, listenEnabled = true)
        val request = ComputerUseSessionRequest(requestedComputerUseGrants(apps, choices), config, false)
        assertFalse(request.listeningAllowed)
        assertTrue(request.matches(config, false))
        assertFalse(request.matches(config, true))
        assertFalse(ComputerUseSessionRequest(emptyList(), config, false).matches(config, false))
    }

    @Test fun setupDoesNotAllowStartingBeforeAllChecksPass() {
        fun next(
            connected: Boolean = true,
            notifications: Boolean = true,
            inventory: Result<List<ComputerUseApp>>? = Result.success(apps),
            selected: Boolean = true,
        ) = computerUseSetupAction(
            ComputerUseSessionState.Inactive, connected, notifications, inventory, selected,
        )

        assertEquals(ComputerUseSetupAction.Accessibility, next(connected = false, notifications = false))
        assertEquals(ComputerUseSetupAction.Notifications, next(notifications = false))
        assertEquals(ComputerUseSetupAction.Loading, next(inventory = null))
        assertEquals(ComputerUseSetupAction.Retry, next(inventory = Result.failure(SecurityException())))
        assertEquals(ComputerUseSetupAction.SelectApp, next(selected = false))
        assertEquals(ComputerUseSetupAction.Start, next())
    }

    @Test fun stopAlwaysTakesPriorityOverMissingPermissionsAndInventory() {
        for (state in ComputerUseSessionState.entries - ComputerUseSessionState.Inactive) {
            assertEquals(
                ComputerUseSetupAction.Stop,
                computerUseSetupAction(state, false, false, inventory = null, hasSelection = false),
            )
        }
    }
}
