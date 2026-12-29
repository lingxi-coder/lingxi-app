package com.lingxi.code.drawer

import androidx.compose.runtime.saveable.SaverScope
import com.lingxi.code.model.SessionMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionListStateTest {
    @Test fun workspacePinsAreKeptPerModeAndApartFromSessionPins() {
        val state = SessionListState("", emptyMap(), emptyMap())
        state.toggleWorkspacePinned(SessionMode.Code, "project.demo", nowEpochMillis = 22L)
        state.toggleSessionPinned("s1", nowEpochMillis = 50L)
        assertEquals(22L, state.workspacePinnedAt(SessionMode.Code, "project.demo"))
        assertNull(state.workspacePinnedAt(SessionMode.Chat, "project.demo"))
        assertEquals(mapOf("code:project.demo" to 22L), state.pinnedWorkspaces)
        assertEquals(50L, state.sessionPinnedAt("s1"))

        state.toggleSessionPinned("s1")
        state.toggleWorkspacePinned(SessionMode.Code, "project.demo")
        assertNull(state.sessionPinnedAt("s1"))
        assertNull(state.workspacePinnedAt(SessionMode.Code, "project.demo"))
    }

    @Test fun pinsSurviveSaving() {
        val state = SessionListState("s1", mapOf("code:project.demo" to 42L), mapOf("s1" to 7L, "s2" to 8L))
        val saver = SessionListState.Saver
        @Suppress("UNCHECKED_CAST")
        val restored = (saver as androidx.compose.runtime.saveable.Saver<SessionListState, Any>)
            .let { it.restore(with(it) { SaverScope { true }.save(state) }!!)!! }
        assertEquals("s1", restored.activeSession)
        assertEquals(state.pinnedWorkspaces, restored.pinnedWorkspaces)
        assertEquals(state.pinnedSessions, restored.pinnedSessions)
    }
}
