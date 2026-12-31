package com.lingxi.code.teams

import com.lingxi.code.inbox.InboxRef
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.*
import org.junit.Test

class TeamDraftPersistenceTest {
    private val key = TeamDraftPersistence.Key("a", "conversation")
    private val friend = InboxRef("team", "pair", "friend_chat", 42)
    private val friendKey = TeamDraftPersistence.Key("a", "a:pair:42:friend_chat")

    @Test fun inboxReadsOnlyThatFriendshipAndFollowsEditsUntilTheRowDisappears() = runBlocking {
        val storage = TeamDraftPersistence(this, { id ->
            assertEquals(friendKey, id)
            ComposerDraft("  Hello\n\t  world ")
        }, { _, _ -> }, {})
        val previews = mutableListOf<String?>()
        val row = launch { storage.observeInboxPreview("a", friend) { previews.add(it) } }
        yield()
        storage.submit(TeamDraftPersistence.Key("b", "b:pair:42:friend_chat"), ComposerDraft("other account"))
        storage.submit(TeamDraftPersistence.Key("a", "a:pair:41:friend_chat"), ComposerDraft("former membership"))
        storage.submit(friendKey, ComposerDraft("a".repeat(159) + "😀"))
        storage.submit(friendKey, ComposerDraft("x".repeat(170)))
        storage.submit(friendKey, ComposerDraft("editing", editingId = "m"))
        storage.submit(friendKey, ComposerDraft("restricted", answer = TeamAnswerIntent("q", "t", "b", "w", null, ComposerDraft())))
        storage.submit(friendKey, ComposerDraft())
        row.cancelAndJoin()
        storage.submit(friendKey, ComposerDraft("after closing"))
        assertEquals(listOf("Hello world", "a".repeat(159), "x".repeat(160), null, null, null), previews)
    }

    @Test fun completedClearWinsOverAnOlderInboxRead() = runBlocking {
        val old = CompletableDeferred<ComposerDraft>()
        val storage = TeamDraftPersistence(this, { old.await() }, { _, _ -> }, {})
        val previews = mutableListOf<String?>()
        val row = launch { storage.observeInboxPreview("a", friend) { previews.add(it) } }
        yield()
        storage.submit(friendKey, ComposerDraft())
        yield()
        old.complete(ComposerDraft("stale"))
        yield()
        row.cancelAndJoin()
        assertEquals(listOf<String?>(null), previews)
    }

    @Test fun unreadableDraftLeavesTheMessagePreviewAndCanStillBeEdited() = runBlocking {
        val storage = TeamDraftPersistence(this, { error("Storage busy") }, { _, _ -> }, {})
        val previews = mutableListOf<String?>()
        val row = launch { storage.observeInboxPreview("a", friend) { previews.add(it) } }
        yield()
        storage.submit(friendKey, ComposerDraft("recovered"))
        row.cancelAndJoin()
        assertEquals(listOf(null, "recovered"), previews)
    }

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
