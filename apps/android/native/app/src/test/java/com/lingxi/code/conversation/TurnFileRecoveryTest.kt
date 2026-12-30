package com.lingxi.code.conversation

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TurnFileRecoveryTest {
    private val undo = TurnFileEntry("first", listOf("a.txt", "b.txt"), "undo")
    private val redo = TurnFileEntry("second", listOf("a.txt"), "redo")
    private val partial = TurnFileEntry("third", listOf("manual.txt"), "partial")

    private inner class Source : ConversationSource by UnavailableConversationSource("test") {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        var afterRead = {}
        override suspend fun turnFileSnapshots(sessionId: String): List<TurnFileEntry> {
            afterRead()
            return listOf(undo, redo, partial)
        }
        override suspend fun applyTurnFileAction(sessionId: String, token: String, undo: Boolean): String {
            calls += Triple(sessionId, token, undo)
            return if (undo) "redo" else "undo"
        }
    }

    @Test fun onlyTheConfirmedTurnAndDirectionReachTheEngine() = runTest {
        val source = Source()
        val recovery = TurnFileRecovery { TurnFileOwner(source, "owner", 1, 4) }
        val snapshot = checkNotNull(recovery.load("owner"))
        assertEquals("unavailable", recovery.apply(snapshot, partial))
        assertEquals("unavailable", recovery.apply(snapshot, undo.copy(action = "redo")))
        assertEquals("unavailable", recovery.apply(snapshot, undo.copy(files = listOf("elsewhere"))))
        assertEquals("redo", recovery.apply(snapshot, undo))
        assertEquals("undo", recovery.apply(snapshot, redo))
        assertEquals(listOf(Triple("owner", "first", true), Triple("owner", "second", false)), source.calls)
    }

    @Test fun switchingSessionsOrReattachingInvalidatesOpenConfirmations() = runTest {
        val source = Source()
        var owner = TurnFileOwner(source, "owner", 5, 2)
        val recovery = TurnFileRecovery { owner }
        assertNull(recovery.load("other"))
        val snapshot = checkNotNull(recovery.load("owner"))
        owner = owner.copy(epoch = 6)
        assertEquals("unavailable", recovery.apply(snapshot, undo))
        owner = owner.copy(epoch = 5, generation = 3)
        assertEquals("unavailable", recovery.apply(snapshot, undo))
        source.afterRead = { owner = owner.copy(session = "other") }
        assertNull(recovery.load("owner"))
        assertEquals(0, source.calls.size)
    }
}
