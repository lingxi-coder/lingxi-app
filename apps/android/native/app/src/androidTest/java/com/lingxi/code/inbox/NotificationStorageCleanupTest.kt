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
                for ((op, seen) in listOf(first to 4L, second to 4L, independent to 8L, other to 4L))
                    assertTrue(db.enqueue("test", op, seen))
            }
            InboxStorage(context).use { reopened ->
                assertEquals(first.body.getString("operationId"), reopened.pending("test").first().body.getString("operationId"))
                reopened.reject("test", first, "PREFERENCE_REVISION_CONFLICT")
                assertEquals(listOf(independent.admission, other.admission), reopened.pending("test").map { it.admission })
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
