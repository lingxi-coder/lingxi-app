package com.lingxi.code.inbox

import org.json.JSONObject
import java.util.UUID
import java.util.Locale
import java.text.Normalizer

internal data class InboxRef(val kind: String, val sourceId: String, val conversationId: String, val generation: Long) {
    val key: String get() = "$kind:$sourceId:$conversationId"

    fun isValid(): Boolean = kind in kinds && safeId.matches(sourceId) && safeId.matches(conversationId) && generation >= 0

    companion object {
        private val kinds = setOf("assistant", "team", "service")
        private val safeId = Regex("[A-Za-z0-9_-]{1,128}")

        fun fromKey(key: String, generation: Long): InboxRef? {
            val parts = key.split(':')
            if (parts.size != 3) return null
            return InboxRef(parts[0], parts[1], parts[2], generation).takeIf { it.isValid() }
        }
    }
}

internal enum class InboxFilter(val wire: String) { All("all"), Unread("unread"), Attention("attention"), Archived("archived") }

internal fun inboxTitleSort(text: String): String =
    Normalizer.normalize(text.trim(), Normalizer.Form.NFKC).lowercase(Locale.ROOT)

internal fun inboxSearchText(input: String) = input.take(120).let {
    if (it.lastOrNull()?.isHighSurrogate() == true) it.dropLast(1) else it
}

internal data class InboxQuery(
    val filter: InboxFilter = InboxFilter.All, val category: String? = null, val search: String = "",
    val archivedOnly: Boolean = false,
) {
    val searchPrefix = inboxSearchText(inboxTitleSort(search))
    val archived get() = archivedOnly || filter == InboxFilter.Archived

    /** Only the normal, rank-ordered list has a movable pinned section. */
    fun pinnedCount(listed: List<InboxItem>): Int {
        if (searchPrefix.isNotEmpty()) return 0
        val firstRecent = listed.indexOfFirst { it.pinOrder == null }
        return if (firstRecent == -1) listed.size else firstRecent
    }

    fun listed(rows: List<InboxItem>): List<InboxItem> {
        val matching = rows.filter { it.matches(this) }
        if (searchPrefix.isEmpty()) return matching
        return matching.sortedWith(compareBy<InboxItem> { inboxTitleSort(it.title) }.thenBy { it.key })
    }
}
internal data class InboxCursor(val lastActivityAt: Long, val key: String, val pinOrder: Long? = null, val titleSort: String? = null) {
    fun json() = JSONObject().put("lastActivityAt", lastActivityAt).put("key", key).put("pinOrder", pinOrder ?: JSONObject.NULL)
        .apply { titleSort?.let { put("titleSort", it) } }
}

internal data class ConversationUnread(val count: Int, val manual: Boolean = false) {
    val active get() = count > 0 || manual
}

internal data class InboxItem(
    val ref: InboxRef,
    val category: String,
    val title: String,
    val preview: String = "",
    val lastActivityAt: Long = 0,
    val sourceCursor: Long = 0,
    val sourceRevision: Long = 0,
    val readThrough: Long = 0,
    val unreadCount: Int = 0,
    val mentionCount: Int = 0,
    val pendingActionCount: Int = 0,
    val pendingActionRevision: Long? = null,
    val pendingActionAt: Long? = null,
    val failureAt: Long? = null,
    val failureRevision: Long? = null,
    val conversationSummarySync: Boolean? = null,
    val attentionKind: String? = null,
    val state: String = "",
    val manualUnread: Boolean = false,
    val manualUnreadRevision: Long = 0,
    val stateRevision: Long = 0,
    val preferencesRevision: Long = 0,
    val pinOrder: Long? = null,
    val notificationMode: String = "mentions",
    val archived: Boolean = false,
    val offline: Boolean = false,
    val localOnly: Boolean = false,
    val context: String = "",
    val peerUid: String? = null,
    val remoteHostId: String? = null,
    val baselineCursor: Long = 0,
    val previewRecalled: Boolean = false,
    val notificationModeBeforeMute: String? = null,
    val conversationKind: String? = null,
) {
    val key get() = ref.key
    val restoredNotificationMode get() = notificationModeBeforeMute ?: "mentions"
    val unread get() = manualUnread || unreadCount > 0
    val unreadBadge get() = ConversationUnread(unreadCount, manualUnread)

    /** Page, GET and mutation replies can finish out of order. A recipient count belongs to its source and personal revisions. */
    fun mergeTeamSnapshot(previous: InboxItem?): InboxItem {
        if (ref.kind != "team" || previous == null || previous.key != key) return this
        if (ref.generation != previous.ref.generation) return if (ref.generation > previous.ref.generation) this else previous
        val current = if (sourceRevision >= previous.sourceRevision && sourceCursor >= previous.sourceCursor &&
            stateRevision >= previous.stateRevision && manualUnreadRevision >= previous.manualUnreadRevision &&
            preferencesRevision >= previous.preferencesRevision && readThrough >= previous.readThrough) this else previous
        val through = maxOf(readThrough, previous.readThrough)
        return if (through == current.readThrough) current else current.copy(readThrough = through,
            unreadCount = if (through >= current.sourceCursor) 0 else current.unreadCount,
            mentionCount = if (through >= current.sourceCursor) 0 else current.mentionCount)
    }
    val attention get() = pendingActionCount > 0 || mentionCount > 0 || !attentionKind.isNullOrEmpty()
    val needsBadge get() = !archived && (attention || unread)

    fun matches(query: InboxQuery): Boolean {
        if (query.category == "messages" && (category != "friend" || ref.kind != "team" || ref.conversationId != "friend_chat" ||
                conversationKind != null && conversationKind != "dm")) return false
        if (query.category != null && query.category != "messages" && query.category != category) return false
        if (query.archived && !archived) return false
        val matchesFilter = when (query.filter) {
            InboxFilter.All, InboxFilter.Archived -> archived == query.archived
            InboxFilter.Unread -> unread
            InboxFilter.Attention -> attention
        }
        if (!matchesFilter) return false
        val searchPrefix = query.searchPrefix
        return searchPrefix.isEmpty() || inboxTitleSort(title).startsWith(searchPrefix)
    }

    fun json(): JSONObject = JSONObject()
        .put("schemaVersion", 1)
        .put("key", key)
        .put("ref", JSONObject().put("kind", ref.kind).put("sourceId", ref.sourceId)
            .put("conversationId", ref.conversationId).put("generation", ref.generation))
        .put("category", category).put("title", title).put("preview", preview)
        .apply { if (previewRecalled) put("previewRecalled", true) }
        .put("lastActivityAt", lastActivityAt).put("sourceCursor", sourceCursor).put("sourceRevision", sourceRevision)
        .put("readThrough", readThrough).put("unreadCount", unreadCount).put("mentionCount", mentionCount)
        .put("pendingActionCount", pendingActionCount).put("pendingActionRevision", pendingActionRevision ?: JSONObject.NULL)
        .put("pendingActionAt", pendingActionAt ?: JSONObject.NULL).put("failureAt", failureAt ?: JSONObject.NULL)
        .put("failureRevision", failureRevision ?: JSONObject.NULL).put("attentionKind", attentionKind ?: JSONObject.NULL)
        .put("state", state).put("manualUnread", manualUnread).put("manualUnreadRevision", manualUnreadRevision)
        .put("stateRevision", stateRevision).put("preferencesRevision", preferencesRevision).put("pinOrder", pinOrder ?: JSONObject.NULL)
        .put("notificationMode", notificationMode).putOpt("notificationModeBeforeMute", notificationModeBeforeMute)
        .put("archived", archived).put("offline", offline)
        .put("conversationKind", conversationKind ?: JSONObject.NULL).put("peerUid", peerUid ?: JSONObject.NULL).put("remoteHostId", remoteHostId ?: JSONObject.NULL).put("localOnly", localOnly).put("context", context).put("baselineCursor", baselineCursor)

    companion object {
        val ordering = compareBy<InboxItem> { it.pinOrder ?: Long.MAX_VALUE }
            .thenByDescending { it.lastActivityAt }.thenBy { it.key }

        fun parse(json: JSONObject): InboxItem? {
            if (json.optInt("schemaVersion") != 1) return null
            val ref = json.optJSONObject("ref") ?: return null
            val parsed = InboxRef(ref.optString("kind"), ref.optString("sourceId"), ref.optString("conversationId"), ref.optLong("generation", -1))
            if (!parsed.isValid() || json.optString("key") != parsed.key) return null
            val category = json.optString("category")
            if (category !in setOf(parsed.kind, "friend") || category == "friend" && parsed.kind != "team") return null
            return InboxItem(
                ref = parsed, category = category, title = json.optString("title").take(240), preview = json.optString("preview").take(320),
                previewRecalled = json.optBoolean("previewRecalled"),
                lastActivityAt = json.optLong("lastActivityAt"), sourceCursor = json.optLong("sourceCursor"),
                sourceRevision = json.optLong("sourceRevision"), readThrough = json.optLong("readThrough"),
                unreadCount = json.optInt("unreadCount").coerceIn(0, 100), mentionCount = json.optInt("mentionCount").coerceIn(0, 100),
                pendingActionCount = json.optInt("pendingActionCount").coerceIn(0, 100),
                pendingActionRevision = json.nullableLong("pendingActionRevision"), pendingActionAt = json.nullableLong("pendingActionAt"),
                failureAt = json.nullableLong("failureAt"), failureRevision = json.nullableLong("failureRevision"),
                attentionKind = json.nullableString("attentionKind"),
                state = json.optString("state"), manualUnread = json.optBoolean("manualUnread"),
                manualUnreadRevision = json.optLong("manualUnreadRevision"), stateRevision = json.optLong("stateRevision"),
                preferencesRevision = json.optLong("preferencesRevision"),
                pinOrder = json.optLong("pinOrder").takeIf { !json.isNull("pinOrder") },
                notificationMode = json.optString("notificationMode", "mentions"), archived = json.optBoolean("archived"),
                notificationModeBeforeMute = json.nullableString("notificationModeBeforeMute")?.takeIf { it == "all" || it == "mentions" },
                offline = json.optBoolean("offline"), localOnly = json.optBoolean("localOnly"), context = json.optString("context").ifBlank { json.optString("sourceLabel") },
                baselineCursor = json.optLong("baselineCursor"), peerUid = json.nullableString("peerUid"), conversationKind = json.nullableString("conversationKind"), remoteHostId = json.nullableString("remoteHostId"),
            )
        }
    }
}

internal fun JSONObject.nullableString(key: String): String? = if (isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }
internal fun JSONObject.nullableLong(key: String): Long? = (opt(key) as? Number)?.toLong()?.takeIf { it >= 0 }

internal const val CLOUD_INBOX_AUTHORIZATION_MS = 5 * 60 * 1_000L
internal fun cloudInboxRenewalAt(account: Long, visible: Sequence<Long>, lastAttempt: Long): Long {
    val oldest = minOf(account, visible.minOrNull() ?: account)
    return maxOf(oldest + CLOUD_INBOX_AUTHORIZATION_MS - 30_000, lastAttempt + 15_000)
}

internal fun isCloudInboxLeaseFresh(verifiedAt: Long, now: Long): Boolean =
    verifiedAt > 0 && now >= verifiedAt && now - verifiedAt < CLOUD_INBOX_AUTHORIZATION_MS

internal data class TeamUnreadSignal(val revision: Long, val team: String?)

internal data class TeamUnreadRefresh(val full: Boolean, val teams: Set<String>)

internal fun teamUnreadChanges(previous: Map<String, Long>?, current: Map<String, TeamUnreadSignal>): TeamUnreadRefresh {
    if (previous == null || previous.keys.any { it !in current }) return TeamUnreadRefresh(true, emptySet())
    val teams = mutableSetOf<String>()
    for ((shard, signal) in current) {
        val old = previous[shard] ?: 0
        if (signal.revision == old) continue
        if (signal.revision != old + 1 || signal.team.isNullOrEmpty()) return TeamUnreadRefresh(true, emptySet())
        teams.add(signal.team)
    }
    return TeamUnreadRefresh(false, teams)
}

internal data class InboxOperation(val ref: InboxRef, val body: JSONObject, val admission: String = UUID.randomUUID().toString()) {
    val action: String get() = body.getString("action")
    val slot: String get() = "${ref.key}:${ref.generation}:$action"

    fun coalesce(new: InboxOperation): InboxOperation? {
        if (slot != new.slot) return null
        if (action == "markRead" && (
                body.getLong("manualUnreadRevision") != new.body.getLong("manualUnreadRevision") ||
                    body.optBoolean("preserveManualUnread") != new.body.optBoolean("preserveManualUnread") ||
                    body.nullableLong("observedPendingActionRevision") != new.body.nullableLong("observedPendingActionRevision") ||
                    body.nullableLong("observedFailureRevision") != new.body.nullableLong("observedFailureRevision")
                )) return null
        return when (action) {
            "markRead" -> new.copy(body = JSONObject(new.body.toString())
                .put("through", maxOf(body.getLong("through"), new.body.getLong("through"))))
            "markUnread" -> new.takeIf { body.getString("operationId") == new.body.getString("operationId") }
            else -> null
        }
    }

    /** Keep a separate immutable operation for every preference edit, with its true observation as the base. */
    fun queuedPreference(observed: Long, previous: InboxOperation?, previousBase: Long?): Pair<InboxOperation, String?> {
        val expected = body.getLong("expectedPreferencesRevision")
        if (previous == null) return this to null
        val prior = previous.body.getLong("expectedPreferencesRevision")
        if (observed > (previousBase ?: prior)) return this to null
        return copy(body = JSONObject(body.toString()).put("expectedPreferencesRevision", maxOf(expected, prior + 1))) to previous.admission
    }

    fun apply(item: InboxItem): InboxItem {
        if (ref != item.ref) return item
        return when (action) {
            "markRead" -> {
                val through = maxOf(item.readThrough, body.getLong("through"))
                val clearManual = !body.optBoolean("preserveManualUnread") && item.manualUnread &&
                    body.getLong("manualUnreadRevision") == item.manualUnreadRevision
                item.copy(
                    readThrough = through,
                    unreadCount = when {
                        through >= item.sourceCursor -> 0
                        item.category == "assistant" -> (item.sourceCursor - maxOf(through, item.baselineCursor)).coerceIn(0, 100).toInt()
                        else -> item.unreadCount
                    },
                    mentionCount = if (through >= item.sourceCursor) 0 else item.mentionCount,
                    manualUnread = item.manualUnread && !clearManual,
                    manualUnreadRevision = item.manualUnreadRevision + if (clearManual) 1 else 0,
                )
            }
            "markUnread" -> {
                val expected = body.nullableLong("expectedManualUnreadRevision")
                if (expected != null && expected != item.manualUnreadRevision) item
                else item.copy(manualUnread = true, manualUnreadRevision = item.manualUnreadRevision + 1)
            }
            "preferences" -> {
                val expected = body.nullableLong("expectedPreferencesRevision")
                if (expected != null && expected != item.preferencesRevision) return item
                val patch = body.getJSONObject("patch")
                val mode = patch.optString("notificationMode", item.notificationMode)
                item.copy(
                    pinOrder = if (patch.has("pinOrder")) patch.optLong("pinOrder").takeUnless { patch.isNull("pinOrder") } else item.pinOrder,
                    notificationMode = mode,
                    notificationModeBeforeMute = if (mode == "none" && item.notificationMode != "none") item.notificationMode
                        else item.notificationModeBeforeMute,
                    archived = patch.optBoolean("archived", item.archived),
                    preferencesRevision = item.preferencesRevision + 1,
                )
            }
            else -> item
        }
    }

    companion object {
        fun read(item: InboxItem, through: Long = item.sourceCursor, observeFailure: Boolean = true): InboxOperation =
            read(item.ref, through, item.manualUnreadRevision, item.pendingActionRevision, item.failureRevision.takeIf { observeFailure })

        fun read(
            ref: InboxRef, through: Long, manualRevision: Long,
            observedPendingActionRevision: Long? = null, observedFailureRevision: Long? = null,
            preserveManualUnread: Boolean = false,
        ): InboxOperation = forRef(ref, "markRead") {
            put("through", through).put("manualUnreadRevision", manualRevision).put("operationId", UUID.randomUUID().toString())
            if (preserveManualUnread) put("preserveManualUnread", true)
            observedPendingActionRevision?.let { put("observedPendingActionRevision", it) }
            observedFailureRevision?.let { put("observedFailureRevision", it) }
        }
        fun unread(item: InboxItem): InboxOperation = forRef(item.ref, "markUnread") {
            put("operationId", UUID.randomUUID().toString())
            put("expectedManualUnreadRevision", item.manualUnreadRevision)
        }
        fun preferences(item: InboxItem, patch: JSONObject): InboxOperation = forRef(item.ref, "preferences") {
            put("patch", patch).put("expectedPreferencesRevision", item.preferencesRevision).put("operationId", UUID.randomUUID().toString())
        }

        private fun forRef(ref: InboxRef, action: String, fields: JSONObject.() -> Unit): InboxOperation =
            InboxOperation(ref, JSONObject().put("key", ref.key).put("generation", ref.generation).put("action", action).apply(fields))
    }
}

internal fun freezeLocalAssistantReads(rows: List<InboxItem>): List<Pair<InboxItem, InboxOperation>> =
    rows.filter { it.unread }.map { row -> row to InboxOperation.read(row) }

/** The rows must contain every source position between the last read cursor and each advancement. */
internal fun contiguousVisibleRead(readThrough: Long, visible: List<Long>): Long {
    var through = readThrough
    for (cursor in visible.distinct().sorted()) {
        if (cursor > through + 1) break
        if (cursor == through + 1) through = cursor
    }
    return through
}

internal data class InboxNoticeTarget(
    val ref: InboxRef, val id: String, val kind: String, val through: Long, val expiresAt: Long,
    val messageId: String? = null, val taskId: String? = null,
) {
    fun isValid(now: Long): Boolean = ref.isValid() && through in 0L..9_007_199_254_740_991L &&
        expiresAt > now && kind in kinds &&
        cloudNoticeId.matches(id) &&
        (messageId == null || safeId.matches(messageId)) && (taskId == null || safeId.matches(taskId))

    companion object {
        private val safeId = Regex("[A-Za-z0-9_-]{1,128}")
        private val cloudNoticeId = Regex("[a-f0-9]{64}")
        private val kinds = setOf("dm", "mention", "reply", "input", "approval", "failure", "completion", "message")
    }
}

internal data class InboxNoticePreview(
    val target: InboxNoticeTarget,
    val row: InboxItem,
    val messages: List<String>,
    val accountEpoch: Long,
)
