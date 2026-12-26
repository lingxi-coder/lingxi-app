package com.lingxi.code.teams

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test

class TeamDraftPersistenceTest {
    private val key = TeamDraftPersistence.Key("a", "conversation")

    @Test fun latestEditAndClearWinWithoutQueueingEveryKeystroke() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        val writes = mutableListOf<Pair<String, String>>()
        val storage = TeamDraftPersistence(this, { error("Unexpected read") }, { id, value ->
            writes.add(id.owner to value.text)
            if (value.text == "start") gate.await()
        }, {})
        storage.submit(key, ComposerDraft("start"))
        yield()
        repeat(1_000) { storage.submit(key, ComposerDraft("edit $it")) }
        storage.submit(key.copy(owner = "b"), ComposerDraft("independent"))
        assertEquals("edit 999", storage.read(key).getOrThrow()?.text)
        storage.submit(key, ComposerDraft())
        assertEquals(ComposerDraft(), storage.read(key).getOrThrow())
        gate.complete(Unit)
        yield()
        assertEquals(listOf("a" to "start", "b" to "independent", "a" to ""), writes)
    }

    @Test fun failedReadIsDifferentFromMissingAndFailedDeleteCanBeRetried() = runBlocking {
        var readable = false
        var stored: ComposerDraft? = ComposerDraft("old")
        var writes = 0
        val storage = TeamDraftPersistence(this, { check(readable); stored }, { _, draft ->
            if (++writes <= 3) error("Busy")
            stored = draft.takeUnless { it == ComposerDraft() }
        }, {})
        assertTrue(storage.read(key).isFailure)
        readable = true
        assertEquals("old", storage.read(key).getOrThrow()?.text)
        storage.submit(key, ComposerDraft())
        yield()
        assertTrue(storage.failed(key))
        assertEquals(3, writes)
        assertEquals(ComposerDraft(), storage.read(key).getOrThrow())
        storage.retry(key)
        yield()
        assertFalse(storage.failed(key))
        assertNull(storage.read(key).getOrThrow())
    }

    @Test fun retriesTransientReadAndWrite() = runBlocking {
        var loads = 0
        var writes = 0
        var stored: ComposerDraft? = null
        val storage = TeamDraftPersistence(this, { if (++loads == 1) error("Busy"); stored }, { _, draft ->
            if (++writes <= 2) error("Busy")
            stored = draft
        }, {})
        storage.submit(key, ComposerDraft("latest"))
        yield()
        assertEquals(3, writes)
        assertEquals("latest", storage.read(key).getOrThrow()?.text)
        assertEquals(2, loads)
    }
}
