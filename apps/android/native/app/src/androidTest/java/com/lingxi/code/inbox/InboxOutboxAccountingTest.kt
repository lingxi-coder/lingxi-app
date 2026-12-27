package com.lingxi.code.inbox

import android.content.ContextWrapper
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class InboxOutboxAccountingTest {
    private val team = InboxRef("team", "team_one", "channel_one", 1)
    private val row = InboxItem(team, "team", "Channel")

    @Test fun coalescedReadSurvivesStaleAckAndManualUnreadAcrossReopen() = withStore { context ->
        val first = InboxOperation.read(team, 11, 0)
        val replacement = InboxOperation.read(team, 7, 0)
        val unread = InboxOperation.unread(row)
        val next = InboxOperation.read(team, 15, 0)
        val expected = listOf(replacement, unread, next).map { it.admission }
        InboxStorage(context).use { store ->
            var queue = store.outbox("alice")
            for (op in listOf(first, replacement, unread, next)) {
                queue = checkNotNull(store.enqueue("alice", op, 0, queue))
            }
            assertEquals(expected, queue.entries.map { it.admission })
            assertEquals(11L, queue.entries.first().body.getLong("through"))
            val stale = store.settle("alice", listOf(InboxWriteResult(first)), queue)
            assertSame(queue, stale)
            val other = checkNotNull(store.enqueue("bob", first, 0, queue))
            assertEquals(listOf(first.admission), other.entries.map { it.admission })
        }
        InboxStorage(context).use { store ->
            val reopened = store.outbox("alice")
            assertEquals(expected, reopened.entries.map { it.admission })
            val after = store.settle("alice", listOf(InboxWriteResult(replacement)), reopened)
            assertSame(reopened.entries[1], after.entries[0])
            // A late publisher must recover a missing transaction, never resurrect a removed read.
            val recovered = store.settle("alice", listOf(InboxWriteResult(unread)), reopened)
            assertEquals(listOf(next.admission), recovered.entries.map { it.admission })
            assertEquals(listOf(next.admission), store.outbox("alice").entries.map { it.admission })
        }
    }

    @Test fun v4MigrationIndexesAndAccountsForFailuresAndDependentWrites() = withStore { context ->
        val edit = InboxOperation.preferences(row, JSONObject().put("archived", true))
        InboxStorage(context).use { store ->
            val db = store.writableDatabase
            for (trigger in listOf("outbox_added", "outbox_deleted", "outbox_status")) db.execSQL("DROP TRIGGER $trigger")
            db.execSQL("DROP INDEX inbox_outbox_admission")
            db.execSQL("DROP INDEX inbox_outbox_slot")
            db.execSQL("DROP TABLE outbox_usage")
            db.execSQL("INSERT INTO outbox(owner,slot,admission,value,bytes,failure) VALUES('a','failed','bad','{}',?,'failure')",
                arrayOf(InboxStorage.OUTBOX_BYTES))
            db.version = 4
        }
        InboxStorage(context).use { store ->
            val db = store.writableDatabase
            for (sql in listOf("DELETE FROM outbox", "UPDATE outbox SET failure = 'failed'")) {
                db.rawQuery("EXPLAIN QUERY PLAN $sql WHERE owner = ? AND admission = ?", arrayOf("a", "id")).use {
                    assertTrue(it.moveToFirst())
                    assertTrue(it.getString(3).contains("inbox_outbox_admission"))
                }
            }
            var a = store.outbox("a")
            assertNull(store.enqueue("a", edit, 0, a))
            store.clearRejected("a")
            a = checkNotNull(store.enqueue("a", edit, 0, a))
            val b = checkNotNull(store.enqueue("b", edit, 0, store.outbox("b")))
            repeat(501) {
                val next = InboxOperation.preferences(row, JSONObject().put("archived", it % 2 == 0))
                a = checkNotNull(store.enqueue("a", next, 0, a))
            }
            assertEquals(501L, a.entries.last().body.getLong("expectedPreferencesRevision"))
            val conflict = InboxWriteResult(edit, "PREFERENCE_REVISION_CONFLICT")
            assertTrue(store.settle("a", listOf(conflict), a).entries.isEmpty())
            assertTrue(store.outbox("a").entries.isEmpty())
            assertTrue(store.hasRejected("a"))
            assertEquals(edit.admission, store.outbox("b").entries.single().admission)
            assertTrue(store.settle("b", listOf(InboxWriteResult(edit)), b).entries.isEmpty())
            db.rawQuery("SELECT entries, bytes, (SELECT SUM(bytes) FROM outbox WHERE owner='a') FROM outbox_usage WHERE owner='a'", null).use {
                assertTrue(it.moveToFirst())
                assertEquals(502, it.getInt(0))
                assertEquals(it.getLong(2), it.getLong(1))
            }
            store.clearRejected("a")
            assertFalse(store.hasRejected("a"))
        }
    }

    @Test fun deliveryExpiryUsesIndexOnNewAndUpgradedStoresWithoutChangingOwnerDeduplication() = withStore { context ->
        val week = 7L * 24 * 60 * 60 * 1_000
        fun assertIndex(store: InboxStorage) {
            store.readableDatabase.rawQuery(
                "EXPLAIN QUERY PLAN DELETE FROM notification_delivery WHERE expires <= ?", arrayOf("1"),
            ).use {
                assertTrue(it.moveToFirst())
                assertTrue(it.getString(3).contains("notification_delivery_expiry"))
            }
        }
        InboxStorage(context).use { store ->
            assertIndex(store)
            store.recordDelivery("A", "shared", 1)
            store.recordDelivery("B", "shared", 2)
            store.writableDatabase.apply {
                execSQL("DROP INDEX notification_delivery_expiry")
                version = 5
            }
        }
        InboxStorage(context).use { store ->
            assertIndex(store)
            store.recordDelivery("A", "shared", 3)
            assertTrue(store.delivered("A", "shared", week))
            store.recordDelivery("C", "new", week + 1)
            assertFalse(store.delivered("A", "shared", 0))
            assertTrue(store.delivered("B", "shared", week + 1))
            assertFalse(store.delivered("B", "shared", week + 2))
        }
    }

    private fun withStore(block: (ContextWrapper) -> Unit) {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("outbox-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = directory }
        try { block(context) } finally { directory.deleteRecursively() }
    }
}
