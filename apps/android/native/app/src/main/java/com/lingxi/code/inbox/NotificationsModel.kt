package com.lingxi.code.inbox

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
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
)

private fun notificationStartTime(context: Context): Long {
    val prefs = context.getSharedPreferences(NotificationLaunch.preferencesName, Context.MODE_PRIVATE)
    return prefs.getLong("startedAt", 0).takeIf { it > 0 }
        ?: System.currentTimeMillis().also { prefs.edit().putLong("startedAt", it).apply() }
}

internal data class NotificationShard(
    val count: Long, val revision: Long, val changes: Map<String, String>?, val exactSeen: Set<String> = emptySet(),
)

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
    private val diskLock = Mutex()
    private val model = MutableStateFlow(NotificationSnapshot())
    val state = model.asStateFlow()
    private val badgeCount = MutableStateFlow(0)
    val count = badgeCount.asStateFlow()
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
    private val edits = mutableMapOf<String, Long>()
    private val receiptsInFlight = mutableSetOf<String>()
    private val opening = mutableMapOf<String, Int>()
    private val page = mutableMapOf<String, LeasedNotification>()
    private val local = mutableMapOf<String, NotificationEntry>()
    private var next: JSONObject? = null
    private var loadedHead = false
    private val commands = linkedSetOf<NotificationRead>()
    private val optimistic = mutableSetOf<String>()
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

    // Submit in main-thread order, including across account switches. Never acknowledge a read
    // until its local transaction commits. A transient storage failure retains the operation.
    private suspend fun <T> onDisk(block: () -> T): T {
        diskLock.lock()
        try {
            while (true) {
                try { return withContext(io) { block() } }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: android.database.sqlite.SQLiteException) { delay(5_000) }
            }
        } finally { diskLock.unlock() }
    }

    private fun persist(block: (String) -> Unit): Job {
        val partition = account
        return scope.launch(start = CoroutineStart.UNDISPATCHED) { onDisk { block(partition) } }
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
        page.clear(); local.clear(); commands.clear(); optimistic.clear(); edits.clear(); changedIds.clear(); opening.clear(); receiptsInFlight.clear()
        offline = uid != null
        publish()
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val saved = onDisk { disk.load(partition, clock()) }
            if (life != epoch) return@launch
            if (access == authority && shards == null) {
                saved.cloud.associateByTo(page) { it.entry.id }
                cloudCount = saved.count
                countAt = saved.countAt
            }
            saved.local.associateByTo(local) { it.id }
            commands.addAll(saved.reads)
            for ((id, row) in page) if (!row.entry.seen && pending(row.entry)) optimistic.add(id)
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
        if (!gap && changes.isNotEmpty()) {
            sequence++
            for ((id, state) in changes) {
                val exactReceipt = state == "seen" && id in exactSeen
                if (exactReceipt) {
                    if (reload?.isActive == true || opening.containsKey(id)) receiptsInFlight.add(id)
                } else edits[id] = sequence
                optimistic.remove(id)
                val existing = page[id]
                when (state) {
                    "removed" -> { page.remove(id); removed.add(id); changedIds.remove(id) }
                    "seen" -> {
                        if (existing != null && !existing.entry.seen) {
                            val seen = existing.copy(entry = existing.entry.copy(seen = true))
                            page[id] = seen
                            updated.add(seen)
                        }
                        // A business result still needs its current fields.
                        if (!exactReceipt && (existing != null || watch)) changedIds.add(id)
                    }
                    else -> {
                        if (existing != null || watch) changedIds.add(id)
                        if (existing != null) { page.remove(id); removed.add(id) }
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
        page.clear(); optimistic.clear(); changedIds.clear(); edits.clear(); receiptsInFlight.clear()
        reset = true
        head = true
        append = false
    }

    fun invalidate(matches: ((InboxRef?) -> Boolean)?) {
        authority++
        liveBadges = false
        val removed = page.filterValues { matches == null || matches(it.entry.ref) }.keys.toSet()
        page.keys.removeAll(removed)
        optimistic.removeAll(removed)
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
                try {
                    if (fallback) {
                        fallback = false
                        val result = request(owner, JSONObject().put("action", "notificationCount")).getInt("count")
                        if (access == authority && life == epoch && !liveBadges) {
                            needsAccountAuthorization = false
                            optimistic.clear()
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
                        offline = true
                        if (!liveBadges) fallback = true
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
        return incoming.copy(seen = incoming.seen || previous?.seen == true || incoming.id in receiptsInFlight, result = outcome)
    }

    private fun applyRows(result: JSONObject, ids: Set<String>, revision: Long) {
        val at = clock()
        val items = result.getJSONArray("items")
        val saved = (0 until items.length()).mapNotNull { items.optJSONObject(it)?.let(NotificationEntry::parse) }
            .filter { (ids.isEmpty() || it.id in ids) && (edits[it.id] ?: 0L) <= revision }.map { LeasedNotification(mergeReadState(it), at) }
        val removed = ids.filterTo(mutableSetOf()) { (edits[it] ?: 0L) <= revision }
        for (row in saved) {
            val entry = row.entry
            page[entry.id] = row
            removed.remove(entry.id)
            if (!entry.seen && pending(entry)) optimistic.add(entry.id)
        }
        page.keys.removeAll(removed)
        optimistic.removeAll(removed)
        persist { disk.entries(it, saved, removed) }
    }

    private fun scheduleExpiry() {
        expiry?.cancel()
        if (liveAuthorization) return
        val earliest = listOfNotNull(page.values.minOfOrNull { it.at }, countAt.takeIf { it > 0 }).minOrNull() ?: return
        expiry = scope.launch {
            val now = clock()
            delay(if (now < earliest) 0 else (earliest + CLOUD_INBOX_AUTHORIZATION_MS - now).coerceAtLeast(0))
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
            page.keys.removeAll(removed)
            optimistic.removeAll(removed)
            persist { disk.entries(it, emptyList(), removed) }
            next = null
            loadedHead = false
            head = true
        }
        if (countAt > 0 && !isCloudInboxLeaseFresh(countAt, time)) {
            countAt = 0; cloudCount = 0; optimistic.clear()
            fallback = connected
        }
    }

    suspend fun open(id: String): NotificationEntry? {
        if (!NotificationEntry.idPattern.matches(id)) return null
        val life = epoch
        ready.await()
        if (life != epoch) return null
        local[id]?.let { entry ->
            if (!entry.seen) storeLocal(listOf(entry.copy(seen = true))).join()
            return entry.takeIf { life == epoch }
        }
        val owner = uid ?: return null
        opening[id] = opening.getOrDefault(id, 0) + 1
        try {
            return openRemote(owner, id, life)
        } finally {
            if (life == epoch) {
                val remaining = opening.getValue(id) - 1
                if (remaining == 0) {
                    opening.remove(id)
                    if (reload?.isActive != true) receiptsInFlight.remove(id)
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
            optimistic.remove(id)
            persist { disk.entries(it, emptyList(), setOf(id)) }
            publish()
            return null
        }
        val merged = mergeReadState(item)
        if (!merged.seen) scope.async(start = CoroutineStart.UNDISPATCHED) {
            enqueue(listOf(NotificationRead(null, id)))
        }.await()
        if (life != epoch || access != authority || (edits[id] ?: 0L) > revision && id !in page) return null
        return if (fromCache) cached()?.let { mergeReadState(merged) }
            else merged.takeIf { isCloudInboxLeaseFresh(requestedAt, clock()) }
    }

    fun observe(ref: InboxRef, ids: List<String>) {
        if (uid == null || ref.generation <= 0 || ids.isEmpty()) return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            enqueue(ids.distinct().map { NotificationRead(ref, it) })
        }
    }

    private suspend fun enqueue(reads: List<NotificationRead>) {
        val fresh = reads.filterNot(commands::contains)
        if (fresh.isEmpty()) return
        val life = epoch
        val partition = account
        onDisk { disk.reads(partition, fresh, add = true) }
        if (life != epoch) return
        commands.addAll(fresh)
        val added = fresh.toSet()
        page.values.filter { !it.entry.seen && matches(it.entry, added) }.forEach { optimistic.add(it.entry.id) }
        publish()
        drain()
    }

    private fun drain() {
        val owner = uid ?: return
        if (!connected || !ready.isCompleted || sending?.isActive == true || commands.isEmpty()) return
        val life = epoch
        val partition = account
        sending = scope.launch {
            while (commands.isNotEmpty() && connected && life == epoch) {
                val first = commands.first()
                val batch = commands.asSequence().takeWhile { it.ref == first.ref }.take(50).toList()
                try {
                    val accepted = try { request(owner, first.request(batch)); true }
                    catch (failure: com.lingxi.code.teams.TeamMessageFailure) {
                        if (failure.status !in setOf(400, 403, 404, 409)) throw failure
                        false
                    }
                    if (life != epoch) return@launch
                    onDisk { disk.reads(partition, batch, add = false) }
                    if (life != epoch) return@launch
                    commands.removeAll(batch.toSet())
                    val keys = batch.toSet()
                    val confirmed = page.values.filter { !it.entry.seen && matches(it.entry, keys) }
                    if (accepted) {
                        val updates = confirmed.map { it.copy(entry = it.entry.copy(seen = true)) }
                        updates.associateByTo(page) { it.entry.id }
                        persist { disk.entries(it, updates, emptySet()) }
                    } else optimistic.removeAll(confirmed.map { it.entry.id }.toSet())
                    publish()
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { delay(5_000) }
            }
            if (life == epoch && !liveBadges) listenerUnavailable()
        }
    }

    fun addLocal(item: NotificationEntry) {
        if (account.isEmpty() || item.lastActivityAt < startedAt) return
        val life = epoch
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            ready.await()
            if (life == epoch && item.id !in local) storeLocal(listOf(item))
        }
    }

    fun resolveLocal(key: String) {
        val life = epoch
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            ready.await()
            if (life != epoch) return@launch
            val changed = local.values.filter { it.key == key && it.result == "pending" }.map { it.copy(seen = true, result = "processed") }
            if (changed.isNotEmpty()) storeLocal(changed)
        }
    }

    private fun storeLocal(rows: List<NotificationEntry>): Job {
        rows.associateByTo(local) { it.id }
        val cutoff = clock() - 30 * 86_400_000L
        val removed = local.values.sortedByDescending { it.lastActivityAt }.filterIndexed { index, row -> index >= 1000 || row.lastActivityAt < cutoff }
            .mapTo(mutableSetOf()) { it.id }
        local.keys.removeAll(removed)
        val updates = rows.filterNot { it.id in removed }.map { LeasedNotification(it, it.lastActivityAt) }
        val saved = persist { disk.entries(it, updates, removed, local = true) }
        publish()
        return saved
    }

    private fun matches(entry: NotificationEntry, reads: Set<NotificationRead>): Boolean =
        NotificationRead(null, entry.id) in reads || entry.messageId?.let { entry.ref != null && NotificationRead(entry.ref, it) in reads } == true

    private fun pending(entry: NotificationEntry) = matches(entry, commands)

    private fun publish() {
        val now = clock()
        val cloud = page.values.filter { liveAuthorization || isCloudInboxLeaseFresh(it.at, now) }.map { (entry, _) ->
            if (!entry.seen && (entry.id in optimistic || pending(entry))) entry.copy(seen = true) else entry
        }
        val remote = if (liveAuthorization || isCloudInboxLeaseFresh(countAt, now)) (cloudCount - optimistic.size).coerceAtLeast(0) else 0
        val total = (remote.toLong() + local.values.count { !it.seen }).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        badgeCount.value = total
        model.value = NotificationSnapshot((cloud + local.values).sortedWith(compareByDescending<NotificationEntry> { it.lastActivityAt }.thenBy { it.id }),
            total, loading, next != null && !offline, offline)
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
