package com.lingxi.code.teams

import androidx.compose.runtime.mutableStateMapOf
import com.lingxi.code.friends.FriendsLogic
import com.lingxi.code.inbox.InboxRef
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal enum class DraftStorageFailure { Read, Write }

internal fun teamDraftName(uid: String?, teamId: String?, generation: Long, conversationId: String) =
    "$uid:$teamId:$generation:$conversationId"

private fun ComposerDraft.inboxPreview(): String? {
    if (answer != null || editingId != null) return null
    return TeamsComposeLogic.snippet(text, 160).take(160).dropLastWhile { it.isHighSurrogate() }.ifBlank { null }
}

/**
 * Main-confined, shared by team and friend workspaces. The storage callbacks
 * switch to IO. Keep a single writer and latest desired state per identity,
 * including an explicit empty draft (delete) until storage acknowledges it.
 */
internal class TeamDraftPersistence(
    private val scope: CoroutineScope,
    private val load: suspend (Key) -> ComposerDraft?,
    private val save: suspend (Key, ComposerDraft) -> Unit,
    private val pause: suspend (Long) -> Unit = { delay(it) },
) {
    data class Key(val owner: String, val name: String)
    private class Change(val draft: ComposerDraft)
    private val pending = mutableMapOf<Key, Change>()
    private val running = mutableSetOf<Key>()
    private val failed = mutableStateMapOf<Key, Boolean>()
    private val previewObservers = mutableMapOf<Key, MutableSet<(String?) -> Unit>>()

    fun failed(key: Key): Boolean = failed[key] == true

    fun submit(key: Key, draft: ComposerDraft) {
        pending[key] = Change(draft)
        previewObservers[key]?.let { observers ->
            val preview = draft.inboxPreview()
            observers.forEach { it(preview) }
        }
        retry(key)
    }

    /** A visible Messages row can stay mounted beside the composer on wide screens. */
    suspend fun observeInboxPreview(uid: String, ref: InboxRef, display: (String?) -> Unit) {
        if (uid.isBlank() || !ref.isValid() || ref.kind != "team" || ref.conversationId != FriendsLogic.CHAT_CONVERSATION_ID) return
        val key = Key(uid, teamDraftName(uid, ref.sourceId, ref.generation, ref.conversationId))
        val observers = previewObservers.getOrPut(key) { mutableSetOf() }
        // Even a completed write or delete must win over an older read still in flight.
        var edited = false
        val observer: (String?) -> Unit = { edited = true; display(it) }
        observers.add(observer)
        try {
            val draft = read(key).getOrNull()
            if (!edited) display(draft?.inboxPreview())
            awaitCancellation()
        } finally {
            observers.remove(observer)
            if (observers.isEmpty()) previewObservers.remove(key)
        }
    }

    fun retry(key: Key) {
        if (key !in pending || !running.add(key)) return
        failed.remove(key)
        scope.launch {
            try {
                while (true) {
                    // A short bounded coalescing window, never postponed by more edits.
                    if (pending[key]?.draft != ComposerDraft()) pause(120)
                    val change = pending[key] ?: break
                    val result = retryStorage({ pending[key] === change }) { save(key, change.draft) }
                    if (pending[key] !== change) continue
                    if (result.isFailure) failed[key] = true else pending.remove(key)
                    break
                }
            } finally {
                running.remove(key)
            }
        }
    }

    suspend fun read(key: Key): Result<ComposerDraft?> {
        pending[key]?.let { return Result.success(it.draft) }
        val result = retryStorage({ key !in pending }) { load(key) }
        return pending[key]?.let { Result.success(it.draft) } ?: result
    }

    private suspend fun <T> retryStorage(current: () -> Boolean, operation: suspend () -> T): Result<T> {
        var attempts = 0
        while (true) {
            try {
                return Result.success(operation())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                if (++attempts >= 3 || !current()) return Result.failure(error)
                pause(if (attempts == 1) 150 else 450)
                if (!current()) return Result.failure(error)
            }
        }
    }
}
