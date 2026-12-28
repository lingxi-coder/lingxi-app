package com.lingxi.code.computeruse

import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerUseAuthorizationTest {
    private val notes = ComputerUseGrant("org.example.notes", "Notes", ComputerUseTier.Click)
    private val system = ComputerUseGrant(SYSTEM_UI_PACKAGE, "Home", ComputerUseTier.Read, systemUi = true)
    private val host = "org.example.assistant"

    @Test fun boundedTextAndGestureDurationAccountForEncodingAndCallbackTime() {
        checkComputerUseText("")
        checkComputerUseText("📎".repeat(4096))
        assertThrows(AndroidComputerUseFfiException.Unsupported::class.java) {
            checkComputerUseText("📎".repeat(4096) + "a")
        }
        assertThrows(AndroidComputerUseFfiException.Unsupported::class.java) {
            checkComputerUseText("x".repeat(16385))
        }
        assertEquals(5_000L, gestureCallbackTimeoutMs(50))
        assertEquals(6_500L, gestureCallbackTimeoutMs(5_000))
    }

    @Test fun grantLookupHonorsTheSameSnapshotForNormalAndSystemApps() {
        val grants = listOf(notes, system).associateBy { it.packageName }
        assertTrue(grants.coversRequest(listOf(notes.packageName), ComputerUseTier.Click, false))
        assertFalse(grants.coversRequest(listOf(notes.packageName), ComputerUseTier.Full, false))
        assertTrue(grants.coversRequest(emptyList(), ComputerUseTier.Read, true))
        assertFalse(grants.coversRequest(listOf(notes.packageName), ComputerUseTier.Click, true))
        assertFalse(grants.coversRequest(listOf("missing"), ComputerUseTier.Read, false))
    }

    @Test fun systemControlRequiresAnExplicitMatchingSelection() {
        fun valid(vararg grants: ComputerUseGrant, includeSystem: Boolean = false) =
            ComputerUseSecurity.validGrants(grants.toList(), host, includeSystem)
        assertTrue(valid(notes))
        assertTrue(valid(notes, system, includeSystem = true))
        assertFalse(valid(notes, includeSystem = true))
        assertFalse(valid(notes, system))
        assertFalse(valid(system.copy(systemUi = false)))
        assertFalse(valid(notes.copy(systemUi = true), includeSystem = true))
        assertFalse(valid(notes, notes.copy(tier = ComputerUseTier.Full)))
        assertFalse(valid(notes.copy(packageName = host)))
        assertFalse(valid(notes.copy(packageName = "com.android.permissioncontroller")))
        assertFalse(valid())
    }

    @Test fun onlyAbsentOrJsonNullTokensMayUseTheFocusedNodeOrCoordinates() {
        fun resolve(json: String): String? = ComputerUseSecurity.actionTarget(
            JSONObject(json),
            byId = { if (it == "active") "matched" else null },
            fallback = { "focus" },
        )
        assertEquals("focus", resolve("{}"))
        assertEquals("focus", resolve("""{"type":"clear_text","node_id":null}"""))
        assertEquals("matched", resolve("""{"node_id":"active","x":15,"y":20}"""))
        for (stale in listOf("expired", "null", "")) {
            assertThrows(AndroidComputerUseFfiException.StaleNode::class.java) {
                resolve("""{"node_id":"$stale","x":15,"y":20}""")
            }
        }
    }

    @Test fun switchingAppOrWindowInvalidatesTheTargetEvenForAnotherAllowedApp() {
        val expected = ComputerUseWindowTarget(notes.packageName, 7)
        ComputerUseSecurity.requireSameTarget(expected, expected.copy())
        for (other in listOf(expected.copy(windowId = 8), expected.copy(packageName = "org.example.reader"))) {
            assertThrows(AndroidComputerUseFfiException.StaleNode::class.java) {
                ComputerUseSecurity.requireSameTarget(expected, other)
            }
        }
    }

    @Test fun coordinatesIdsAloneAndShortSwipesCannotBypassConfirmation() {
        val action = JSONObject("""{"node_id":"123","type":"tap"}""")
        val node = JSONObject("""{"clickable":true,"resource_id":"container","text":null}""")
        assertFalse(ComputerUseSecurity.hasActionLabel(action, node))
        node.put("text", "Next")
        assertTrue(ComputerUseSecurity.hasActionLabel(action, node))
        action.put("node_id", JSONObject.NULL)
        assertFalse(ComputerUseSecurity.hasActionLabel(action, node))
        val swipe = JSONObject("""{"start_x":12,"start_y":10,"end_x":12,"end_y":11}""")
        assertFalse(ComputerUseSecurity.isDistinctSwipe(swipe, 8))
        assertTrue(ComputerUseSecurity.isDistinctSwipe(swipe.put("end_x", 100), 8))
    }

    @Test fun sensitiveTextIsCheckedBeyondTheOldPreviewLimitAndEnterRequiresReview() {
        assertTrue(ComputerUseSecurity.hasProtectedText("a".repeat(9000) + "确认付款"))
        assertFalse(ComputerUseSecurity.hasProtectedText("ordinary notes"))
        assertEquals(ComputerUseRisk.ConfirmEveryTime, ComputerUseSecurity.riskFor("enter", "Reply"))
    }
}
