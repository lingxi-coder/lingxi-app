package com.lingxi.code.teams

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Admit one waiter at a time, without partially reserving space for a large image. */
internal class TeamPreviewBudget(
    private val byteLimit: Int = 12 * 1024 * 1024,
    private val parallelism: Int = 3,
) {
    private data class Used(val count: Int, val bytes: Int)

    private val admission = Mutex()
    private val used = MutableStateFlow(Used(0, 0))

    suspend fun <T> withPreview(bytes: Int, load: suspend () -> T): T {
        require(bytes in 1..byteLimit && parallelism > 0)
        admission.withLock {
            used.first { it.count < parallelism && it.bytes <= byteLimit - bytes }
            currentCoroutineContext().ensureActive()
            used.update { Used(it.count + 1, it.bytes + bytes) }
        }
        try {
            return load()
        } finally {
            used.update { Used(it.count - 1, it.bytes - bytes) }
        }
    }
}
