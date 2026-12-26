package com.lingxi.code.voice.offline

import java.io.Closeable

/** A generation lives until its last native operation, even after a reinstall. */
internal class OfflineModelCache<T : Any>(
    private val idleBudgetBytes: Long,
    private val dispose: (T) -> Unit,
) {
    private class Generation<T>(val model: T, val estimatedBytes: Long) {
        var borrowers = 0
        var retired = false
    }

    class Lease<T>(val model: T, private var release: (() -> Unit)?) : Closeable {
        @Synchronized
        override fun close() {
            val action = release ?: return
            release = null
            action()
        }
    }

    private val current = LinkedHashMap<String, Generation<T>>(4, 0.75f, true)

    @Synchronized
    fun acquire(id: String, estimatedBytes: Long, installed: () -> Boolean, load: () -> T): Lease<T>? {
        if (!installed()) {
            retire(id)
            return null
        }
        val generation = current.getOrPut(id) { Generation(load(), estimatedBytes) }
        generation.borrowers++
        return Lease(generation.model) { release(generation) }
    }

    // The readiness check, native load and directory swap use the same monitor.
    // The downloader does extraction and verification before taking this lock.
    @Synchronized
    fun <R> changeInstallation(id: String, change: () -> R): R {
        retire(id)
        return change()
    }

    private fun retire(id: String) {
        val previous = current.remove(id) ?: return
        previous.retired = true
        if (previous.borrowers == 0) dispose(previous.model)
    }

    @Synchronized
    private fun release(generation: Generation<T>) {
        if (--generation.borrowers != 0) return
        if (generation.retired) {
            dispose(generation.model)
            return
        }
        // Catalog sizes estimate the cost of retaining an idle language pack.
        // Never evict a model still running a native call or realtime stream.
        var idleBytes = current.values.sumOf { if (it.borrowers == 0) it.estimatedBytes else 0L }
        val oldest = current.values.iterator()
        while (idleBytes > idleBudgetBytes && oldest.hasNext()) {
            val candidate = oldest.next()
            if (candidate.borrowers != 0) continue
            oldest.remove()
            idleBytes -= candidate.estimatedBytes
            dispose(candidate.model)
        }
    }
}
