package com.lingxi.code.voice.offline

import org.junit.Assert.*
import org.junit.Test

class OfflineModelCacheTest {
    @Test fun reinstallDoesNotCloseBorrowedGenerationOrReuseIt() {
        val closed = mutableListOf<Any>()
        val cache = OfflineModelCache<Any>(10) { closed += it }
        var installed = true
        fun borrow() = cache.acquire("stt", 4, { installed }) { Any() }
        val stream = checkNotNull(borrow())
        val concurrent = checkNotNull(borrow())
        assertSame(stream.model, concurrent.model)
        cache.changeInstallation("stt") { installed = false }
        assertNull(borrow())
        cache.changeInstallation("stt") { installed = true }
        val replacement = checkNotNull(borrow())
        assertNotSame(stream.model, replacement.model)
        concurrent.close()
        concurrent.close()
        assertTrue(closed.isEmpty())
        stream.close()
        assertEquals(listOf(stream.model), closed)
        replacement.close()
        checkNotNull(borrow()).use { assertSame(replacement.model, it.model) }
        cache.changeInstallation("stt") { installed = false }
        assertEquals(listOf(stream.model, replacement.model), closed)
    }

    @Test fun idleBudgetEvictsLeastRecentlyUsedAndProtectsActiveCalls() {
        val closed = mutableListOf<String>()
        val cache = OfflineModelCache<String>(8) { closed += it }
        fun borrow(id: String) = checkNotNull(cache.acquire(id, 4, { true }) { id })
        val active = borrow("busy")
        for (id in listOf("a", "b", "a", "c")) borrow(id).close()
        assertEquals(listOf("b"), closed)
        active.close()
        assertEquals(listOf("b", "busy"), closed)
        assertNull(cache.acquire("a", 4, { false }) { error("missing model") })
        assertEquals(listOf("b", "busy", "a"), closed)
    }
}
