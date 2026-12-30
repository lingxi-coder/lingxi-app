package com.lingxi.code.conversation

import com.lingxi.code.model.canonicalSessionId
import kotlinx.coroutines.CancellationException

/** Untrusted display paths never flow back to the filesystem. The engine
 * accepts only an opaque token, an explicit direction and the current owner. */
data class TurnFileEntry(val token: String, val files: List<String>, val action: String) {
    internal val canApply get() = token.isNotBlank() && files.isNotEmpty() && (action == "undo" || action == "redo")
}

internal data class TurnFileOwner(val source: ConversationSource, val session: String, val epoch: Long, val generation: Int)
internal data class TurnFileBatch(val owner: TurnFileOwner, val entries: List<TurnFileEntry>)

class TurnFileRecovery internal constructor(private val current: () -> TurnFileOwner?) {
    internal suspend fun load(session: String): TurnFileBatch? {
        val owner = current()?.takeIf { it.session == canonicalSessionId(session) } ?: return null
        val entries = owner.source.turnFileSnapshots(owner.session)
        return TurnFileBatch(owner, entries).takeIf { current() == owner }
    }

    internal suspend fun apply(batch: TurnFileBatch, entry: TurnFileEntry): String {
        if (!entry.canApply || entry !in batch.entries || current() != batch.owner) return "unavailable"
        return try {
            val result = batch.owner.source.applyTurnFileAction(batch.owner.session, entry.token, entry.action == "undo")
            if (current() == batch.owner) result else "unavailable"
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            "unavailable"
        }
    }
}
