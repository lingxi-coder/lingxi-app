package com.lingxi.code.teams

import androidx.compose.runtime.mutableStateMapOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal enum class DraftStorageFailure { Read, Write }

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

    fun failed(key: Key): Boolean = failed[key] == true

    fun submit(key: Key, draft: ComposerDraft) {
        pending[key] = Change(draft)
        retry(key)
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
