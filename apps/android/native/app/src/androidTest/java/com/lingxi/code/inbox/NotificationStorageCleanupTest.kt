package com.lingxi.code.inbox

import android.content.ContextWrapper
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationStorageCleanupTest {
    @Test fun preferenceConflictPreservesAnotherRowsPatchAndFreshServerObservations() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("preference-retry-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = directory }
        val team = InboxRef("team", "team_one", "channel_one", 1)
        fun edit(ref: InboxRef, revision: Long) = InboxOperation.preferences(
            InboxItem(ref, "team", "Channel", preferencesRevision = revision), org.json.JSONObject().put("archived", true))
        val first = edit(team, 4)
        val second = edit(team, 5)
        val independent = edit(team, 8)
        val other = edit(team.copy(conversationId = "other_channel"), 4)
        try {
            InboxStorage(context).use { db ->
                var queue = db.outbox("test")
                for ((op, seen) in listOf(first to 4L, second to 4L, independent to 8L, other to 4L))
                    queue = checkNotNull(db.enqueue("test", op, seen, queue))
            }
            InboxStorage(context).use { reopened ->
                val queue = reopened.outbox("test")
                assertEquals(first.body.getString("operationId"), queue.entries.first().body.getString("operationId"))
                val result = reopened.settle("test", listOf(InboxWriteResult(first, "PREFERENCE_REVISION_CONFLICT")), queue)
                assertEquals(listOf(independent.admission, other.admission), result.entries.map { it.admission })
                assertEquals(result.entries.map { it.admission }, reopened.outbox("test").entries.map { it.admission })
            }
        } finally { directory.deleteRecursively() }
    }

    @Test fun originObservationsExpireAndAreCappedWithoutEvictingExplicitOpens() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("notification-observations-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) {
            override fun getNoBackupFilesDir(): File = directory
        }
        val team = InboxRef("team", "one", "general", 1)
        val exact = NotificationRead(null, "a".repeat(64))
        val now = NOTIFICATION_HISTORY_MS + 1_000
        try {
            NotificationDisk(context).use { disk ->
                val expired = NotificationRead(team, "expired")
                disk.admit("alice", listOf(expired, exact), 1_000)
                val origin = (0..NOTIFICATION_OBSERVATION_LIMIT).map { NotificationRead(team, "m$it") }
                assertEquals(setOf(expired, origin.first()), disk.admit("alice", origin, now))
                val stored = disk.load("alice", now)
                assertEquals(exact, stored.reads.first())
                assertEquals(NOTIFICATION_OBSERVATION_LIMIT + 1, stored.reads.size)
                val badge = NotificationCountLease(4, now)
                disk.acknowledge("alice", listOf(exact), mapOf(exact.id to now + NOTIFICATION_HISTORY_MS), now, badge)
                val restored = disk.load("alice", now)
                assertFalse(exact in restored.reads)
                assertEquals(mapOf(exact.id to now + NOTIFICATION_HISTORY_MS), restored.seen)
                assertEquals(4, restored.count)
                assertTrue(disk.load("bob", now).seen.isEmpty())
            }
        } finally {
            directory.deleteRecursively()
        }
    }

    @Test fun expiryIndexAndBulkPruningPreserveOtherOwnersAndExactReads() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("notification-bulk-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = directory }
        val team = InboxRef("team", "one", "general", 1)
        val exact = NotificationRead(null, "b".repeat(64))
        val preserved = NotificationRead(team, "other")
        val now = NOTIFICATION_HISTORY_MS + 1000
        try {
            NotificationDisk(context).use { disk ->
                disk.admit("alice", listOf(exact), now)
                disk.admit("bob", listOf(preserved, exact), now)
                disk.acknowledge("alice", emptyList(), mapOf(exact.id to now + 1000), now, null)
            }
            NotificationDisk(context).use { disk ->
                val rows = (0 until NOTIFICATION_OBSERVATION_LIMIT + 1500).map { NotificationRead(team, "m$it") }
                assertEquals(rows.take(1500).toSet(), disk.admit("alice", rows, now))
                val retained = disk.load("alice", now)
                assertEquals(listOf(exact) + rows.drop(1500), retained.reads)
                assertEquals(mapOf(exact.id to now + 1000), retained.seen)
                assertEquals(listOf(preserved, exact), disk.load("bob", now).reads)
                disk.readableDatabase.rawQuery("SELECT 1 FROM sqlite_master WHERE type='index' AND name='seen_expiry'", null)
                    .use { assertTrue(it.moveToFirst()) }
            }
        } finally { directory.deleteRecursively() }
    }

    @Test fun drainExpiryIndexPreservesExplicitReadsAndOtherOwners() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("notification-expiry-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = directory }
        val team = InboxRef("team", "one", "general", 1)
        val exact = NotificationRead(null, "b".repeat(64))
        val expired = NotificationRead(team, "expired")
        val fresh = NotificationRead(team, "fresh")
        try {
            NotificationDisk(context).use { disk ->
                for (owner in listOf("alice", "bob")) {
                    disk.admit(owner, listOf(expired, exact), 1000)
                    disk.admit(owner, listOf(fresh), 1001)
                }
            }
            NotificationDisk(context).use { disk ->
                val now = NOTIFICATION_HISTORY_MS + 1000
                disk.readableDatabase.rawQuery("SELECT 1 FROM sqlite_master WHERE type='index' AND name='pending_owner_expiry'", null)
                    .use { assertTrue(it.moveToFirst()) }
                assertEquals(setOf(expired), disk.expireObservations("alice", now))
                assertTrue(disk.expireObservations("bob", now).isEmpty()) // global deletion
                for (owner in listOf("alice", "bob")) assertEquals(listOf(exact, fresh), disk.load(owner, now).reads)
            }
        } finally { directory.deleteRecursively() }
    }

    @Test fun onlyRecordedDeliveriesDeduplicateWithinTheAccount() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("notification-delivery-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) {
            override fun getNoBackupFilesDir(): File = directory
        }
        try {
            InboxStorage(context).use { store ->
                assertFalse(store.delivered("alice", "event", 100))
                assertFalse(store.delivered("alice", "event", 101))
                store.recordDelivery("alice", "event", 102)
                assertTrue(store.delivered("alice", "event", 103))
                assertFalse(store.delivered("bob", "event", 103))
                assertFalse(store.delivered("alice", "event", 102 + 7L * 24 * 60 * 60 * 1_000))
            }
        } finally {
            directory.deleteRecursively()
        }
    }
}
