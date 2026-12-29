package com.lingxi.code.drawer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.lingxi.code.model.SessionMode

/** What the Chat and Code lists share: which session is highlighted, and the pins. */
@Stable
class SessionListState(
    activeSession: String,
    pinnedWorkspaces: Map<String, Long>,
    pinnedSessions: Map<String, Long>,
) {
    var activeSession by mutableStateOf(activeSession)
    /** Keyed `<mode>:project.<id>`. */
    var pinnedWorkspaces by mutableStateOf(pinnedWorkspaces)
    var pinnedSessions by mutableStateOf(pinnedSessions)

    private fun key(mode: SessionMode, workspaceKey: String): String = "${mode.wireValue}:$workspaceKey"

    fun workspacePinnedAt(mode: SessionMode, workspaceKey: String): Long? = pinnedWorkspaces[key(mode, workspaceKey)]

    fun toggleWorkspacePinned(mode: SessionMode, workspaceKey: String, nowEpochMillis: Long = System.currentTimeMillis()) {
        pinnedWorkspaces = pinnedWorkspaces.toggle(key(mode, workspaceKey), nowEpochMillis)
    }

    fun sessionPinnedAt(sessionId: String): Long? = pinnedSessions[sessionId]

    fun toggleSessionPinned(sessionId: String, nowEpochMillis: Long = System.currentTimeMillis()) {
        pinnedSessions = pinnedSessions.toggle(sessionId, nowEpochMillis)
    }

    companion object {
        val Saver: Saver<SessionListState, *> = listSaver(
            save = { listOf(it.activeSession, it.pinnedWorkspaces.encodePins(), it.pinnedSessions.encodePins()) },
            restore = { SessionListState(it[0], it[1].decodePins(), it[2].decodePins()) },
        )

        private fun Map<String, Long>.toggle(key: String, now: Long) = if (key in this) this - key else this + (key to now)

        private fun Map<String, Long>.encodePins(): String =
            entries.joinToString(",") { entry -> "${entry.key}:${entry.value}" }

        private fun String.decodePins(): Map<String, Long> = split(",").mapNotNull { entry ->
            val index = entry.lastIndexOf(':')
            if (index <= 0) return@mapNotNull null
            val value = entry.substring(index + 1).toLongOrNull() ?: return@mapNotNull null
            entry.substring(0, index) to value
        }.toMap()
    }
}

/** Remember a [SessionListState] across recomposition and process death. */
@Composable
fun rememberSessionListState(): SessionListState =
    rememberSaveable(saver = SessionListState.Saver) { SessionListState("", emptyMap(), emptyMap()) }
