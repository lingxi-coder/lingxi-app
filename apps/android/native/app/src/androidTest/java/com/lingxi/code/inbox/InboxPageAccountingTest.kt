package com.lingxi.code.inbox

import android.content.ContextWrapper
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class InboxPageAccountingTest {
    @Test fun migrationOverwriteTieEvictionPurgeAndRollbackKeepUsageExact() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val folder = app.cacheDir.resolve("page-cache-${UUID.randomUUID()}").apply { mkdirs() }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = folder }
        try {
            InboxStorage(context).use { store ->
                val db = store.writableDatabase
                // Replay the v3 -> v4 migration over old pages without writing large payloads.
                db.execSQL("DROP TRIGGER page_added")
                db.execSQL("DROP TRIGGER page_deleted")
                db.execSQL("DROP TABLE page_usage")
                db.execSQL("DROP INDEX pages_oldest")
                db.execSQL("INSERT INTO pages VALUES ('a','first','{}',2,1), ('b','second','{}',2,1), ('a','large','{}',16777207,2)")
                store.onUpgrade(db, 3, 4)
                fun total(): Long = db.rawQuery("SELECT bytes, (SELECT SUM(bytes) FROM pages) FROM page_usage", null).use {
                    assertTrue(it.moveToFirst())
                    assertEquals(it.getLong(1), it.getLong(0))
                    it.getLong(0)
                }
                assertEquals(16_777_211L, total())
                store.cache("a", "first", JSONObject(), 1)
                store.cache("b", "new", JSONObject().put("k", 1), 3)
                assertEquals(16_777_216L, total())
                db.rawQuery("SELECT cache_key FROM pages WHERE owner = 'b'", null).use {
                    assertTrue(it.moveToFirst())
                    assertEquals("new", it.getString(0))
                    assertEquals(1, it.count)
                }
                db.beginTransaction()
                try {
                    store.purgePages("b")
                    assertEquals(16_777_209L, total())
                } finally { db.endTransaction() }
                assertEquals(16_777_216L, total())
                store.purgePages("b")
                assertEquals(16_777_209L, total())
                store.purgePages("a")
                assertEquals(0L, total())
            }
        } finally { folder.deleteRecursively() }
    }
}
