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
    val reads: List<NotificationRead>, val count: Int, val countAt: Long, val seen: Map<String, Long> = emptyMap())

internal data class NotificationCountLease(val count: Int, val at: Long)

internal interface NotificationStorage {
    fun load(owner: String, now: Long): SavedNotifications
    fun localEntries(owner: String, ids: Set<String>, now: Long): List<NotificationEntry>
    fun entries(owner: String, rows: List<LeasedNotification>, removed: Set<String>, local: Boolean = false, reset: Boolean = false, badge: NotificationCountLease? = null)
    fun admit(owner: String, commands: List<NotificationRead>, now: Long): Set<NotificationRead>
    fun acknowledge(owner: String, commands: List<NotificationRead>, seen: Map<String, Long>, now: Long, badge: NotificationCountLease?)
}

internal const val NOTIFICATION_HISTORY_MS = 30 * 86_400_000L
internal const val NOTIFICATION_OBSERVATION_LIMIT = 5_000

internal class NotificationDisk(context: Context) :
    SQLiteOpenHelper(context, File(context.noBackupFilesDir, "notifications.db").path, null, 2), NotificationStorage {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE entries(owner TEXT NOT NULL, id TEXT NOT NULL, local INTEGER NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner,id))")
        db.execSQL("CREATE TABLE pending(seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL, queuedAt INTEGER NOT NULL, UNIQUE(owner,source,generation,id))")
        db.execSQL("CREATE INDEX pending_owner ON pending(owner, seq)")
        createObservationExpiryIndex(db)
        db.execSQL("CREATE TABLE badges(owner TEXT PRIMARY KEY, count INTEGER NOT NULL, at INTEGER NOT NULL)")
        createSeen(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        db.execSQL("ALTER TABLE pending ADD COLUMN queuedAt INTEGER NOT NULL DEFAULT 0")
        db.execSQL("UPDATE pending SET queuedAt = ? WHERE source != ''", arrayOf<Any>(System.currentTimeMillis()))
        createObservationExpiryIndex(db)
        createSeen(db)
    }

    private fun createObservationExpiryIndex(db: SQLiteDatabase) =
        db.execSQL("CREATE INDEX pending_origin_expiry ON pending(queuedAt) WHERE source!=''")

    private fun createSeen(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE seen(owner TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(owner,id))")
        db.execSQL("CREATE INDEX seen_owner_expiry ON seen(owner, expires)")
    }

    override fun load(owner: String, now: Long): SavedNotifications {
        val db = writableDatabase
        db.delete("entries", "owner=? AND ((local=0 AND at<=?) OR (local=1 AND at<=?))",
            arrayOf(owner, (now - CLOUD_INBOX_AUTHORIZATION_MS).toString(), (now - NOTIFICATION_HISTORY_MS).toString()))
        val cloud = mutableListOf<LeasedNotification>()
        val local = mutableListOf<NotificationEntry>()
        db.rawQuery("SELECT local,at,value FROM entries WHERE owner=?", arrayOf(owner)).use { rows ->
            while (rows.moveToNext()) {
                val entry = NotificationEntry.parse(JSONObject(rows.getString(2))) ?: continue
                if (rows.getInt(0) == 1) local.add(entry)
                else if (isCloudInboxLeaseFresh(rows.getLong(1), now)) cloud.add(LeasedNotification(entry, rows.getLong(1)))
            }
        }
        pruneObservations(db, owner, now)
        val reads = db.rawQuery("SELECT source,generation,id FROM pending WHERE owner=? ORDER BY seq", arrayOf(owner)).use { rows ->
            buildList { while (rows.moveToNext()) add(NotificationRead(InboxRef.fromKey(rows.getString(0), rows.getLong(1)), rows.getString(2))) }
        }
        val seen = db.rawQuery("SELECT id,expires FROM seen WHERE owner=? AND expires>?", arrayOf(owner, now.toString())).use { rows ->
            buildMap { while (rows.moveToNext()) put(rows.getString(0), rows.getLong(1)) }
        }
        val badge = db.rawQuery("SELECT count,at FROM badges WHERE owner=?", arrayOf(owner)).use { row ->
            if (row.moveToFirst() && isCloudInboxLeaseFresh(row.getLong(1), now)) row.getInt(0) to row.getLong(1) else 0 to 0L
        }
        return SavedNotifications(cloud, local, reads, badge.first, badge.second, seen)
    }

    override fun localEntries(owner: String, ids: Set<String>, now: Long): List<NotificationEntry> {
        if (ids.isEmpty()) return emptyList()
        val placeholders = ids.joinToString(",") { "?" }
        return readableDatabase.rawQuery(
            "SELECT value FROM entries WHERE owner=? AND local=1 AND at>? AND id IN ($placeholders)",
            (listOf(owner, (now - NOTIFICATION_HISTORY_MS).toString()) + ids).toTypedArray(),
        ).use { rows ->
            buildList {
                while (rows.moveToNext()) NotificationEntry.parse(JSONObject(rows.getString(0)))?.let(::add)
            }
        }
    }

    override fun admit(owner: String, commands: List<NotificationRead>, now: Long): Set<NotificationRead> = transaction { db ->
        commands.forEach { read ->
            db.execSQL("INSERT OR IGNORE INTO pending(owner,source,generation,id,queuedAt) VALUES(?,?,?,?,?)",
                arrayOf<Any>(owner, read.ref?.key.orEmpty(), read.ref?.generation ?: 0L, read.id, now))
        }
        pruneObservations(db, owner, now)
    }

    private fun pruneObservations(db: SQLiteDatabase, owner: String, now: Long): Set<NotificationRead> {
        val observed = mutableSetOf<NotificationRead>()
        val cutoff = now - NOTIFICATION_HISTORY_MS
        db.rawQuery(
            """SELECT seq,source,generation,id FROM pending WHERE owner=? AND source!='' AND
                (queuedAt<=? OR seq IN (SELECT seq FROM pending WHERE owner=? AND source!='' ORDER BY seq DESC LIMIT -1 OFFSET ?))""",
            arrayOf(owner, cutoff.toString(), owner, NOTIFICATION_OBSERVATION_LIMIT.toString()),
        ).use { rows ->
            val remove = mutableListOf<String>()
            while (rows.moveToNext()) {
                InboxRef.fromKey(rows.getString(1), rows.getLong(2))?.let { observed.add(NotificationRead(it, rows.getString(3))) }
                remove.add(rows.getLong(0).toString())
            }
            remove.forEach { db.delete("pending", "seq=?", arrayOf(it)) }
        }
        db.delete("pending", "source!='' AND queuedAt<=?", arrayOf(cutoff.toString()))
        return observed
    }

    override fun acknowledge(
        owner: String, commands: List<NotificationRead>, seen: Map<String, Long>, now: Long, badge: NotificationCountLease?,
    ) = transaction { db ->
        commands.forEach { read ->
            val source = read.ref?.key.orEmpty()
            val generation = read.ref?.generation ?: 0L
            db.delete("pending", "owner=? AND source=? AND generation=? AND id=?", arrayOf(owner, source, generation.toString(), read.id))
        }
        db.delete("seen", "expires<=?", arrayOf(now.toString()))
        seen.forEach { (id, expires) ->
            db.execSQL("INSERT OR REPLACE INTO seen(owner,id,expires) VALUES(?,?,?)", arrayOf<Any>(owner, id, expires))
        }
        if (badge != null) writeBadge(db, owner, badge)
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
        if (badge != null) writeBadge(db, owner, badge)
    }

    private fun writeBadge(db: SQLiteDatabase, owner: String, badge: NotificationCountLease) =
        db.execSQL("INSERT OR REPLACE INTO badges(owner,count,at) VALUES(?,?,?)", arrayOf<Any>(owner, badge.count, badge.at))

    private fun <T> transaction(write: (SQLiteDatabase) -> T): T {
        val db = writableDatabase
        db.beginTransaction()
        return try {
            write(db).also { db.setTransactionSuccessful() }
        } finally { db.endTransaction() }
    }
}
