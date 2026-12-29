package com.lingxi.code.inbox

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

internal data class InboxOutboxSnapshot(
    val owner: String? = null, val revision: Long = -1, val entries: List<InboxOperation> = emptyList(),
)

internal data class InboxWriteResult(val operation: InboxOperation, val rejection: String? = null, val response: InboxItem? = null)

/** Local state and pending writes live in no-backup storage, separately from evictable summaries. */
internal class InboxStorage(context: Context) :
    SQLiteOpenHelper(context, File(context.noBackupFilesDir, "conversation-inbox.db").path, null, 6) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE preferences (owner TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner, name))")
        db.execSQL("CREATE TABLE pages (owner TEXT NOT NULL, cache_key TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(owner, cache_key))")
        db.execSQL("CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, slot TEXT NOT NULL, admission TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, failure TEXT, preference_base INTEGER, preference_parent TEXT)")
        db.execSQL("CREATE INDEX inbox_outbox_owner ON outbox(owner, id)")
        createNotificationDelivery(db)
        createDeliveryExpiryIndex(db)
        createPageAccounting(db)
        createOutboxAccounting(db)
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
        if (oldVersion < 5 && newVersion >= 5) createOutboxAccounting(db)
        if (oldVersion < 6 && newVersion >= 6) createDeliveryExpiryIndex(db)
    }

    private fun createDeliveryExpiryIndex(db: SQLiteDatabase) {
        db.execSQL("CREATE INDEX IF NOT EXISTS notification_delivery_expiry ON notification_delivery(expires)")
    }

    private fun createOutboxAccounting(db: SQLiteDatabase) {
        db.execSQL("CREATE INDEX inbox_outbox_admission ON outbox(owner, admission)")
        db.execSQL("CREATE INDEX inbox_outbox_slot ON outbox(owner, slot, id) WHERE failure IS NULL")
        // A failed row still occupies capacity. The revision tracks changes to the active queue.
        db.execSQL("CREATE TABLE outbox_usage (owner TEXT PRIMARY KEY NOT NULL, entries INTEGER NOT NULL, bytes INTEGER NOT NULL, revision INTEGER NOT NULL)")
        db.execSQL("INSERT INTO outbox_usage SELECT owner, COUNT(*), SUM(bytes), 0 FROM outbox GROUP BY owner")
        db.execSQL("CREATE TRIGGER outbox_added AFTER INSERT ON outbox BEGIN INSERT OR IGNORE INTO outbox_usage VALUES (NEW.owner, 0, 0, 0); UPDATE outbox_usage SET entries = entries + 1, bytes = bytes + NEW.bytes, revision = revision + (NEW.failure IS NULL) WHERE owner = NEW.owner; END")
        db.execSQL("CREATE TRIGGER outbox_deleted AFTER DELETE ON outbox BEGIN UPDATE outbox_usage SET entries = entries - 1, bytes = bytes - OLD.bytes, revision = revision + (OLD.failure IS NULL) WHERE owner = OLD.owner; END")
        db.execSQL("CREATE TRIGGER outbox_status AFTER UPDATE OF failure ON outbox WHEN (NEW.failure IS NULL) != (OLD.failure IS NULL) BEGIN UPDATE outbox_usage SET revision = revision + 1 WHERE owner = NEW.owner; END")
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

    private data class Usage(val count: Int, val bytes: Long, val revision: Long)

    private fun usage(db: SQLiteDatabase, owner: String): Usage = db.rawQuery(
        "SELECT entries, bytes, revision FROM outbox_usage WHERE owner = ?", arrayOf(owner),
    ).use { if (it.moveToFirst()) Usage(it.getInt(0), it.getLong(1), it.getLong(2)) else Usage(0, 0, 0) }

    fun outbox(owner: String): InboxOutboxSnapshot = write { db ->
        InboxOutboxSnapshot(owner, usage(db, owner).revision, pending(db, owner))
    }

    // Apply committed admissions only to the exact snapshot that preceded this transaction.
    // A second writer or an interrupted publication requires a single authoritative reload.
    private fun changed(
        db: SQLiteDatabase, owner: String, previous: InboxOutboxSnapshot, before: Long,
        removed: Set<String>, added: InboxOperation? = null,
    ): InboxOutboxSnapshot {
        val revision = usage(db, owner).revision
        if (previous.owner != owner || previous.revision != before) {
            return InboxOutboxSnapshot(owner, revision, pending(db, owner))
        }
        if (revision == before) return previous
        val entries = previous.entries
        val updated = when {
            removed.isEmpty() && added != null -> entries + added
            added == null && removed.size <= entries.size && entries.take(removed.size).all { it.admission in removed } ->
                if (entries.size == removed.size) emptyList() else entries.subList(removed.size, entries.size)
            else -> buildList {
                entries.filterNotTo(this) { it.admission in removed }
                if (added != null) add(added)
            }
        }
        return InboxOutboxSnapshot(owner, revision, updated)
    }

    private data class Tail(val id: Long, val admission: String, val bytes: Long, val merged: InboxOperation)

    fun enqueue(
        owner: String, operation: InboxOperation, observedPreferencesRevision: Long?, previous: InboxOutboxSnapshot,
    ): InboxOutboxSnapshot? = write { db ->
        // Only a compatible operation at this conversation's tail may be replaced.
        // A manual unread between two reads is part of the write order.
        val preference = operation.action == "preferences"
        val tail = if (preference) null else db.rawQuery(
            "SELECT id, slot, admission, value, bytes FROM outbox WHERE owner = ? AND slot IN (?, ?, ?) AND failure IS NULL ORDER BY id DESC LIMIT 1",
            operation.slot.substringBeforeLast(':').let { arrayOf(owner, "$it:markRead", "$it:markUnread", "$it:preferences") },
        ).use {
            if (it.moveToFirst() && it.getString(1) == operation.slot) {
                val last = InboxOperation(operation.ref, JSONObject(it.getString(3)), it.getString(2))
                last.coalesce(operation)?.let { merged -> Tail(it.getLong(0), last.admission, it.getLong(4), merged) }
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
        } else (tail?.merged ?: operation) to null
        val data = admitted.body.toString()
        val bytes = data.toByteArray().size
        val totals = usage(db, owner)
        val additionalEntries = if (tail == null) 1 else 0
        if (totals.count + additionalEntries > OUTBOX_COUNT || totals.bytes - (tail?.bytes ?: 0L) + bytes > OUTBOX_BYTES) return@write null
        tail?.let { db.delete("outbox", "id = ?", arrayOf(it.id.toString())) }
        db.insertOrThrow("outbox", null, ContentValues().apply {
            put("owner", owner); put("slot", admitted.slot); put("admission", admitted.admission); put("value", data); put("bytes", bytes)
            if (preference) { put("preference_base", observed); put("preference_parent", parent) }
        })
        changed(db, owner, previous, totals.revision, setOfNotNull(tail?.admission), admitted)
    }

    private fun pending(db: SQLiteDatabase, owner: String): List<InboxOperation> = db.rawQuery(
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

    fun settle(owner: String, results: List<InboxWriteResult>, previous: InboxOutboxSnapshot): InboxOutboxSnapshot = write { db ->
        val before = usage(db, owner).revision
        val removed = mutableSetOf<String>()
        for ((operation, reason) in results) {
            if (reason == null) {
                if (db.delete("outbox", "owner = ? AND admission = ?", arrayOf(owner, operation.admission)) > 0)
                    removed.add(operation.admission)
            } else {
                removed.addAll(reject(db, owner, operation, reason))
            }
        }
        changed(db, owner, previous, before, removed)
    }

    private fun reject(db: SQLiteDatabase, owner: String, operation: InboxOperation, reason: String): Set<String> {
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
        for (ids in rejected.chunked(500)) {
            val placeholders = ids.joinToString(",") { "?" }
            db.update("outbox", failure, "owner = ? AND admission IN ($placeholders)", arrayOf(owner, *ids.toTypedArray()))
        }
        return rejected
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
