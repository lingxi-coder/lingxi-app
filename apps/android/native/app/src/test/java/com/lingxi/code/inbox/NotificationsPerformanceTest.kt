package com.lingxi.code.inbox

import com.lingxi.code.teams.MessageDwell
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NotificationsPerformanceTest {
    private val team = InboxRef("team", "one", "general", 1)
    private fun entry(i: Int, ref: InboxRef = team) = NotificationEntry(
        i.toString(16).padStart(64, '0'), ref.key, ref.generation, i.toLong(), "message", "message $i", "team",
        i.toLong() + 1, false, "message-$i", null, null, null,
    )
    private fun result(vararg entries: NotificationEntry) =
        JSONObject().put("items", JSONArray(entries.map { it.json() }))

    private class Disk : NotificationStorage {
        val reads = linkedSetOf<NotificationRead>()
        override fun load(owner: String, now: Long) = SavedNotifications(emptyList(), emptyList(), reads.toList(), 0, 0)
        override fun reads(owner: String, commands: List<NotificationRead>, add: Boolean) {
            if (add) reads.addAll(commands) else reads.removeAll(commands.toSet())
        }
        override fun entries(owner: String, rows: List<LeasedNotification>, removed: Set<String>, local: Boolean, reset: Boolean, badge: NotificationCountLease?) = Unit
    }

    @Test fun remoteReceiptAndQueuedReceiptOnlyDeductOnce() = runTest {
        val item = entry(5)
        val ack = CompletableDeferred<Unit>()
        val calls = mutableListOf<String>()
        val disk = Disk()
        val model = NotificationsModel(disk, 1, backgroundScope, { _, cmd ->
            calls.add(cmd.getString("action"))
            when (cmd.getString("action")) {
                "notices" -> result(item)
                "notificationObserved" -> { ack.await(); JSONObject() }
                "notificationItems" -> result(item.copy(seen = true))
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(9, 1, mapOf(item.id to "changed"))))
        model.show(true)
        runCurrent()
        model.observe(team, listOf("message-5"))
        runCurrent()
        assertEquals(8, model.count.value)
        assertEquals(1, disk.reads.size)
        model.badges(mapOf("0" to NotificationShard(8, 2, mapOf(item.id to "seen"))))
        assertEquals(8, model.count.value)
        ack.complete(Unit)
        runCurrent()
        assertEquals(8, model.count.value)
        assertTrue(disk.reads.isEmpty())
        assertTrue(model.state.value.entries.single().seen)
        assertEquals(listOf("notices", "notificationObserved", "notificationItems"), calls)
    }

    @Test fun onlinePagesSurviveAndExpireIndependentlyOnDisconnect() = runTest {
        val first = entry(10)
        val second = entry(2)
        val stale = CompletableDeferred<JSONObject>()
        var heads = 0
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notices" -> if (cmd.has("after")) result(second) else if (heads++ == 0)
                    result(first).put("next", JSONObject().put("id", first.id)) else stale.await()
                "notificationCount" -> JSONObject().put("count", 0)
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(emptyMap())
        model.show(true)
        runCurrent()
        advanceTimeBy(200_000)
        model.more()
        runCurrent()
        assertEquals(setOf(first.id, second.id), model.state.value.entries.map { it.id }.toSet())
        advanceTimeBy(100_001)
        runCurrent()
        assertEquals(setOf(first.id, second.id), model.state.value.entries.map { it.id }.toSet())
        assertEquals(1, heads)
        model.cachedBadges()
        runCurrent()
        assertEquals(listOf(second.id), model.state.value.entries.map { it.id })
        model.invalidate { it == team }
        stale.complete(result(first, second))
        runCurrent()
        assertTrue(model.state.value.entries.isEmpty())
    }

    @Test fun offlineObservationsDrainInContiguousExactBatchesWithoutHistoricalReads() = runTest {
        val disk = Disk()
        val batches = mutableListOf<List<String>>()
        val model = NotificationsModel(disk, 1, backgroundScope, { _, cmd ->
            assertEquals("notificationObserved", cmd.getString("action"))
            val ids = cmd.getJSONArray("messageIds")
            batches.add((0 until ids.length()).map(ids::getString))
            JSONObject()
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.networkChanged(false)
        model.accountChanged("alice", "device")
        val ids = (1..125).map { "m${it * 2}" }
        ids.forEach { model.observe(team, listOf(it)) }
        runCurrent()
        assertEquals(125, disk.reads.size)
        model.badges(emptyMap())
        model.networkChanged(true)
        runCurrent()
        assertEquals(ids.chunked(50), batches)
        assertTrue(disk.reads.isEmpty())
    }

    @Test fun deepPagingUsesExactChangesAndOneHeadAfterRevisionGap() = runTest {
        val calls = mutableListOf<String>()
        var offset = 0
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            val action = cmd.getString("action")
            calls.add(action)
            when (action) {
                "notices" -> {
                    if (!cmd.has("after")) offset = 0
                    val rows = (offset until offset + 50).map(::entry)
                    offset += 50
                    result(*rows.toTypedArray()).put("next", JSONObject().put("offset", offset))
                }
                "notificationItems" -> {
                    assertEquals(listOf(entry(4).id), cmd.getJSONArray("ids").let { ids -> (0 until ids.length()).map(ids::getString) })
                    result(entry(4).copy(seen = true))
                }
                else -> error(action)
            }
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("a" to NotificationShard(100, 1, emptyMap())))
        model.show(true)
        runCurrent()
        repeat(9) { model.more(); runCurrent() }
        assertEquals(500, model.state.value.entries.size)
        model.badges(mapOf("a" to NotificationShard(99, 2, mapOf(entry(4).id to "seen"))))
        runCurrent()
        assertEquals(List(10) { "notices" } + "notificationItems", calls)
        assertEquals(500, model.state.value.entries.size)
        val receipt = entry(8).id
        model.badges(mapOf("a" to NotificationShard(98, 3, mapOf(receipt to "seen"), setOf(receipt))))
        runCurrent()
        assertTrue(model.state.value.entries.single { it.id == receipt }.seen)
        assertEquals(98, model.count.value)
        assertEquals(1, calls.count { it == "notificationItems" })
        model.badges(mapOf("a" to NotificationShard(96, 5, mapOf(entry(8).id to "seen"))))
        runCurrent()
        assertEquals(50, model.state.value.entries.size)
        assertEquals(11, calls.count { it == "notices" })
        assertEquals(96, model.count.value)
    }

    @Test fun exactReceiptForAnUnloadedRowMergesIntoTheInFlightPage() = runTest {
        val head = entry(10)
        val older = entry(1)
        val incoming = CompletableDeferred<JSONObject>()
        val calls = mutableListOf<String>()
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            val action = cmd.getString("action")
            calls.add(action)
            when (action) {
                "notices" -> if (cmd.has("after")) incoming.await()
                    else result(head).put("next", JSONObject().put("key", head.id))
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(2, 1, emptyMap())))
        model.show(true)
        runCurrent()
        model.more()
        runCurrent()
        model.badges(mapOf("0" to NotificationShard(1, 2, mapOf(older.id to "seen"), setOf(older.id))))
        incoming.complete(result(older))
        runCurrent()
        assertTrue(model.state.value.entries.single { it.id == older.id }.seen)
        assertEquals(1, model.count.value)
        assertEquals(listOf("notices", "notices"), calls)
    }

    @Test fun stalePageCannotReopenAnAlreadyResolvedSeenItem() = runTest {
        val before = entry(7).copy(result = "pending")
        val resolved = before.copy(result = "approved", seen = true)
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notices", "notice" -> result(before).put("item", before.json())
                "notificationItems" -> result(resolved)
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.show(true)
        model.badges(mapOf("a" to NotificationShard(1, 1, emptyMap())))
        runCurrent()
        model.badges(mapOf("a" to NotificationShard(0, 2, mapOf(before.id to "seen"))))
        runCurrent()
        model.changed()
        runCurrent()
        assertEquals(resolved, model.state.value.entries.single())
        assertEquals(resolved, model.open(before.id))
        assertEquals(0, model.count.value)
    }

    @Test fun cacheOnlyWatchDoesNotRenewLeasesEvenWhenOsStaysOnline() = runTest {
        val item = entry(2)
        val hung = CompletableDeferred<JSONObject>()
        var first = true
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            if (cmd.getString("action") == "notices" && first) {
                first = false
                result(item)
            } else hung.await()
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.show(true)
        model.badges(mapOf("a" to NotificationShard(1, 1, emptyMap())))
        runCurrent()
        advanceTimeBy(299_000)
        model.cachedBadges()
        assertEquals(listOf(item), model.state.value.entries)
        assertEquals(1, model.count.value)
        advanceTimeBy(1_001)
        runCurrent()
        assertTrue(model.state.value.entries.isEmpty())
        assertEquals(0, model.count.value)
    }

    @Test fun accountRevocationFencesOldWatchUntilTheAccountReauthorizes() = runTest {
        val count = CompletableDeferred<JSONObject>()
        val item = entry(2)
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            if (cmd.getString("action") == "notices") result(item) else count.await()
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("a" to NotificationShard(9, 1, emptyMap())))
        model.show(true)
        runCurrent()
        model.invalidate(null)
        model.badges(mapOf("a" to NotificationShard(10, 2, mapOf(item.id to "changed"))))
        assertEquals(0, model.count.value)
        assertTrue(model.state.value.entries.isEmpty())
        model.listenerUnavailable()
        count.complete(JSONObject().put("count", 4))
        runCurrent()
        assertEquals(4, model.count.value)
    }

    @Test fun teamSignalsOnlyRequestAffectedTeamsExceptOnBootstrapOrGap() {
        val before = mapOf("shard" to 2L)
        fun signal(revision: Long) = mapOf("shard" to TeamUnreadSignal(revision, "team_a"))
        assertEquals(TeamUnreadRefresh(true, emptySet()), teamUnreadChanges(null, signal(2)))
        assertEquals(TeamUnreadRefresh(false, emptySet()), teamUnreadChanges(before, signal(2)))
        assertEquals(TeamUnreadRefresh(false, setOf("team_a")), teamUnreadChanges(before, signal(3)))
        assertEquals(TeamUnreadRefresh(true, emptySet()), teamUnreadChanges(before, signal(4)))
    }

    @Test fun exactDwellAndGroupKeysSurviveNeighbourChanges() {
        val dwell = MessageDwell<String>()
        assertTrue(dwell.observe(setOf("A"), 0).isEmpty())
        assertTrue(dwell.observe(setOf("A", "Z"), 200).isEmpty())
        assertEquals(setOf("A"), dwell.observe(setOf("A", "Z"), 300))
        dwell.pause()
        assertTrue(dwell.observe(setOf("Z"), 900).isEmpty())
        assertEquals(setOf("Z"), dwell.observe(setOf("Z"), 1200))
        assertTrue(dwell.observe(setOf("W"), 1300).isEmpty())
        assertTrue(dwell.observe(emptySet(), 1600).isEmpty())

        val identities = NotificationGroupIdentities()
        val invite = entry(20).copy(kind = "invite")
        val rows = listOf(entry(30), entry(25), invite, entry(10), entry(5))
        val before = identities.assign(groupNotifications(rows)).map { it.first }
        val after = identities.assign(groupNotifications(listOf(entry(35)) + rows)).map { it.first }
        assertEquals(before, after)
        assertEquals(3, after.distinct().size)
    }
}
