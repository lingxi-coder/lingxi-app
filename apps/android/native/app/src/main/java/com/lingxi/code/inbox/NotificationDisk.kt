package com.lingxi.code.inbox

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

internal data class NotificationRead(val ref: InboxRef?, val id: String) {
    fun request(batch: List<NotificationRead>): JSONObject = if (ref == null)
        JSONObject().put("action", "notificationSeen").put("ids", JSONArray(batch.map { it.id }))
    else JSONObject().put("action", "notificationObserved").put("key", ref.key)
        .put("generation", ref.generation).put("messageIds", JSONArray(batch.map { it.id }))
}

internal data class LeasedNotification(val entry: NotificationEntry, val at: Long)

internal data class SavedNotifications(val cloud: List<LeasedNotification>, val local: List<NotificationEntry>,
    val reads: List<NotificationRead>, val count: Int, val countAt: Long)

internal data class NotificationCountLease(val count: Int, val at: Long)

internal interface NotificationStorage {
    fun load(owner: String, now: Long): SavedNotifications
    fun reads(owner: String, commands: List<NotificationRead>, add: Boolean)
    fun entries(owner: String, rows: List<LeasedNotification>, removed: Set<String>, local: Boolean = false, reset: Boolean = false, badge: NotificationCountLease? = null)
}

internal class NotificationDisk(context: Context) :
    SQLiteOpenHelper(context, File(context.noBackupFilesDir, "notifications.db").path, null, 1), NotificationStorage {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE entries(owner TEXT NOT NULL, id TEXT NOT NULL, local INTEGER NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner,id))")
        db.execSQL("CREATE TABLE pending(seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL, UNIQUE(owner,source,generation,id))")
        db.execSQL("CREATE INDEX pending_owner ON pending(owner, seq)")
        db.execSQL("CREATE TABLE badges(owner TEXT PRIMARY KEY, count INTEGER NOT NULL, at INTEGER NOT NULL)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    override fun load(owner: String, now: Long): SavedNotifications {
        val db = writableDatabase
        db.delete("entries", "owner=? AND ((local=0 AND at<=?) OR (local=1 AND at<=?))",
            arrayOf(owner, (now - CLOUD_INBOX_AUTHORIZATION_MS).toString(), (now - 30 * 86_400_000L).toString()))
        val cloud = mutableListOf<LeasedNotification>()
        val local = mutableListOf<NotificationEntry>()
        db.rawQuery("SELECT local,at,value FROM entries WHERE owner=?", arrayOf(owner)).use { rows ->
            while (rows.moveToNext()) {
                val entry = NotificationEntry.parse(JSONObject(rows.getString(2))) ?: continue
                if (rows.getInt(0) == 1) local.add(entry)
                else if (isCloudInboxLeaseFresh(rows.getLong(1), now)) cloud.add(LeasedNotification(entry, rows.getLong(1)))
            }
        }
        val reads = db.rawQuery("SELECT source,generation,id FROM pending WHERE owner=? ORDER BY seq", arrayOf(owner)).use { rows ->
            buildList { while (rows.moveToNext()) add(NotificationRead(InboxRef.fromKey(rows.getString(0), rows.getLong(1)), rows.getString(2))) }
        }
        val badge = db.rawQuery("SELECT count,at FROM badges WHERE owner=?", arrayOf(owner)).use { row ->
            if (row.moveToFirst() && isCloudInboxLeaseFresh(row.getLong(1), now)) row.getInt(0) to row.getLong(1) else 0 to 0L
        }
        return SavedNotifications(cloud, local, reads, badge.first, badge.second)
    }

    override fun reads(owner: String, commands: List<NotificationRead>, add: Boolean) = transaction { db ->
        commands.forEach { read ->
            val source = read.ref?.key.orEmpty()
            val generation = read.ref?.generation ?: 0L
            if (add) db.execSQL("INSERT OR IGNORE INTO pending(owner,source,generation,id) VALUES(?,?,?,?)",
                arrayOf<Any>(owner, source, generation, read.id))
            else db.delete("pending", "owner=? AND source=? AND generation=? AND id=?", arrayOf(owner, source, generation.toString(), read.id))
        }
    }

    override fun entries(owner: String, rows: List<LeasedNotification>, removed: Set<String>, local: Boolean, reset: Boolean, badge: NotificationCountLease?) = transaction { db ->
        if (reset) db.delete("entries", "owner=? AND local=0", arrayOf(owner))
        removed.forEach { db.delete("entries", "owner=? AND id=?", arrayOf(owner, it)) }
        rows.forEach { (entry, at) ->
            db.replaceOrThrow("entries", null, ContentValues().apply {
                put("owner", owner)
                put("id", entry.id)
                put("local", if (local) 1 else 0)
                put("at", at)
                put("value", entry.json().toString())
            })
        }
        if (badge != null) db.execSQL("INSERT OR REPLACE INTO badges(owner,count,at) VALUES(?,?,?)", arrayOf<Any>(owner, badge.count, badge.at))
    }

    private fun transaction(write: (SQLiteDatabase) -> Unit) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            write(db)
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }
}
