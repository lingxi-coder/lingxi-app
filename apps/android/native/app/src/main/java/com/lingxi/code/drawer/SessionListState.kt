package com.lingxi.code.drawer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.lingxi.code.inbox.AssistantCatalogEntry
import com.lingxi.code.inbox.InboxController
import com.lingxi.code.inbox.InboxOperation
import com.lingxi.code.inbox.InboxState
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.model.persistenceKey

class SessionReadStatus(val unread: Boolean, val toggle: () -> Unit)

/** Match the local source as well as the UUID. A paired computer may list the same UUID. */
internal fun sessionReadLookup(
    entries: List<AssistantCatalogEntry>, state: InboxState,
    mutate: (com.lingxi.code.inbox.InboxItem) -> Unit,
): (RecentSession) -> SessionReadStatus? {
    val byId = entries.associateBy { it.route.sessionId }
    val rows = state.rows.associateBy { it.key }
    return lookup@ { session ->
        val id = canonicalSessionId(session.uuid)
        val entry = byId[id] ?: return@lookup null
        val local = entry.route.local ?: return@lookup null
        if (entry.route.hostId != null || local.sessionId != id || local.sessionMode != session.mode ||
            local.workspaceKey != session.scope.persistenceKey() || session.transcriptPath.isNullOrBlank() ||
            local.transcriptPath != session.transcriptPath) return@lookup null
        val row = rows[entry.item.key] ?: return@lookup null
        if (row.ref.kind != "assistant" || row.ref.conversationId != id || row.archived || row.remoteHostId != null) return@lookup null
        SessionReadStatus(row.unread) { mutate(row) }
    }
}

@Composable
internal fun rememberSessionReadLookup(
    inbox: InboxController?, entries: List<AssistantCatalogEntry>, state: InboxState?,
): (RecentSession) -> SessionReadStatus? = remember(inbox, entries, state) {
    if (inbox == null || state == null) return@remember { null }
    sessionReadLookup(entries, state) { row ->
        val current = inbox.state.value
        if (current.uid == state.uid && current.rows.any { it == row }) {
            inbox.mutate(if (row.unread) InboxOperation.read(row) else InboxOperation.unread(row), row)
        }
    }
}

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
    /** Reloaded from the scope store at startup, so large orders need not enter saved-instance state. */
    var sessionOrders by mutableStateOf(emptyMap<String, List<String>>())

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
