package com.lingxi.code.conversation

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.LinkedHashMap
import java.util.concurrent.atomic.AtomicBoolean

internal interface WorkspacePdfPage<T : Any> : AutoCloseable {
    fun render(): T
}

internal interface WorkspacePdfDocument<T : Any> : AutoCloseable {
    val pageCount: Int
    fun openPage(index: Int): WorkspacePdfPage<T>
}

/** One document per snapshot, independent of the lifetime of individual lazy rows. */
internal class WorkspacePdfSession<T : Any>(
    private val openDocument: () -> WorkspacePdfDocument<T>,
    private val allocationBytes: (T) -> Long,
    private val maxCacheBytes: Long = 24L * 1024 * 1024,
    private val maxCachedPages: Int = 4,
    private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private data class CachedPage<T>(val value: T, val bytes: Long)
    private val mutex = Mutex()
    private val closing = AtomicBoolean(false)
    private val disposalScope = CoroutineScope(SupervisorJob() + dispatcher)
    private val cache = LinkedHashMap<Int, CachedPage<T>>(4, 0.75f, true)
    private var cacheBytes = 0L
    private var document: WorkspacePdfDocument<T>? = null
    private var disposal: Deferred<Unit>? = null

    init {
        require(maxCacheBytes >= 0 && maxCachedPages >= 0)
    }

    private fun document(): WorkspacePdfDocument<T> = document ?: openDocument().also { document = it }
    private suspend fun checkActive() {
        currentCoroutineContext().ensureActive()
        if (closing.get()) throw CancellationException("PDF preview is closed")
    }

    suspend fun pageCount(): Int = withContext(dispatcher) {
        mutex.withLock {
            checkActive()
            document().pageCount
        }
    }

    suspend fun renderPage(index: Int): T = withContext(dispatcher) {
        mutex.withLock {
            checkActive()
            cache[index]?.let { return@withLock it.value }
            val value = document().openPage(index).use { it.render() }
            // Native rasterization is synchronous. Keep completed work even if its row was
            // cancelled during rendering; a re-entering row can reuse it.
            val bytes = allocationBytes(value).coerceAtLeast(0)
            if (maxCachedPages > 0 && bytes <= maxCacheBytes && !closing.get()) {
                while (cache.isNotEmpty() && (cache.size >= maxCachedPages || cacheBytes > maxCacheBytes - bytes)) {
                    val oldest = cache.entries.iterator()
                    cacheBytes -= oldest.next().value.bytes
                    oldest.remove()
                }
                cache[index] = CachedPage(value, bytes)
                cacheBytes += bytes
            }
            value
        }
    }

    /** Mark closed immediately; wait off the UI thread for an in-flight page to close first. */
    @Synchronized fun close(): Deferred<Unit> = disposal ?: run {
        closing.set(true)
        disposalScope.async<Unit> {
            mutex.withLock {
                try { document?.close() }
                finally {
                    document = null
                    // Rows may still hold a bitmap for drawing. Eviction releases our reference
                    // without recycling a bitmap that Compose could still be using.
                    cache.clear()
                    cacheBytes = 0
                }
            }
        }.also { task ->
            disposal = task
            task.invokeOnCompletion { disposalScope.cancel() }
        }
    }
}
