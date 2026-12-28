package com.lingxi.code.computeruse

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Versioned wake-ups also catch an event arriving between the check and subscription. */
internal class ComputerUseChanges {
    private val changes = MutableStateFlow(0L)
    val version: Long get() = changes.value
    fun signal() = changes.update { it + 1 }
    suspend fun awaitAfter(version: Long, timeoutMs: Long) {
        withTimeoutOrNull(timeoutMs) { changes.first { it != version } }
    }
}

/**
 * The event callback closes the gate before reading Android state. A single worker drains
 * captured roots without the operation mutex. Only equivalent *queued* scans can merge.
 * An older generation must still be inspected for a transient sensitive surface.
 */
internal class ComputerUseSurfaceReviews(
    private val scope: CoroutineScope,
    private val currentEpoch: () -> Long,
    private val reject: (Long) -> Unit,
    private val capacity: Int = 8,
) {
    private class Review(
        val epoch: Long,
        val generation: Long,
        val target: ComputerUseWindowTarget?,
        val inspect: suspend () -> Boolean,
        val release: () -> Unit,
    )

    private val lock = Any()
    private val queue = ArrayDeque<Review>()
    private val callbacks = mutableMapOf<Long, Int>()
    private val progress = MutableStateFlow(0L)
    @Volatile private var deniedEpoch: Long? = null

    fun begin(epoch: Long) = synchronized(lock) {
        callbacks[epoch] = (callbacks[epoch] ?: 0) + 1
    }

    fun end(epoch: Long) {
        synchronized(lock) {
            val count = callbacks.getValue(epoch)
            if (count == 1) callbacks.remove(epoch) else callbacks[epoch] = count - 1
        }
        wake()
    }

    private fun wake() = progress.update { it + 1 }

    fun sessionChanged() {
        // The worker owns the first root. Release obsolete queued roots now so a
        // restart cannot trip the overflow check on the previous session's work.
        val retired = synchronized(lock) {
            val obsolete = queue.drop(1).filter { it.epoch != currentEpoch() }
            queue.removeAll(obsolete.toSet())
            obsolete
        }
        wake()
        retired.forEach { runCatching { it.release() } }
    }

    suspend fun await(epoch: Long): Boolean {
        progress.first {
            currentEpoch() != epoch || synchronized(lock) {
                !callbacks.containsKey(epoch) && queue.none { it.epoch == epoch }
            }
        }
        return deniedEpoch != epoch
    }

    private fun deny(epoch: Long) {
        synchronized(lock) {
            if (currentEpoch() != epoch) return
            deniedEpoch = epoch
        }
        // Teardown may throw. The failed epoch remains denied and the worker
        // still releases all queued roots, including after a restart.
        runCatching { reject(epoch) }
    }

    fun enqueue(
        epoch: Long,
        generation: Long,
        target: ComputerUseWindowTarget?,
        inspect: suspend () -> Boolean,
        release: () -> Unit,
    ) {
        val item = Review(epoch, generation, target, inspect, release)
        var start = false
        var overflow = false
        val accepted = synchronized(lock) {
            when {
                epoch != currentEpoch() -> false
                queue.size > 1 && queue.last().let {
                    it.epoch == epoch && it.generation == generation && it.target == target
                } -> false
                queue.size >= capacity -> {
                    overflow = true
                    false
                }
                else -> {
                    start = queue.isEmpty()
                    queue.addLast(item)
                    true
                }
            }
        }
        if (!accepted) {
            if (runCatching { release() }.isFailure || overflow) deny(epoch)
        } else if (start) {
            scope.launch { drain() }
        }
    }

    private suspend fun drain() {
        while (true) {
            val review = synchronized(lock) { queue.first() }
            val safe = runCatching {
                review.epoch != currentEpoch() || review.inspect()
            }.getOrDefault(false)
            if (runCatching { review.release() }.isFailure || !safe) deny(review.epoch)
            val done = synchronized(lock) {
                queue.removeFirst()
                queue.isEmpty()
            }
            wake()
            if (done) return
        }
    }
}
