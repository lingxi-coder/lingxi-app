package com.lingxi.code.inbox

import android.content.Context
import android.database.sqlite.SQLiteDatabaseLockedException
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteFullException
import android.database.sqlite.SQLiteTableLockedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

internal data class NotificationEntry(
    val id: String,
    val key: String,
    val generation: Long,
    val through: Long,
    val kind: String,
    val title: String,
    val sourceLabel: String,
    val lastActivityAt: Long,
    val seen: Boolean,
    val messageId: String?,
    val taskId: String?,
    val offerId: String?,
    val result: String?,
) {
    val ref get() = InboxRef.fromKey(key, generation)
    fun json() = JSONObject().put("id", id).put("key", key).put("generation", generation)
        .put("through", through).put("kind", kind).put("title", title).put("sourceLabel", sourceLabel)
        .put("lastActivityAt", lastActivityAt).put("seenAt", if (seen) 1 else JSONObject.NULL)
        .put("messageId", messageId).put("taskId", taskId).put("offerId", offerId).put("result", result)
    companion object {
        val idPattern = Regex("[a-f0-9]{64}")
        fun parse(value: JSONObject): NotificationEntry? {
            val id = value.optString("id")
            if (!idPattern.matches(id) || value.optLong("lastActivityAt") <= 0) return null
            return NotificationEntry(
                id, value.optString("key"), value.optLong("generation"), value.optLong("through"),
                value.optString("kind"), value.optString("title"), value.optString("sourceLabel"),
                value.optLong("lastActivityAt"), !value.isNull("seenAt"),
                value.nullableString("messageId"), value.nullableString("taskId"),
                value.nullableString("offerId"), value.nullableString("result"),
            )
        }
    }
}

internal data class NotificationSnapshot(
    val entries: List<NotificationEntry> = emptyList(),
    val count: Int = 0,
    val loading: Boolean = false,
    val pendingPage: Boolean = false,
    val offline: Boolean = false,
    val storageFailed: Boolean = false,
)

private fun notificationStartTime(context: Context): Long {
    val prefs = context.getSharedPreferences(NotificationLaunch.preferencesName, Context.MODE_PRIVATE)
    return prefs.getLong("startedAt", 0).takeIf { it > 0 }
        ?: System.currentTimeMillis().also { prefs.edit().putLong("startedAt", it).apply() }
}

internal data class NotificationShard(
    val count: Long, val revision: Long, val changes: Map<String, String>?, val exactSeen: Set<String> = emptySet(),
)

internal data class NotificationPreviewLease(val id: String, val ref: InboxRef, val expiresAt: Long)

// Keep exact opens ahead of observations without scanning the offline backlog
// for each request. Within each queue, preserve durable admission order.
private class NotificationReadQueue {
    private val exact = linkedSetOf<NotificationRead>()
    private val observed = linkedSetOf<NotificationRead>()

    private fun queue(read: NotificationRead) = if (read.ref == null) exact else observed
    operator fun contains(read: NotificationRead) = read in queue(read)
    fun addAll(reads: List<NotificationRead>) = reads.forEach { queue(it).add(it) }
    fun removeAll(reads: Set<NotificationRead>) = reads.forEach { queue(it).remove(it) }
    fun clear() { exact.clear(); observed.clear() }
    fun isEmpty() = exact.isEmpty() && observed.isEmpty()

    fun batch(): List<NotificationRead> {
        if (exact.isNotEmpty()) return exact.take(50)
        val ref = observed.first().ref
        return observed.asSequence().take(50).takeWhile { it.ref == ref }.toList()
    }
}

internal class NotificationsModel(
    private val disk: NotificationStorage,
    val startedAt: Long,
    private val scope: CoroutineScope,
    private val request: suspend (String, JSONObject) -> JSONObject,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    constructor(context: Context, scope: CoroutineScope, request: suspend (String, JSONObject) -> JSONObject) : this(
        NotificationDisk(context), notificationStartTime(context), scope, request,
    )
    private class DiskQueue {
        val order = Mutex()
        var users = 0
        var retry: CompletableDeferred<Unit>? = null
    }
    private val diskQueues = mutableMapOf<String, DiskQueue>()
    private val diskLock = Mutex()
    private val model = MutableStateFlow(NotificationSnapshot())
    val state = model.asStateFlow()
    private val badgeCount = MutableStateFlow(0)
    val count = badgeCount.asStateFlow()
    private val preview = MutableStateFlow<NotificationPreviewLease?>(null)
    val previewLease = preview.asStateFlow()
    private var uid: String? = null
    private var account = ""
    private var epoch = 0L
    private var authority = 0L
    private var needsAccountAuthorization = false
    private var cloudCount = 0
    private var countAt = 0L
    private var shards: Map<String, NotificationShard>? = null
    private var liveBadges = false
    private var sequence = 0L
    private var receiptVersion = 0L
    private val edits = mutableMapOf<String, Long>()
    private val receiptsInFlight = mutableSetOf<String>()
    private val opening = mutableMapOf<String, Int>()
    private val page = mutableMapOf<String, LeasedNotification>()
    private val local = mutableMapOf<String, NotificationEntry>()
    private var next: JSONObject? = null
    private var loadedHead = false
    private val commands = NotificationReadQueue()
    private var messageRows: Map<NotificationRead, List<String>>? = null
    private val optimistic = mutableSetOf<String>()
    private val pendingDiscounts = mutableMapOf<String, NotificationRead>()
    private val confirmedSeen = mutableMapOf<String, Long>()
    private val changedIds = linkedSetOf<String>()
    private var head = false
    private var reset = false
    private var append = false
    private var fallback = false
    private var watch = false
    private var connected = true
    private val liveAuthorization get() = connected && liveBadges
    private var offline = false
    private var loading = false
    private var ready = CompletableDeferred<Unit>()
    private var reload: Job? = null
    private var sending: Job? = null
    private var expiry: Job? = null
    private var fallbackTimer: Job? = null

    // Keep writes and restores FIFO for each owner, including a switch away
    // and back. Only an actual SQLite attempt holds the shared database lock.
    private suspend fun <T> onDisk(partition: String, block: () -> T): T {
        val queue = diskQueues.getOrPut(partition) { DiskQueue() }
        queue.users++
        try {
            return queue.order.withLock {
                try { retryDiskOperation(partition, queue, block) }
                finally {
                    if (queue.retry != null) {
                        queue.retry = null
                        if (partition == account) publish()
                    }
                }
            }
        } finally {
            if (--queue.users == 0) diskQueues.remove(partition)
        }
    }

    private suspend fun <T> retryDiskOperation(partition: String, queue: DiskQueue, block: () -> T): T {
        var failures = 0
        while (true) {
            try {
                return diskLock.withLock { withContext(io) { block() } }
            } catch (error: SQLiteException) {
                val retry = CompletableDeferred<Unit>()
                queue.retry = retry
                if (partition == account && !model.value.storageFailed) publish()
                val delayMs = when (error) {
                    is SQLiteDatabaseLockedException, is SQLiteTableLockedException -> 250L
                    is SQLiteFullException -> 60_000L
                    else -> 5_000L
                }
                val backoff = (delayMs shl failures).coerceAtMost(60_000L)
                val manual = withTimeoutOrNull(backoff) { retry.await() }
                failures = if (manual != null) 0 else (failures + 1).coerceAtMost(8)
            }
        }
    }

    fun retryStorage() {
        diskQueues[account]?.retry?.complete(Unit)
    }

    private fun persist(block: (String) -> Unit): Job {
        val partition = account
        return scope.launch(start = CoroutineStart.UNDISPATCHED) { onDisk(partition) { block(partition) } }
    }

    fun accountChanged(uid: String?, owner: String) {
        this.uid = uid
        account = uid?.let { "account:$it" } ?: "device:$owner"
        val partition = account
        val life = ++epoch
        val access = ++authority
        needsAccountAuthorization = false
        ready.cancel()
        ready = CompletableDeferred()
        reload?.cancel(); sending?.cancel(); expiry?.cancel(); fallbackTimer?.cancel()
        cloudCount = 0; countAt = 0; next = null; loadedHead = false; shards = null; liveBadges = false
        head = false; reset = false; append = false; fallback = false; loading = false
        page.clear(); local.clear(); commands.clear(); optimistic.clear(); pendingDiscounts.clear(); confirmedSeen.clear()
        messageRows = null
        edits.clear(); changedIds.clear(); opening.clear(); receiptsInFlight.clear(); preview.value = null
        offline = uid != null
        publish()
        retryStorage()
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val saved = onDisk(partition) { disk.load(partition, clock()) }
            if (life != epoch) return@launch
            if (access == authority && shards == null) {
                saved.cloud.associateByTo(page) { it.entry.id }
                cloudCount = saved.count
                countAt = saved.countAt
            }
            saved.local.associateByTo(local) { it.id }
            commands.addAll(saved.reads)
            confirmedSeen.putAll(saved.seen)
            page.values.forEach { updateDiscount(it.entry) }
            ready.complete(Unit)
            publish()
            scheduleExpiry()
            changed()
        }
    }

    fun networkChanged(online: Boolean) {
        connected = online
        if (online) changed() else cachedBadges()
    }

    fun show(visible: Boolean) {
        watch = visible
        if (visible) changed()
    }

    fun changed() {
        head = head || watch
        if (!liveBadges && connected && uid != null && fallbackTimer?.isActive != true) {
            fallbackTimer = scope.launch {
                delay(500)
                if (!liveBadges && connected) listenerUnavailable()
            }
        }
        refresh()
        drain()
    }

    fun cachedBadges() {
        liveBadges = false
        offline = uid != null
        expireCached()
        publish()
        scheduleExpiry()
        refresh()
    }

    fun listenerUnavailable() {
        fallback = true
        head = head || watch
        cachedBadges()
    }

    fun badges(snapshot: Map<String, NotificationShard>) {
        if (needsAccountAuthorization) return
        val previous = shards
        // Metadata-only callbacks must not undo a newer HTTP reconciliation.
        if (liveBadges && snapshot == previous) return
        shards = snapshot
        liveBadges = true
        fallback = false
        fallbackTimer?.cancel()
        var gap = previous == null || previous.keys.any { it !in snapshot }
        val changes = mutableMapOf<String, String>()
        val exactSeen = mutableSetOf<String>()
        for ((key, shard) in snapshot) {
            val before = previous?.get(key)?.revision ?: 0L
            if (before == shard.revision) continue
            if (shard.revision != before + 1 || shard.changes.isNullOrEmpty()) gap = true
            else {
                changes.putAll(shard.changes)
                exactSeen.addAll(shard.exactSeen)
            }
        }
        val removed = mutableSetOf<String>()
        val updated = mutableListOf<LeasedNotification>()
        sequence++
        if (!gap && changes.isNotEmpty()) {
            for ((id, state) in changes) {
                val exactReceipt = state == "seen" && id in exactSeen
                if (exactReceipt) {
                    if (reload?.isActive == true || opening.containsKey(id)) receiptsInFlight.add(id)
                } else edits[id] = sequence
                if (state == "removed" || state == "seen") clearDiscount(id)
                val existing = page[id]
                when (state) {
                    "removed" -> {
                        page.remove(id); removed.add(id); changedIds.remove(id)
                        messageRows = null
                        if (preview.value?.id == id) preview.value = null
                    }
                    "seen" -> {
                        if (!exactReceipt && preview.value?.id == id) preview.value = null
                        if (existing != null && !existing.entry.seen) {
                            val seen = existing.copy(entry = existing.entry.copy(seen = true))
                            page[id] = seen
                            updated.add(seen)
                        }
                        // A business result still needs its current fields.
                        if (!exactReceipt && (existing != null || watch)) changedIds.add(id)
                    }
                    else -> {
                        if (preview.value?.id == id) preview.value = null
                        if (existing != null || watch) changedIds.add(id)
                        if (existing != null) { page.remove(id); removed.add(id); messageRows = null }
                        if (!watch) head = true
                    }
                }
            }
        }
        if (gap) resetHead()
        val total = snapshot.values.sumOf { it.count.coerceIn(0, Int.MAX_VALUE.toLong()) }.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        setCount(total, if (gap) emptyList() else updated, removed, gap)
        offline = !connected
        publish()
        scheduleExpiry()
        refresh()
    }

    private fun setCount(value: Int, rows: List<LeasedNotification> = emptyList(), removed: Set<String> = emptySet(), resetCache: Boolean = false) {
        val badge = NotificationCountLease(value, clock())
        cloudCount = value
        countAt = badge.at
        persist { disk.entries(it, rows, removed, reset = resetCache, badge = badge) }
    }

    private fun resetHead() {
        authority++
        next = null
        loadedHead = false
        page.clear(); changedIds.clear(); edits.clear(); receiptsInFlight.clear(); preview.value = null
        messageRows = null
        optimistic.retainAll(pendingDiscounts.keys)
        reset = true
        head = true
        append = false
    }

    fun invalidate(matches: ((InboxRef?) -> Boolean)?) {
        authority++
        liveBadges = false
        val removed = page.filterValues { matches == null || matches(it.entry.ref) }.keys.toSet()
        page.keys.removeAll(removed)
        messageRows = null
        removed.forEach(::clearDiscount)
        if (matches == null) { optimistic.clear(); pendingDiscounts.clear() }
        else pendingDiscounts.filterValues { matches(it.ref) }.keys.toList().forEach(::clearDiscount)
        if (preview.value?.let { matches == null || matches(it.ref) } == true) preview.value = null
        changedIds.removeAll(removed)
        // A revocation during restore can precede the list of IDs becoming available.
        val resetCache = matches == null || !ready.isCompleted
        if (matches == null) {
            needsAccountAuthorization = true
            shards = null
            next = null
            loadedHead = false
            head = false; append = false; fallback = false
            changedIds.clear()
        }
        if (matches != null) {
            shards = null
            fallback = true
        }
        cloudCount = 0; countAt = 0L
        persist { disk.entries(it, emptyList(), removed, reset = resetCache, badge = NotificationCountLease(0, 0L)) }
        loading = false
        publish()
        scheduleExpiry()
        if (matches != null) refresh()
    }

    fun more() {
        if (next == null || loading) return
        append = true
        refresh()
    }

    private fun refresh() {
        val owner = uid ?: return
        if (!connected || !ready.isCompleted || reload?.isActive == true) return
        val life = epoch
        reload = scope.launch {
            while (life == epoch && connected && (fallback || watch && (head || append || changedIds.isNotEmpty()))) {
                val access = authority
                val revision = sequence
                val counting = fallback
                try {
                    if (counting) {
                        fallback = false
                        val beforeCount = receiptVersion
                        val result = request(owner, JSONObject().put("action", "notificationCount")).getInt("count")
                        if (access == authority && life == epoch && connected && revision == sequence) {
                            // A later local receipt can also make this response stale.
                            if (beforeCount != receiptVersion) {
                                fallback = true
                                continue
                            }
                            needsAccountAuthorization = false
                            // A fresh total already includes completed writes.
                            optimistic.retainAll(pendingDiscounts.keys)
                            setCount(result)
                            offline = false
                        }
                    } else if (head || append) {
                        val first = head
                        val startOver = first && reset
                        if (first) { head = false; reset = false } else append = false
                        val cursor = if (first) null else next
                        loading = true
                        publish()
                        val result = request(owner, JSONObject().put("action", "notices").put("after", cursor))
                        if (access != authority || life != epoch) continue
                        applyRows(result, emptySet(), revision)
                        if (!first || startOver || !loadedHead) next = result.optJSONObject("next")
                        if (first) loadedHead = true
                        offline = false
                    } else {
                        val ids = changedIds.take(50).toSet()
                        changedIds.removeAll(ids)
                        val result = try { request(owner, JSONObject().put("action", "notificationItems").put("ids", JSONArray(ids.toList()))) }
                            catch (failure: Exception) {
                                if (life == epoch && access == authority) changedIds.addAll(ids)
                                throw failure
                            }
                        if (access != authority || life != epoch) continue
                        applyRows(result, ids, revision)
                        offline = false
                    }
                } catch (cancelled: CancellationException) {
                    if (life != epoch || access == authority) throw cancelled
                } catch (_: Exception) {
                    if (life == epoch && access == authority) {
                        // A newer badge already superseded this count, even if its request failed.
                        if (counting && sequence != revision) continue
                        offline = true
                        if (!liveBadges || counting) fallback = true
                        head = head || watch
                        loading = false
                        publish()
                        delay(5_000)
                    }
                } finally {
                    if (life == epoch) { loading = false; publish(); scheduleExpiry() }
                }
            }
            if (life == epoch) {
                edits.keys.retainAll(opening.keys)
                receiptsInFlight.retainAll(opening.keys)
            }
        }
    }

    private fun mergeReadState(incoming: NotificationEntry): NotificationEntry {
        val previous = page[incoming.id]?.entry
        val outcome = if (incoming.result == null || incoming.result == "pending")
            previous?.result?.takeUnless { it == "pending" } ?: incoming.result else incoming.result
        return incoming.copy(seen = incoming.seen || previous?.seen == true || incoming.id in receiptsInFlight ||
            (confirmedSeen[incoming.id] ?: 0L) > clock(), result = outcome)
    }

    private fun applyRows(result: JSONObject, ids: Set<String>, revision: Long) {
        val at = clock()
        val items = result.getJSONArray("items")
        val saved = (0 until items.length()).mapNotNull { items.optJSONObject(it)?.let(NotificationEntry::parse) }
            .filter { (ids.isEmpty() || it.id in ids) && (edits[it.id] ?: 0L) <= revision }.map { LeasedNotification(mergeReadState(it), at) }
        val removed = ids.filterTo(mutableSetOf()) { (edits[it] ?: 0L) <= revision }
        messageRows = null
        for (row in saved) {
            val entry = row.entry
            page[entry.id] = row
            removed.remove(entry.id)
            updateDiscount(entry)
        }
        page.keys.removeAll(removed)
        removed.forEach(::clearDiscount)
        if (preview.value?.id in removed) preview.value = null
        persist { disk.entries(it, saved, removed) }
    }

    private fun scheduleExpiry() {
        expiry?.cancel()
        val cached = if (liveAuthorization) null else
            listOfNotNull(page.values.minOfOrNull { it.at }, countAt.takeIf { it > 0 }).minOrNull()
        val earliest = listOfNotNull(cached, preview.value?.expiresAt?.minus(CLOUD_INBOX_AUTHORIZATION_MS)).minOrNull() ?: return
        expiry = scope.launch {
            val now = clock()
            delay(if (now < earliest) 0 else (earliest + CLOUD_INBOX_AUTHORIZATION_MS - now).coerceAtLeast(0))
            if (preview.value?.let { clock() >= it.expiresAt || !isCloudInboxLeaseFresh(it.expiresAt - CLOUD_INBOX_AUTHORIZATION_MS, clock()) } == true)
                preview.value = null
            expireCached()
            publish()
            refresh()
            scheduleExpiry()
        }
    }

    private fun expireCached() {
        if (liveAuthorization) return
        val time = clock()
        val removed = page.filterValues { !isCloudInboxLeaseFresh(it.at, time) }.keys.toSet()
        if (removed.isNotEmpty()) {
            messageRows = null
            page.keys.removeAll(removed)
            persist { disk.entries(it, emptyList(), removed) }
            next = null
            loadedHead = false
            head = true
        }
        if (countAt > 0 && !isCloudInboxLeaseFresh(countAt, time)) {
            countAt = 0; cloudCount = 0; optimistic.retainAll(pendingDiscounts.keys)
            fallback = connected
        }
    }

    suspend fun open(id: String): NotificationEntry? {
        if (!NotificationEntry.idPattern.matches(id)) return null
        val life = epoch
        ready.await()
        if (life != epoch) return null
        preview.value = null
        local[id]?.let { entry ->
            if (!entry.seen) storeLocal(listOf(entry.copy(seen = true))).join()
            return entry.takeIf { life == epoch }
        }
        val owner = uid ?: return null
        return trackingLookup(id, life) { openRemote(owner, id, life) }
    }

    // Keep removals and exact receipts until all in-flight lookups for this
    // notification finish, including push checks on rows outside the page.
    private suspend fun <T> trackingLookup(id: String, life: Long, lookup: suspend () -> T): T {
        opening[id] = opening.getOrDefault(id, 0) + 1
        try {
            return lookup()
        } finally {
            if (life == epoch) {
                val remaining = opening.getValue(id) - 1
                if (remaining == 0) {
                    opening.remove(id)
                    if (reload?.isActive != true) {
                        receiptsInFlight.remove(id)
                        edits.remove(id)
                    }
                } else opening[id] = remaining
            }
        }
    }

    private suspend fun openRemote(owner: String, id: String, life: Long): NotificationEntry? {
        val access = authority
        val revision = sequence
        var fromCache = !connected
        val requestedAt = clock()
        fun cached() = page[id]?.takeIf { isCloudInboxLeaseFresh(it.at, clock()) }?.entry
        val item = if (!connected) cached() else try {
            request(owner, JSONObject().put("action", "notice").put("id", id)).optJSONObject("item")?.let(NotificationEntry::parse)
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: com.lingxi.code.teams.TeamMessageFailure) {
            if (failure.status in 400..499 && failure.status != 429) null else {
                fromCache = true
                cached()
            }
        } catch (_: Exception) {
            fromCache = true
            cached()
        }
        if (epoch != life || authority != access || (edits[id] ?: 0L) > revision) return null
        if (item == null || item.id != id) {
            page.remove(id)
            messageRows = null
            clearDiscount(id)
            persist { disk.entries(it, emptyList(), setOf(id)) }
            publish()
            return null
        }
        val merged = mergeReadState(item)
        val verified = (if (fromCache) page[id]?.at else requestedAt) ?: return null
        if (!isCloudInboxLeaseFresh(verified, clock())) return null
        if (!fromCache) {
            val leased = LeasedNotification(merged, verified)
            page[id] = leased
            messageRows = null
            persist { disk.entries(it, listOf(leased), emptySet()) }
        }
        if (!merged.seen) scope.async(start = CoroutineStart.UNDISPATCHED) {
            enqueue(listOf(NotificationRead(null, id)))
        }.await()
        if (life != epoch || access != authority || (edits[id] ?: 0L) > revision && id !in page ||
            !isCloudInboxLeaseFresh(verified, clock())) return null
        val opened = if (fromCache) cached()?.let { mergeReadState(merged) } else merged
        opened?.ref?.let { preview.value = NotificationPreviewLease(id, it, verified + CLOUD_INBOX_AUTHORIZATION_MS) }
        publish()
        scheduleExpiry()
        return opened
    }

    fun observe(ref: InboxRef, ids: List<String>) {
        if (uid == null || ref.generation <= 0 || ids.isEmpty()) return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            enqueue(ids.distinct().map { NotificationRead(ref, it) })
        }
    }

    private fun receiptIds(read: NotificationRead): List<String> {
        if (read.ref == null) return listOf(read.id)
        val index = messageRows ?: buildMap<NotificationRead, MutableList<String>> {
            for ((entry, _) in page.values) {
                val message = entry.messageId ?: continue
                val ref = entry.ref ?: continue
                getOrPut(NotificationRead(ref, message)) { mutableListOf() }.add(entry.id)
            }
        }.also { messageRows = it }
        return index[read].orEmpty()
    }

    private suspend fun enqueue(reads: List<NotificationRead>) {
        val life = epoch
        ready.await()
        if (life != epoch) return
        val fresh = reads.filterNot(commands::contains)
        if (fresh.isEmpty()) return
        val partition = account
        val removed = onDisk(partition) { disk.admit(partition, fresh, clock()) }
        if (life != epoch) return
        commands.addAll(fresh)
        removeObservations(removed)
        if (removed.isNotEmpty()) {
            page.values.forEach { updateDiscount(it.entry) }
            publish()
        } else {
            var matched = false
            for (read in fresh) for (id in receiptIds(read)) {
                val entry = page[id]?.entry ?: continue
                updateDiscount(entry)
                matched = true
            }
            if (matched) publish()
        }
        drain()
    }

    private fun drain() {
        val owner = uid ?: return
        if (!connected || !ready.isCompleted || sending?.isActive == true || commands.isEmpty()) return
        val life = epoch
        val partition = account
        sending = scope.launch {
            var reconcile = false
            while (!commands.isEmpty() && connected && life == epoch) {
                try {
                    val expired = onDisk(partition) { disk.expireObservations(partition, clock()) }
                    if (life != epoch) return@launch
                    removeObservations(expired)
                    if (expired.isNotEmpty()) publish()
                    if (commands.isEmpty()) break
                    val batch = commands.batch()
                    val reply = try { request(owner, batch.first().request(batch)) }
                    catch (failure: com.lingxi.code.teams.TeamMessageFailure) {
                        if (failure.status !in setOf(400, 403, 404, 409)) throw failure
                        null
                    }
                    if (life != epoch) return@launch
                    val receipts = reply?.optJSONArray("seen")
                    val now = clock()
                    val confirmed = if (receipts != null) (0 until receipts.length()).mapNotNull { index ->
                        val receipt = receipts.optJSONObject(index) ?: return@mapNotNull null
                        val id = receipt.optString("id")
                        val seenAt = receipt.optLong("seenAt")
                        if (NotificationEntry.idPattern.matches(id) && seenAt in (now - NOTIFICATION_HISTORY_MS)..(now + 60_000))
                            id to (seenAt + NOTIFICATION_HISTORY_MS) else null
                    }.toMap() else emptyMap()
                    val keys = batch.toSet()
                    // A source observation can commit before its notification has been paged in.
                    // Only the server can tell whether this event actually contributed to the badge.
                    val needsTally = confirmed.keys.any { id ->
                        InboxReadPolicy.needsTally(cloudCount, (confirmedSeen[id] ?: 0L) <= now, id in optimistic)
                    }
                    val accepted = optimistic.count { it in confirmed && pendingDiscounts[it] in keys }
                    val previousAccepted = optimistic.count { it !in pendingDiscounts }
                    val badge = if (accepted == 0 || countAt == 0L) null else
                        NotificationCountLease((cloudCount - accepted - previousAccepted).coerceAtLeast(0), countAt)
                    onDisk(partition) { disk.acknowledge(partition, batch, confirmed, now, badge) }
                    if (life != epoch) return@launch
                    if (confirmed.isNotEmpty()) receiptVersion++
                    if (liveBadges && !needsAccountAuthorization && needsTally) reconcile = true
                    confirmedSeen.entries.removeIf { it.value <= now }
                    confirmedSeen.putAll(confirmed)
                    commands.removeAll(keys)
                    val acknowledged = pendingDiscounts.filterValues { it in keys }.keys.toList()
                    for (id in acknowledged) {
                        pendingDiscounts.remove(id)
                        if (id !in confirmed) optimistic.remove(id)
                    }
                    if (acknowledged.isNotEmpty() || confirmed.keys.any(page::containsKey) ||
                        batch.any { receiptIds(it).any(page::containsKey) }) publish()
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { delay(5_000) }
            }
            if (life == epoch && !liveBadges) listenerUnavailable()
            else if (life == epoch && connected && reconcile && !needsAccountAuthorization) {
                fallback = true
                refresh()
            }
        }
    }

    fun addLocal(item: NotificationEntry) {
        if (account.isEmpty() || item.lastActivityAt < startedAt) return
        val life = epoch
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            ready.await()
            if (life != epoch) return@launch
            val previous = local[item.id]
            if (previous == null) storeLocal(listOf(item))
            else {
                val updated = previous.copy(title = previous.title.ifBlank { item.title })
                if (updated != previous) storeLocal(listOf(updated))
            }
        }
    }

    suspend fun privateNoticeVersions(owner: String, entry: AssistantCatalogEntry): JSONObject {
        val item = entry.item
        val completion = localAssistantResultId(item, "completion")
        val resultFailure = localAssistantResultId(item, "failure")
        val failure = localAssistantFailureId(item)
        val actions = entry.publicationActions().orEmpty().associateBy {
            localAssistantNoticeId(item.key, it.key, it.kind)
        }
        val ids = actions.keys + setOf(completion, resultFailure, failure)
        val partition = "account:$owner"
        val saved = onDisk(partition) { disk.localEntries(partition, ids, clock()) }.associateBy { it.id }
        return JSONObject().apply {
            if (item.sourceCursor > 0 && (completion in saved || resultFailure in saved)) put("through", item.sourceCursor)
            if (item.failureRevision != null && failure in saved) put("failureRevision", item.failureRevision)
            val privateActions = actions.mapNotNull { (id, action) ->
                action.publishedId.takeIf { saved[id]?.result == "pending" }
            }.sorted()
            if (privateActions.isNotEmpty()) put("pendingActionIds", JSONArray(privateActions))
        }
    }

    fun reconcileLocalActions(key: String, pendingIds: Set<String>) {
        val life = epoch
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            ready.await()
            if (life != epoch) return@launch
            val changed = local.values.filter { it.key == key && it.id !in pendingIds && it.result == "pending" }
                .map { it.copy(seen = true, result = "processed") }
            if (changed.isNotEmpty()) storeLocal(changed)
        }
    }

    private fun storeLocal(rows: List<NotificationEntry>): Job {
        rows.associateByTo(local) { it.id }
        val cutoff = clock() - NOTIFICATION_HISTORY_MS
        val removed = local.values.sortedByDescending { it.lastActivityAt }.filterIndexed { index, row -> index >= 1000 || row.lastActivityAt < cutoff }
            .mapTo(mutableSetOf()) { it.id }
        local.keys.removeAll(removed)
        val updates = rows.filterNot { it.id in removed }.map { LeasedNotification(it, it.lastActivityAt) }
        val saved = persist { disk.entries(it, updates, removed, local = true) }
        publish()
        return saved
    }

    private fun pendingRead(entry: NotificationEntry): NotificationRead? =
        NotificationRead(null, entry.id).takeIf(commands::contains)
            ?: entry.messageId?.let { id -> entry.ref?.let { NotificationRead(it, id).takeIf(commands::contains) } }

    private fun clearDiscount(id: String) {
        optimistic.remove(id)
        pendingDiscounts.remove(id)
    }

    private fun updateDiscount(entry: NotificationEntry) {
        if (entry.seen) clearDiscount(entry.id)
        else pendingRead(entry)?.let { read ->
            optimistic.add(entry.id)
            pendingDiscounts[entry.id] = read
        }
    }

    private fun removeObservations(expired: Set<NotificationRead>) {
        if (expired.isEmpty()) return
        commands.removeAll(expired)
        pendingDiscounts.filterValues { it in expired }.keys.toList().forEach(::clearDiscount)
    }

    fun hasSeen(id: String): Boolean = local[id]?.seen == true ||
        page[id]?.entry?.let { it.seen || pendingRead(it) != null } == true ||
        NotificationRead(null, id) in commands || (confirmedSeen[id] ?: 0L) > clock()

    suspend fun awaitSeen(id: String): Boolean {
        val life = epoch
        ready.await()
        return life == epoch && hasSeen(id)
    }

    suspend fun peekAuthorized(owner: String, id: String): NotificationEntry? {
        val life = epoch
        val access = authority
        val revision = sequence
        if (!connected) error("Notification authorization requires a connection")
        if (owner != uid) return null
        return trackingLookup(id, life) {
            val result = request(owner, JSONObject().put("action", "notice").put("id", id))
            if (life != epoch || access != authority || (edits[id] ?: 0L) > revision) return@trackingLookup null
            result.optJSONObject("item")?.let(NotificationEntry::parse)?.takeIf { it.id == id }
                ?.let(::mergeReadState)
        }
    }

    private fun publish() {
        val now = clock()
        val cloud = page.values.filter { liveAuthorization || isCloudInboxLeaseFresh(it.at, now) }.map { (entry, _) ->
            if (!entry.seen && hasSeen(entry.id)) entry.copy(seen = true) else entry
        }
        val remote = if (liveAuthorization || isCloudInboxLeaseFresh(countAt, now)) (cloudCount - optimistic.size).coerceAtLeast(0) else 0
        val total = (remote.toLong() + local.values.count { !it.seen }).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        badgeCount.value = total
        model.value = NotificationSnapshot((cloud + local.values).sortedWith(compareByDescending<NotificationEntry> { it.lastActivityAt }.thenBy { it.id }),
            total, loading, next != null && !offline, offline, storageFailed = diskQueues[account]?.retry != null)
    }
}

internal fun groupNotifications(entries: List<NotificationEntry>): List<List<NotificationEntry>> {
    val groups = mutableListOf<MutableList<NotificationEntry>>()
    entries.forEach { entry ->
        val previous = groups.lastOrNull()?.firstOrNull()
        if (entry.key.startsWith("team:") && entry.kind == "message" && previous?.kind == "message" &&
            entry.key == previous.key && entry.generation == previous.generation) groups.last().add(entry)
        else groups.add(mutableListOf(entry))
    }
    return groups
}

/** Keep one identity per contiguous run. A source may have several runs separated by business rows. */
internal class NotificationGroupIdentities {
    private var previous = emptyMap<String, String>()

    fun assign(groups: List<List<NotificationEntry>>): List<Pair<String, List<NotificationEntry>>> {
        val next = mutableMapOf<String, String>()
        val used = mutableSetOf<String>()
        val assigned = groups.map { rows ->
            val key = rows.firstNotNullOfOrNull { previous[it.id]?.takeUnless(used::contains) }
                ?: rows.first().id.takeUnless(used::contains) ?: java.util.UUID.randomUUID().toString()
            used.add(key)
            rows.forEach { next[it.id] = key }
            key to rows
        }
        previous = next
        return assigned
    }
}
