package com.lingxi.code.inbox

import android.content.Context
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

    @Test fun v1UpgradeKeepsUnstampedObservationsAndExplicitOpens() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = app.cacheDir.resolve("notification-upgrade-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = directory }
        val team = InboxRef("team", "one", "general", 1)
        val exact = NotificationRead(null, "a".repeat(64))
        try {
            NotificationDisk(context).use { disk ->
                val db = disk.writableDatabase
                db.execSQL("DROP TABLE seen")
                db.execSQL("DROP TABLE pending")
                db.execSQL("CREATE TABLE pending(seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL, UNIQUE(owner,source,generation,id))")
                db.execSQL("CREATE INDEX pending_owner ON pending(owner, seq)")
                db.execSQL("INSERT INTO pending(owner,source,generation,id) VALUES('alice','',0,?),('alice',?,1,'m')",
                    arrayOf(exact.id, team.key))
                db.version = 1
            }
            NotificationDisk(context).use { disk ->
                val now = System.currentTimeMillis()
                assertEquals(listOf(exact, NotificationRead(team, "m")), disk.load("alice", now).reads)
                disk.acknowledge("alice", emptyList(), mapOf(exact.id to now + 1000), now, null)
                assertEquals(mapOf(exact.id to now + 1000), disk.load("alice", now).seen)
                assertEquals(listOf(exact), disk.load("alice", now + 2 * NOTIFICATION_HISTORY_MS).reads)
            }
        } finally { directory.deleteRecursively() }
    }

    @Test fun v2UpgradeIndexesExpiryAndBulkPruningPreservesOtherOwnersAndExactReads() {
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
                disk.writableDatabase.execSQL("DROP INDEX seen_expiry")
                disk.writableDatabase.execSQL("DROP INDEX pending_owner_expiry")
                disk.writableDatabase.version = 2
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

    @Test fun v3UpgradeIndexesDrainExpiryWithoutChangingExplicitReadsOrOtherOwners() {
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
                disk.writableDatabase.execSQL("DROP INDEX pending_owner_expiry")
                disk.writableDatabase.version = 3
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

    @Test fun oldNotificationPreferencesAreDeletedWithoutImportingTheirContents() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val prefix = "notification-cleanup-${UUID.randomUUID()}-"
        val old = "notification_center"
        val oldSettings = "notification_settings"
        val current = NotificationLaunch.preferencesName
        val settings = "notification_center_settings"
        val context = object : ContextWrapper(app) {
            override fun getSharedPreferences(name: String, mode: Int) =
                baseContext.getSharedPreferences(prefix + name, mode)
            override fun deleteSharedPreferences(name: String) =
                baseContext.deleteSharedPreferences(prefix + name)
        }
        fun prefs(name: String) = context.getSharedPreferences(name, Context.MODE_PRIVATE)
        fun exists(name: String) = app.dataDir.resolve("shared_prefs/$prefix$name.xml").isFile

        try {
            assertTrue(prefs(old).edit().putBoolean("legacyRemoved", true)
                .putString("account:someone/cache", "old row")
                .putString("device:guest/queue", "old receipt")
                .putString("account:someone/local", "old local notice").commit())
            assertTrue(prefs(oldSettings).edit().putBoolean("enabled", true).commit())
            assertTrue(prefs(current).edit().putLong("startedAt", 123).commit())
            assertTrue(prefs(settings).edit().putBoolean("enabled", true).commit())
            assertTrue(exists(old))
            assertTrue(exists(oldSettings))

            NotificationLaunch.cleanLegacyData(context)
            assertFalse(exists(old))
            assertFalse(exists(oldSettings))
            assertEquals(123L, prefs(current).getLong("startedAt", -1))
            assertFalse(prefs(current).contains("account:someone/cache"))
            assertTrue(prefs(settings).getBoolean("enabled", false))
        } finally {
            for (name in listOf(old, oldSettings, current, settings)) context.deleteSharedPreferences(name)
        }
    }
}
