package com.lingxi.code.inbox

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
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
                value.optString("messageId").ifBlank { null }, value.optString("taskId").ifBlank { null },
                value.optString("offerId").ifBlank { null }, value.optString("result").ifBlank { null },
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

internal class NotificationsModel(
    context: Context,
    private val scope: CoroutineScope,
    private val request: suspend (String, JSONObject) -> JSONObject,
) {
    private val prefs = context.getSharedPreferences("notification_center", Context.MODE_PRIVATE)
    val startedAt: Long = prefs.getLong("startedAt", 0).takeIf { it > 0 }
        ?: System.currentTimeMillis().also { prefs.edit().putLong("startedAt", it).commit() }
    private val model = MutableStateFlow(NotificationSnapshot())
    val state = model.asStateFlow()
    private var uid: String? = null
    private var account = ""
    private var epoch = 0
    private var cloudCount = 0
    private var verifiedAt = 0L
    private var page: List<NotificationEntry> = emptyList()
    private var local: List<NotificationEntry> = emptyList()
    private var next: JSONObject? = null
    private var commands = mutableListOf<JSONObject>()
    private var watch = false
    private var reload: Job? = null
    private var sending: Job? = null
    private var retry: Job? = null
    private var connected = true

    fun accountChanged(uid: String?, owner: String) {
        this.uid = uid
        account = uid?.let { "account:$it" } ?: "device:$owner"
        epoch++
        reload?.cancel(); sending?.cancel(); retry?.cancel()
        val cached = objectFor("cache")
        verifiedAt = cached.optLong("verifiedAt")
        val usable = cacheValid()
        page = if (usable) rows(cached.optJSONArray("items")) else emptyList()
        next = if (usable) cached.optJSONObject("next") else null
        cloudCount = if (usable) cached.optInt("count") else 0
        local = rows(arrayFor("local")).filter { it.lastActivityAt >= System.currentTimeMillis() - 30 * 86_400_000L }
        commands = objects(arrayFor("queue")).toMutableList()
        publish(offline = uid != null)
        changed()
    }

    fun networkChanged(online: Boolean) {
        connected = online
        if (online) changed() else publish(offline = uid != null)
    }

    fun show(visible: Boolean) {
        watch = visible
        if (visible) changed()
    }

    fun changed() {
        refresh(watch, append = false)
        drain()
    }

    fun more() {
        if (next != null && reload?.isActive != true) refresh(true, append = true)
    }

    private fun refresh(loadPage: Boolean, append: Boolean) {
        val owner = uid ?: return
        if (!connected) { publish(offline = true); return }
        val life = epoch
        val before = if (append) next else null
        reload?.cancel()
        reload = scope.launch {
            if (loadPage) publish(loading = true)
            try {
                val count = request(owner, JSONObject().put("action", "notificationCount")).getInt("count")
                val loaded = mutableListOf<NotificationEntry>()
                var cursor = before
                if (loadPage) do {
                    val response = request(owner, JSONObject().put("action", "notices").put("after", cursor))
                    loaded += rows(response.optJSONArray("items"))
                    cursor = response.optJSONObject("next")
                } while (!append && cursor != null && loaded.size < page.size)
                if (life != epoch) return@launch
                cloudCount = count
                if (loadPage) {
                    page = (if (append) page + loaded else loaded).distinctBy { it.id }
                    next = cursor
                    verifiedAt = System.currentTimeMillis()
                    save("cache", JSONObject().put("items", JSONArray(page.map(NotificationEntry::json)))
                        .put("next", next).put("count", count).put("verifiedAt", verifiedAt).toString())
                }
                publish()
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                if (life == epoch) publish(offline = true)
            }
        }
    }

    suspend fun open(id: String): NotificationEntry? {
        if (!NotificationEntry.idPattern.matches(id)) return null
        local.firstOrNull { it.id == id }?.let { item ->
            if (!item.seen) {
                local = local.map { if (it.id == id) it.copy(seen = true) else it }
                persistLocal()
            }
            return item
        }
        val owner = uid ?: return null
        val life = epoch
        val existing = page.firstOrNull { cacheValid() && it.id == id }
        val item = if (!connected) existing else try {
            request(owner, JSONObject().put("action", "notice").put("id", id))
                .optJSONObject("item")?.let(NotificationEntry::parse)
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (failure: com.lingxi.code.teams.TeamMessageFailure) {
            if (failure.status in 400..499 && failure.status != 429) null else existing
        } catch (_: Exception) { existing }
        if (life != epoch || item == null || item.id != id) return null
        if (!item.seen) enqueue(JSONObject().put("action", "notificationSeen").put("ids", JSONArray(listOf(id))))
        return item
    }

    fun observe(ref: InboxRef, ids: List<String>) {
        if (uid == null || ref.generation <= 0) return
        ids.distinct().chunked(50).forEach {
            enqueue(JSONObject().put("action", "notificationObserved").put("key", ref.key)
                .put("generation", ref.generation).put("messageIds", JSONArray(it)), flush = false)
        }
        drain()
    }

    fun addLocal(item: NotificationEntry) {
        if (account.isEmpty() || item.lastActivityAt < startedAt || local.any { it.id == item.id }) return
        local = (listOf(item) + local).filter { it.lastActivityAt >= System.currentTimeMillis() - 30 * 86_400_000L }.take(1000)
        persistLocal()
    }

    fun resolveLocal(key: String) {
        if (local.none { it.key == key && it.result == "pending" }) return
        local = local.map { if (it.key == key && it.result == "pending") it.copy(seen = true, result = "processed") else it }
        persistLocal()
    }

    private fun persistLocal() {
        save("local", JSONArray(local.map(NotificationEntry::json)).toString())
        publish(offline = model.value.offline)
    }

    private fun enqueue(body: JSONObject, flush: Boolean = true) {
        if (commands.none { it.toString() == body.toString() }) {
            commands.add(body)
            save("queue", JSONArray(commands).toString())
        }
        publish(offline = model.value.offline)
        if (flush) drain()
    }

    private fun drain() {
        val owner = uid ?: return
        if (sending?.isActive == true || !connected) return
        val life = epoch
        retry?.cancel()
        sending = scope.launch {
            var changed = false
            try {
                while (commands.isNotEmpty() && life == epoch) {
                    val head = commands.first()
                    try { request(owner, head) }
                    catch (failure: com.lingxi.code.teams.TeamMessageFailure) {
                        if (failure.status !in setOf(400, 403, 404, 409)) throw failure
                    }
                    if (life != epoch) return@launch
                    commands.removeAt(0)
                    save("queue", JSONArray(commands).toString())
                    changed = true
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                retry = scope.launch { delay(5_000); drain() }
            } finally {
                if (life == epoch && changed) refresh(watch, append = false)
            }
        }
    }

    private fun publish(loading: Boolean = false, offline: Boolean = false) {
        val ids = commands.filter { it.optString("action") == "notificationSeen" }
            .flatMap { strings(it.optJSONArray("ids")) }.toSet()
        val observed = commands.filter { it.optString("action") == "notificationObserved" }
            .flatMap { cmd -> strings(cmd.optJSONArray("messageIds")).map {
                Triple(cmd.optString("key"), cmd.optLong("generation"), it)
            } }.toSet()
        var pending = 0
        val merged = (if (!offline || cacheValid()) page else emptyList()).map { entry ->
            if (!entry.seen && (entry.id in ids || entry.messageId?.let { Triple(entry.key, entry.generation, it) in observed } == true)) {
                pending++
                entry.copy(seen = true)
            } else entry
        } + local
        model.value = NotificationSnapshot(merged.sortedWith(compareByDescending<NotificationEntry> { it.lastActivityAt }.thenBy { it.id }),
            (cloudCount - pending).coerceAtLeast(0) + local.count { !it.seen }, loading, next != null && !offline, offline)
    }

    private fun cacheValid() = verifiedAt + 300_000L > System.currentTimeMillis()
    private fun save(name: String, data: String) { check(prefs.edit().putString("$account/$name", data).commit()) }
    private fun objectFor(name: String) = runCatching { JSONObject(prefs.getString("$account/$name", "{}") ?: "{}") }.getOrDefault(JSONObject())
    private fun arrayFor(name: String) = runCatching { JSONArray(prefs.getString("$account/$name", "[]") ?: "[]") }.getOrDefault(JSONArray())
    private fun objects(array: JSONArray?) = (0 until (array?.length() ?: 0)).mapNotNull { array?.optJSONObject(it) }
    private fun rows(array: JSONArray?) = objects(array).mapNotNull(NotificationEntry::parse)
    private fun strings(array: JSONArray?) = (0 until (array?.length() ?: 0)).mapNotNull { array?.optString(it) }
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
