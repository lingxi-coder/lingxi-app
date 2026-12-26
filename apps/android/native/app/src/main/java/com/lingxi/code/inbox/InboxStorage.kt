package com.lingxi.code.inbox

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Local state and pending writes live in no-backup storage, separately from evictable summaries. */
internal class InboxStorage(context: Context) :
    SQLiteOpenHelper(context, File(context.noBackupFilesDir, "conversation-inbox.db").path, null, 4) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE preferences (owner TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner, name))")
        db.execSQL("CREATE TABLE pages (owner TEXT NOT NULL, cache_key TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(owner, cache_key))")
        db.execSQL("CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, slot TEXT NOT NULL, admission TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, failure TEXT, preference_base INTEGER, preference_parent TEXT)")
        db.execSQL("CREATE INDEX inbox_outbox_owner ON outbox(owner, id)")
        createNotificationDelivery(db)
        createPageAccounting(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) {
            db.execSQL("DROP TABLE IF EXISTS delivery")
            createNotificationDelivery(db)
        }
        if (oldVersion < 3) {
            db.execSQL("ALTER TABLE outbox ADD COLUMN preference_base INTEGER")
            db.execSQL("ALTER TABLE outbox ADD COLUMN preference_parent TEXT")
        }
        if (oldVersion < 4) createPageAccounting(db)
    }

    private fun createPageAccounting(db: SQLiteDatabase) {
        db.execSQL("CREATE INDEX pages_oldest ON pages(touched)")
        db.execSQL("CREATE TABLE page_usage (bytes INTEGER NOT NULL)")
        db.execSQL("INSERT INTO page_usage SELECT COALESCE(SUM(bytes), 0) FROM pages")
        db.execSQL("CREATE TRIGGER page_added AFTER INSERT ON pages BEGIN UPDATE page_usage SET bytes = bytes + NEW.bytes; END")
        db.execSQL("CREATE TRIGGER page_deleted AFTER DELETE ON pages BEGIN UPDATE page_usage SET bytes = bytes - OLD.bytes; END")
    }

    private fun createNotificationDelivery(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE notification_delivery (owner TEXT NOT NULL, event TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(owner, event))")
    }

    fun value(owner: String, name: String): String? = readableDatabase.rawQuery(
        "SELECT value FROM preferences WHERE owner = ? AND name = ?", arrayOf(owner, name),
    ).use { if (it.moveToFirst()) it.getString(0) else null }

    fun consent(owner: String): AssistantConsent = AssistantConsent.load(value(owner, "assistantConsent"))

    fun changeConsent(owner: String, enabled: Boolean): AssistantConsent = write { db ->
        val updated = consent(owner).change(enabled)
        db.replaceOrThrow("preferences", null, ContentValues().apply {
            put("owner", owner); put("name", "assistantConsent"); put("value", updated.json().toString())
        })
        updated
    }

    fun conversationConsents(owner: String): Map<String, AssistantConversationConsent> = readableDatabase.rawQuery(
        "SELECT value FROM preferences WHERE owner = ? AND name LIKE 'assistantConversationConsent:%'", arrayOf(owner),
    ).use { rows ->
        buildMap {
            while (rows.moveToNext()) AssistantConversationConsent.parse(rows.getString(0))?.let { put(it.ref.key, it) }
        }
    }

    fun changeConversationConsent(owner: String, ref: InboxRef, sourceRevision: Long, enabled: Boolean): AssistantConversationConsent = write { db ->
        val name = "assistantConversationConsent:${ref.key}"
        val updated = (value(owner, name)?.let(AssistantConversationConsent::parse)
            ?: AssistantConversationConsent(ref.copy(generation = 0))).change(enabled, sourceRevision)
        db.replaceOrThrow("preferences", null, ContentValues().apply {
            put("owner", owner); put("name", name); put("value", updated.json().toString())
        })
        updated
    }

    fun setValue(owner: String, name: String, value: String?) = write { db ->
        if (value == null) db.delete("preferences", "owner = ? AND name = ?", arrayOf(owner, name))
        else db.replaceOrThrow("preferences", null, ContentValues().apply {
            put("owner", owner); put("name", name); put("value", value)
        })
        Unit
    }

    fun rememberLocal(owner: String, item: InboxItem, op: InboxOperation): InboxItem =
        write { db -> rememberLocal(db, owner, item, op) }

    fun rememberLocalBatch(owner: String, entries: List<Pair<InboxItem, InboxOperation>>): Map<String, InboxItem> =
        write { db -> entries.associate { (row, op) -> row.key to rememberLocal(db, owner, row, op) } }

    private fun rememberLocal(db: SQLiteDatabase, owner: String, item: InboxItem, op: InboxOperation): InboxItem {
        val name = "local:${item.key}"
        val current = db.rawQuery("SELECT value FROM preferences WHERE owner = ? AND name = ?", arrayOf(owner, name)).use {
            if (it.moveToFirst()) InboxItem.parse(JSONObject(it.getString(0))) else null
        }
        val currentPersonal = current?.takeIf { it.ref == item.ref }
        val changed = op.apply(item.withLocalState(currentPersonal))
        db.replaceOrThrow("preferences", null, ContentValues().apply {
            put("owner", owner); put("name", name); put("value", changed.json().toString())
        })
        return changed
    }

    fun cache(owner: String, cacheKey: String, page: JSONObject, verifiedAt: Long) = write { db ->
        val data = page.toString()
        val bytes = data.toByteArray().size
        if (bytes > CACHE_BYTES) return@write
        // REPLACE can suppress the old row's delete trigger. Explicit delete
        // also preserves the previous tie-break rule of a fresh rowid.
        db.delete("pages", "owner = ? AND cache_key = ?", arrayOf(owner, cacheKey))
        db.insertOrThrow("pages", null, ContentValues().apply {
            put("owner", owner); put("cache_key", cacheKey); put("value", data)
            put("bytes", bytes); put("touched", verifiedAt)
        })
        var excess = db.rawQuery("SELECT bytes FROM page_usage", null).use { it.moveToFirst(); it.getLong(0) } - CACHE_BYTES
        while (excess > 0) {
            val evictions = mutableListOf<String>()
            db.rawQuery("SELECT rowid, bytes FROM pages ORDER BY touched, rowid LIMIT 64", null).use { entries ->
                while (excess > 0 && entries.moveToNext()) {
                    evictions.add(entries.getLong(0).toString())
                    excess -= entries.getLong(1)
                }
            }
            check(evictions.isNotEmpty()) { "Inconsistent inbox page usage" }
            evictions.forEach { db.delete("pages", "rowid = ?", arrayOf(it)) }
        }
    }

    data class VerifiedPage(val value: JSONObject, val verifiedAt: Long)

    fun cached(owner: String, cacheKey: String, now: Long): VerifiedPage? = readableDatabase.rawQuery(
        "SELECT value, touched FROM pages WHERE owner = ? AND cache_key = ?", arrayOf(owner, cacheKey),
    ).use {
        if (it.moveToFirst() && isCloudInboxLeaseFresh(it.getLong(1), now)) VerifiedPage(JSONObject(it.getString(0)), it.getLong(1))
        else null
    }

    fun purgePages(owner: String) {
        writableDatabase.delete("pages", "owner = ?", arrayOf(owner))
    }

    fun enqueue(owner: String, operation: InboxOperation, observedPreferencesRevision: Long? = null): Boolean = write { db ->
        // Only a compatible operation at this conversation's tail may be replaced.
        // A manual unread between two reads is part of the write order.
        val preference = operation.action == "preferences"
        val tail = if (preference) null else db.rawQuery(
            "SELECT id, slot, admission, value FROM outbox WHERE owner = ? AND slot LIKE ? ESCAPE '!' AND failure IS NULL ORDER BY id DESC LIMIT 1",
            arrayOf(owner, operation.slot.substringBeforeLast(':').replace("_", "!_") + ":%"),
        ).use {
            if (it.moveToFirst() && it.getString(1) == operation.slot) {
                val previous = InboxOperation(operation.ref, JSONObject(it.getString(3)), it.getString(2))
                previous.coalesce(operation)?.let { merged -> Triple(it.getLong(0), previous, merged) }
            } else null
        }
        val observed = observedPreferencesRevision ?: operation.body.optLong("expectedPreferencesRevision")
        val (admitted, parent) = if (preference) db.rawQuery(
            "SELECT value, admission, preference_base FROM outbox WHERE owner = ? AND slot = ? AND failure IS NULL ORDER BY id DESC LIMIT 1",
            arrayOf(owner, operation.slot),
        ).use { rows ->
            if (!rows.moveToFirst()) operation to null
            else operation.queuedPreference(observed, InboxOperation(operation.ref, JSONObject(rows.getString(0)), rows.getString(1)),
                if (rows.isNull(2)) null else rows.getLong(2))
        } else (tail?.third ?: operation) to null
        val data = admitted.body.toString()
        val bytes = data.toByteArray().size
        val totals = db.rawQuery(
            "SELECT COUNT(*), COALESCE(SUM(bytes), 0) FROM outbox WHERE owner = ?", arrayOf(owner),
        ).use { it.moveToFirst(); it.getInt(0) to it.getLong(1) }
        val replacedBytes = tail?.second?.body?.toString()?.toByteArray()?.size ?: 0
        val additionalEntries = if (tail == null) 1 else 0
        if (totals.first + additionalEntries > OUTBOX_COUNT || totals.second - replacedBytes + bytes > OUTBOX_BYTES) return@write false
        tail?.let { db.delete("outbox", "id = ?", arrayOf(it.first.toString())) }
        db.insertOrThrow("outbox", null, ContentValues().apply {
            put("owner", owner); put("slot", admitted.slot); put("admission", admitted.admission); put("value", data); put("bytes", bytes)
            if (preference) { put("preference_base", observed); put("preference_parent", parent) }
        })
        true
    }

    fun pending(owner: String): List<InboxOperation> = readableDatabase.rawQuery(
        "SELECT value, admission FROM outbox WHERE owner = ? AND failure IS NULL ORDER BY id", arrayOf(owner),
    ).use {
        buildList {
            while (it.moveToNext()) {
                val body = JSONObject(it.getString(0))
                val ref = InboxRef.fromKey(body.getString("key"), body.getLong("generation")) ?: error("Invalid persisted inbox key")
                val admission = it.getString(1)
                if (body.optString("action") == "preferences" && !body.has("operationId")) body.put("operationId", admission)
                add(InboxOperation(ref, body, admission))
            }
        }
    }

    fun acknowledge(owner: String, operation: InboxOperation) {
        writableDatabase.delete("outbox", "owner = ? AND admission = ?", arrayOf(owner, operation.admission))
    }

    fun reject(owner: String, operation: InboxOperation, reason: String) = write { db ->
        val failure = ContentValues().apply { put("failure", reason) }
        val rejected = mutableSetOf(operation.admission)
        if (operation.action == "preferences" && reason in setOf("OPERATION_CONFLICT", "PREFERENCE_REVISION_CONFLICT")) {
            db.rawQuery("SELECT admission, preference_parent, preference_base FROM outbox WHERE owner = ? AND slot = ? AND failure IS NULL ORDER BY id",
                arrayOf(owner, operation.slot)).use { rows ->
                var previous: String? = null
                while (rows.moveToNext()) {
                    val id = rows.getString(0)
                    val parent = if (rows.isNull(2)) previous else rows.getString(1)
                    if (parent != null && parent in rejected) rejected.add(id)
                    previous = id
                }
            }
        }
        for (id in rejected) db.update("outbox", failure, "owner = ? AND admission = ?", arrayOf(owner, id))
    }

    fun hasRejected(owner: String): Boolean = readableDatabase.rawQuery(
        "SELECT 1 FROM outbox WHERE owner = ? AND failure IS NOT NULL LIMIT 1", arrayOf(owner),
    ).use { it.moveToFirst() }

    fun clearRejected(owner: String) {
        writableDatabase.delete("outbox", "owner = ? AND failure IS NOT NULL", arrayOf(owner))
    }

    fun delivered(owner: String, event: String, now: Long): Boolean = readableDatabase.rawQuery(
        "SELECT 1 FROM notification_delivery WHERE owner = ? AND event = ? AND expires > ?",
        arrayOf(owner, event, now.toString()),
    ).use { it.moveToFirst() }

    fun recordDelivery(owner: String, event: String, now: Long) = write { db ->
        db.delete("notification_delivery", "expires <= ?", arrayOf(now.toString()))
        db.insertWithOnConflict("notification_delivery", null, ContentValues().apply {
            put("owner", owner); put("event", event); put("expires", now + 7L * 24 * 60 * 60 * 1_000)
        }, SQLiteDatabase.CONFLICT_IGNORE)
        Unit
    }

    private fun <T> write(action: (SQLiteDatabase) -> T): T {
        val db = writableDatabase
        db.beginTransaction()
        return try {
            action(db).also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }

    companion object {
        private const val CACHE_BYTES = 16 * 1024 * 1024
        internal const val OUTBOX_BYTES = 16 * 1024 * 1024
        internal const val OUTBOX_COUNT = 10_000
    }
}

internal fun InboxItem.withLocalState(previous: InboxItem?): InboxItem {
    if (previous == null || previous.ref != ref) return this
    val through = maxOf(readThrough, previous.readThrough)
    return copy(
        readThrough = through,
        manualUnread = previous.manualUnread,
        manualUnreadRevision = previous.manualUnreadRevision,
        archived = previous.archived, pinOrder = previous.pinOrder, notificationMode = previous.notificationMode,
        notificationModeBeforeMute = previous.notificationModeBeforeMute,
        preferencesRevision = previous.preferencesRevision,
        unreadCount = if (ref.kind == "assistant") (sourceCursor - maxOf(baselineCursor, through)).coerceIn(0, 100).toInt() else unreadCount,
    )
}

internal fun JSONArray.inboxItems(): List<InboxItem> = (0 until length()).mapNotNull {
    optJSONObject(it)?.let(InboxItem::parse)
}
