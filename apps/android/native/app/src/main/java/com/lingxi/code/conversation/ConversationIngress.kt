package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.PermissionRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch

internal inline fun submitTurnCancellation(
    permissionIngress: PermissionIngress,
    submit: () -> Unit,
) {
    val permissionSnapshot = permissionIngress.beginCancellation()
    try {
        submit()
    } catch (error: Throwable) {
        permissionIngress.restoreAfterFailedCancellation(permissionSnapshot)
        throw error
    }
}

/**
 * Process-wide FIFO for permission callbacks. Workflow children can request
 * permission while the main turn is idle, so main-turn lifecycle events must
 * not suppress or clear their prompts. The engine's correlated
 * `PermissionRequestResolved` event removes the exact request that completed.
 */
internal class PermissionIngress(
    private val permissions: MutableStateFlow<PermissionPromptState?>,
    private val strings: ConversationStrings = DefaultConversationStrings,
) {
    /** Multiple workflow children can park independently; preserve callback order. */
    private val queued = linkedMapOf<ULong, PermissionPromptState>()

    internal class CancellationSnapshot internal constructor()

    @Synchronized
    fun beginTurn() = Unit

    @Synchronized
    fun confirmTurnStarted() = Unit

    @Synchronized
    fun beginCancellation(): CancellationSnapshot = CancellationSnapshot()

    @Synchronized
    fun restoreAfterFailedCancellation(@Suppress("UNUSED_PARAMETER") snapshot: CancellationSnapshot) = Unit

    @Synchronized
    fun endTurn() = Unit

    @Synchronized
    fun publish(request: PermissionRequest) {
        queued[request.requestId] = permissionRequestToPrompt(request, strings)
        publishHead()
    }

    @Synchronized
    fun resolve(requestId: ULong) {
        queued.remove(requestId)
        publishHead()
    }

    private fun publishHead() {
        permissions.value = queued.values.firstOrNull()
    }
}

/**
 * One FIFO for a suspending native listener. During initial activation or a queued
 * handoff, the UI may need a snapshot from the very same listener before it can
 * resume. Spool excess events in that case, without blocking a native thread.
 * Keep event boundaries intact: durable envelopes match individual raw deltas.
 */
internal class LosslessEventRelay<T : Any>(
    scope: CoroutineScope,
    private val maxEvents: Int = 1_024,
    private val maxBytes: Long = 1_048_576,
    private val overflow: EventOverflow<T>? = null,
    private val onFailure: ((Exception) -> T)? = null,
    private val beforeEmit: suspend (T) -> Boolean = { true },
) {
    private data class Item<T>(val event: T, val bytes: Long)
    private val writers = Mutex()
    private val storage = Mutex()
    private val queue = ArrayDeque<Item<T>>()
    private var queuedBytes = 0L
    private val available = Channel<Unit>(Channel.CONFLATED)
    private val space = Channel<Unit>(Channel.CONFLATED)
    private val blocked = MutableStateFlow(false)
    private val shared = MutableSharedFlow<T>()
    val events: SharedFlow<T> = shared.asSharedFlow()
    @Volatile private var closed = false

    init {
        require(maxEvents > 0 && maxBytes > 0)
        scope.launch {
            try {
                for (signal in available) {
                    while (true) {
                        val next = storage.withLock {
                            when {
                                queue.isNotEmpty() -> queue.removeFirst().let {
                                    queuedBytes -= it.bytes
                                    it.event
                                }
                                overflow?.pending == true -> withContext(Dispatchers.IO) { overflow.remove() }
                                else -> null
                            }
                        } ?: break
                        space.trySend(Unit)
                        try {
                            if (beforeEmit(next)) shared.emit(next)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (error: Exception) {
                            shared.emit(onFailure?.invoke(error) ?: throw error)
                        }
                    }
                }
            } finally {
                close()
                withContext(NonCancellable) {
                    storage.withLock {
                        queue.clear()
                        if (overflow != null) withContext(Dispatchers.IO) { overflow.close() }
                    }
                }
            }
        }
    }

    private fun enqueue(event: T, bytes: Long): Boolean {
        if (closed || overflow?.pending == true || queue.size >= maxEvents || bytes > maxBytes - queuedBytes) return false
        queue.addLast(Item(event, bytes))
        queuedBytes += bytes
        available.trySend(Unit)
        return true
    }

    /** Immediate admission only. Production callbacks use [send] for ordered backpressure. */
    fun offer(event: T): Boolean {
        if (!storage.tryLock()) return false
        return try { enqueue(event, overflow?.size(event) ?: 1L) } finally { storage.unlock() }
    }

    suspend fun send(event: T, accept: () -> Boolean = { true }) {
        writers.withLock {
            if (closed || !accept()) return
            val bytes = overflow?.size(event) ?: 1L
            while (!closed) {
                val accepted = storage.withLock admission@{
                    if (closed || enqueue(event, bytes)) return@admission true
                    if (overflow != null && withContext(Dispatchers.IO) { overflow.append(event, bytes) }) {
                        available.trySend(Unit)
                        true
                    } else if (queue.isEmpty() && overflow?.pending != true) {
                        // One indivisible oversized event, or a full disk. Never drop a boundary.
                        queue.addLast(Item(event, bytes))
                        queuedBytes += bytes
                        available.trySend(Unit)
                        true
                    } else false
                }
                if (accepted) return
                if (space.tryReceive().isSuccess) continue
                blocked.value = true
                try {
                    if (space.receiveCatching().isClosed) return
                } finally {
                    blocked.value = false
                }
            }
        }
    }

    /**
     * A transcript reply may be behind the producer currently waiting for room.
     * Release the waiting projection in that case. The source owns the native
     * submit and still serializes it with the next snapshot.
     */
    suspend fun <R> awaitSnapshot(snapshot: Deferred<R>): R = coroutineScope {
        val saturated = async(start = CoroutineStart.UNDISPATCHED) { blocked.first { it } }
        try {
            select {
                snapshot.onAwait { it }
                saturated.onAwait {
                    snapshot.cancel()
                    error("Conversation history could not refresh while the event queue was full. Reopen the conversation to retry.")
                }
            }
        } catch (timeout: TimeoutCancellationException) {
            // A private snapshot deadline is recoverable. Parent cancellation
            // must still terminate the projection and release its subscription.
            currentCoroutineContext().ensureActive()
            throw IllegalStateException("Conversation history refresh timed out", timeout)
        } finally {
            saturated.cancel()
        }
    }

    fun close() {
        closed = true
        space.close()
        available.close()
    }
}

internal interface EventOverflow<T> : java.io.Closeable {
    val pending: Boolean
    fun size(event: T): Long
    fun append(event: T, bytes: Long): Boolean
    fun remove(): T
}
