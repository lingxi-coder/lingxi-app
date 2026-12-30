package com.lingxi.code.inbox

import android.database.sqlite.SQLiteDatabaseLockedException
import android.database.sqlite.SQLiteFullException
import com.lingxi.code.teams.MessageDwell
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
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
        var expiryChecks = 0
        private val seen = mutableMapOf<String, Long>()
        private val cloud = mutableMapOf<String, LeasedNotification>()
        private val local = mutableMapOf<String, LeasedNotification>()
        private var badge = NotificationCountLease(0, 0)
        override fun load(owner: String, now: Long) = SavedNotifications(cloud.values.toList(), local.values.map { it.entry },
            reads.toList(), badge.count, badge.at, seen.toMap())
        override fun localEntries(owner: String, ids: Set<String>, now: Long) =
            ids.mapNotNull { local[it]?.entry }.filter { it.lastActivityAt > now - NOTIFICATION_HISTORY_MS }
        override fun admit(owner: String, commands: List<NotificationRead>, now: Long): Set<NotificationRead> {
            assertTrue("Drain must not run a capacity check", commands.isNotEmpty())
            reads.addAll(commands)
            return emptySet()
        }
        override fun expireObservations(owner: String, now: Long): Set<NotificationRead> {
            expiryChecks++
            return emptySet()
        }
        override fun acknowledge(owner: String, commands: List<NotificationRead>, seen: Map<String, Long>, now: Long, badge: NotificationCountLease?) {
            reads.removeAll(commands.toSet())
            this.seen.putAll(seen)
            if (badge != null) this.badge = badge
        }
        override fun entries(owner: String, rows: List<LeasedNotification>, removed: Set<String>, local: Boolean, reset: Boolean, badge: NotificationCountLease?) {
            if (reset) cloud.clear()
            val target = if (local) this.local else cloud
            target.keys.removeAll(removed)
            rows.associateByTo(target) { it.entry.id }
            if (badge != null) this.badge = badge
        }
    }

    @Test fun fullDiskDoesNotBlockAnotherOwnerAndFailedReceiptsRemainOrderedAcrossRestore() = runTest {
        val saved = Disk()
        val log = mutableListOf<String>()
        var full = true
        val disk = object : NotificationStorage by saved {
            override fun load(owner: String, now: Long): SavedNotifications {
                log.add("load $owner")
                return if (owner == "account:alice") saved.load(owner, now) else Disk().load(owner, now)
            }
            override fun admit(owner: String, commands: List<NotificationRead>, now: Long): Set<NotificationRead> {
                log.add("admit $owner " + commands.single().id)
                if (full) throw SQLiteFullException()
                return saved.admit(owner, commands, now)
            }
        }
        val model = NotificationsModel(disk, 1, backgroundScope, { _, _ -> error("offline") },
            StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.networkChanged(false)
        model.accountChanged("alice", "device")
        runCurrent()
        model.observe(team, listOf("first"))
        model.observe(team, listOf("second"))
        runCurrent()
        assertTrue(model.state.value.storageFailed)
        assertTrue(saved.reads.isEmpty())
        model.accountChanged("bob", "device")
        runCurrent()
        assertEquals("load account:bob", log.last())
        assertFalse(model.state.value.storageFailed)
        advanceTimeBy(10_000)
        assertEquals(3, log.size)
        full = false
        model.accountChanged("alice", "device")
        runCurrent()
        assertEquals(listOf("admit account:alice first", "admit account:alice second", "load account:alice"), log.takeLast(3))
        assertEquals(listOf("first", "second"), saved.reads.map { it.id })
        assertFalse(model.state.value.storageFailed)
    }

    @Test fun lockedRestoreBacksOffAndManualRetryWakesAFullDiskWithoutLosingTheQueue() = runTest {
        val saved = Disk()
        var loads = 0
        val disk = object : NotificationStorage by saved {
            override fun load(owner: String, now: Long): SavedNotifications {
                when (++loads) {
                    1 -> throw SQLiteDatabaseLockedException()
                    2 -> throw SQLiteFullException()
                }
                return saved.load(owner, now)
            }
        }
        val model = NotificationsModel(disk, 1, backgroundScope, { _, _ -> error("offline") },
            StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.networkChanged(false)
        model.accountChanged("alice", "device")
        model.observe(team, listOf("after-restore"))
        runCurrent()
        assertTrue(model.state.value.storageFailed)
        advanceTimeBy(249)
        assertEquals(1, loads)
        advanceTimeBy(1)
        runCurrent()
        assertEquals(2, loads)
        assertTrue(saved.reads.isEmpty())
        model.retryStorage()
        runCurrent()
        assertEquals(3, loads)
        assertFalse(model.state.value.storageFailed)
        assertEquals("after-restore", saved.reads.single().id)
    }

    @Test fun failedAcknowledgementRetriesOnlyTheLocalCommit() = runTest {
        val saved = Disk()
        val read = NotificationRead(team, "m")
        saved.reads.add(read)
        var commits = 0
        var sends = 0
        val disk = object : NotificationStorage by saved {
            override fun acknowledge(owner: String, commands: List<NotificationRead>, seen: Map<String, Long>, now: Long, badge: NotificationCountLease?) {
                if (++commits == 1) throw SQLiteFullException()
                saved.acknowledge(owner, commands, seen, now, badge)
            }
        }
        val model = NotificationsModel(disk, 1, backgroundScope, { _, cmd ->
            if (cmd.getString("action") == "notificationObserved") sends++
            JSONObject().put("seen", JSONArray()).put("count", 0)
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        runCurrent()
        assertTrue(model.state.value.storageFailed)
        assertEquals(setOf(read), saved.reads)
        model.retryStorage()
        runCurrent()
        assertTrue(saved.reads.isEmpty())
        assertEquals(1, sends)
        assertEquals(2, commits)
        assertFalse(model.state.value.storageFailed)
    }

    @Test fun pendingReadSurvivesOrdinaryRowChangeAndFallbackAndReceiptSurvivesRestart() = runTest {
        val item = entry(5)
        val ack = CompletableDeferred<JSONObject>()
        val disk = Disk()
        val dispatcher = StandardTestDispatcher(testScheduler)
        val model = NotificationsModel(disk, 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notices", "notificationItems" -> result(item)
                "notificationObserved" -> ack.await()
                "notificationCount" -> JSONObject().put("count", 9)
                else -> error(cmd.toString())
            }
        }, dispatcher) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("a" to NotificationShard(9, 1, emptyMap())))
        model.show(true)
        runCurrent()
        model.observe(team, listOf(checkNotNull(item.messageId)))
        runCurrent()
        assertEquals(8, model.count.value)
        model.badges(mapOf("a" to NotificationShard(9, 2, mapOf(item.id to "changed"))))
        runCurrent()
        assertTrue(model.state.value.entries.single().seen)
        assertEquals(8, model.count.value)
        model.listenerUnavailable()
        runCurrent()
        assertEquals(8, model.count.value)
        model.badges(mapOf("a" to NotificationShard(9, 2, emptyMap())))
        ack.complete(JSONObject().put("seen", JSONArray(listOf(JSONObject().put("id", item.id).put("seenAt", 1_000)))))
        runCurrent()
        assertTrue(disk.reads.isEmpty())

        val restored = NotificationsModel(disk, 1, backgroundScope, { _, _ -> error("offline") }, dispatcher) {
            1_000 + testScheduler.currentTime
        }
        restored.networkChanged(false)
        restored.accountChanged("alice", "device")
        runCurrent()
        assertEquals(8, restored.count.value)
        assertTrue(restored.state.value.entries.single().seen)
    }

    @Test fun openPreviewIsPurgedOnRemovalAndExpiresEvenWithLiveBadges() = runTest {
        val item = entry(8).copy(seen = true)
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notice" -> JSONObject().put("item", item.json())
                "notices" -> result(item)
                "notificationCount" -> JSONObject().put("count", 0)
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("a" to NotificationShard(0, 1, emptyMap())))
        runCurrent()
        assertEquals(item, model.open(item.id))
        assertEquals(item.id, model.previewLease.value?.id)
        model.badges(mapOf("a" to NotificationShard(0, 2, mapOf(item.id to "removed"))))
        assertNull(model.previewLease.value)
        assertEquals(item, model.open(item.id))
        advanceTimeBy(CLOUD_INBOX_AUTHORIZATION_MS + 1)
        runCurrent()
        assertNull(model.previewLease.value)
    }

    @Test fun localActionsReconcileByIdentityWithRestoredHistory() = runTest {
        val first = entry(1).copy(key = "assistant:device:session", generation = 0, result = "pending", kind = "input")
        val second = first.copy(id = entry(2).id, kind = "approval")
        val disk = Disk()
        disk.entries("device:device", listOf(LeasedNotification(first, 1_000), LeasedNotification(second, 1_000)), emptySet(), local = true)
        val model = NotificationsModel(disk, 1, backgroundScope, { _, _ -> error("local only") },
            StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged(null, "device")
        model.reconcileLocalActions(first.key, setOf(second.id))
        runCurrent()
        assertEquals("processed", model.state.value.entries.first { it.id == first.id }.result)
        assertEquals("pending", model.state.value.entries.first { it.id == second.id }.result)
        assertEquals(1, model.count.value)
    }

    @Test fun publishingSuppressesOnlyTheDurableSubsetOfExactPrivateActions() = runTest {
        val row = InboxItem(InboxRef("assistant", "source", "session", 0), "assistant", "Session",
            sourceCursor = 6, sourceRevision = 10, pendingActionCount = 2, pendingActionRevision = 4, failureRevision = 2)
        val input = checkNotNull(LocalAssistantAction.parse("F47AC10B-58CC-4372-A567-0E02B2C3D479", "input"))
        val approval = checkNotNull(LocalAssistantAction.parse("f47ac10b-58cc-4372-a567-0e02b2c3d478", "approval"))
        val newApproval = checkNotNull(LocalAssistantAction.parse("f47ac10b-58cc-4372-a567-0e02b2c3d477", "approval"))
        val catalog = AssistantCatalogEntry(row, InboxAssistantRoute(sessionId = "session"), publishable = true, actions = setOf(input, approval))
        val disk = Disk()
        val dispatcher = StandardTestDispatcher(testScheduler)
        val model = NotificationsModel(disk, 1, backgroundScope, { _, _ -> error("local test") }, dispatcher) { 1_000 }
        model.networkChanged(false)
        model.accountChanged("alice", "device")
        val template = entry(5).copy(key = row.key, generation = 0, lastActivityAt = 1_000)
        model.addLocal(template.copy(id = localAssistantResultId(row, "completion"), kind = "completion"))
        model.addLocal(template.copy(id = localAssistantFailureId(row), kind = "failure"))
        fun actionCard(action: LocalAssistantAction) = template.copy(id = localAssistantNoticeId(row.key, action.key, action.kind),
            kind = action.kind, result = "pending")
        model.addLocal(actionCard(input))
        runCurrent()
        val partial = model.privateNoticeVersions("alice", catalog)
        assertEquals(6, partial.getInt("through"))
        assertEquals(2, partial.getInt("failureRevision"))
        assertEquals(listOf(input.publishedId), partial.getJSONArray("pendingActionIds").strings())
        val command = catalog.publicationCommand("source", "secret", 1, 1, catalog.publicationActions(), partial)
        assertEquals(listOf(input.publishedId), command.getJSONObject("privateNoticeVersions").getJSONArray("pendingActionIds").strings())
        assertEquals(2, command.getJSONArray("pendingActions").length())
        model.addLocal(actionCard(approval))
        runCurrent()
        assertEquals(setOf(input.publishedId, approval.publishedId),
            model.privateNoticeVersions("alice", catalog).getJSONArray("pendingActionIds").strings().toSet())
        val later = catalog.copy(item = row.copy(sourceCursor = 7, sourceRevision = 11, pendingActionRevision = 5, failureRevision = 3),
            actions = setOf(input, newApproval))
        model.reconcileLocalActions(row.key, setOf(actionCard(input).id, actionCard(newApproval).id))
        runCurrent()
        val newer = model.privateNoticeVersions("alice", later)
        assertEquals(listOf(input.publishedId), newer.getJSONArray("pendingActionIds").strings())
        assertFalse(newer.has("through"))
        assertFalse(newer.has("failureRevision"))
    }

    @Test fun publicationCarriesNormalizedActionIdentitiesAndOnlyACompleteProof() {
        val row = InboxItem(InboxRef("assistant", "source", "session", 0), "assistant", "Session", pendingActionCount = 1)
        val input = checkNotNull(LocalAssistantAction.parse("F47AC10B-58CC-4372-A567-0E02B2C3D479", "input"))
        val catalog = AssistantCatalogEntry(row, InboxAssistantRoute(sessionId = "session"), publishable = true, actions = setOf(input))
        fun command(entry: AssistantCatalogEntry) = entry.publicationCommand("source", "secret", 1, 1, entry.publicationActions(), JSONObject())
        val action = command(catalog).getJSONArray("pendingActions").getJSONObject(0)
        assertEquals("8f400c257611ed5d30c0e6607ac61074307dfa24cf70a8e92c3e8147d67d2c70", action.getString("id"))
        assertEquals("input", action.getString("kind"))
        assertFalse(command(catalog.copy(actions = null)).has("pendingActions"))
        assertFalse(command(catalog.copy(item = row.copy(pendingActionCount = 2))).has("pendingActions"))
        assertEquals(0, command(catalog.copy(item = row.copy(pendingActionCount = 0), actions = null)).getJSONArray("pendingActions").length())
        val duplicate = checkNotNull(LocalAssistantAction.parse(input.key, "approval"))
        assertFalse(command(catalog.copy(item = row.copy(pendingActionCount = 2), actions = setOf(input, duplicate))).has("pendingActions"))
        val overCapacity = (0L..100L).mapTo(mutableSetOf()) {
            checkNotNull(LocalAssistantAction.parse(java.util.UUID(0, it).toString(), "input"))
        }
        assertFalse(command(catalog.copy(item = row.copy(pendingActionCount = overCapacity.size), actions = overCapacity)).has("pendingActions"))
        assertNull(LocalAssistantAction.parse("1-1-1-1-1", "input"))
        assertNull(LocalAssistantAction.parse(input.key, "custom"))
    }

    private fun JSONArray.strings(): List<String> = (0 until length()).map(::getString)

    @Test fun exactOpenHasPriorityOverOriginObservationsAfterReconnect() = runTest {
        val item = entry(8)
        val disk = Disk()
        disk.entries("account:alice", listOf(LeasedNotification(item, 1_000)), emptySet())
        val calls = mutableListOf<String>()
        val model = NotificationsModel(disk, 1, backgroundScope, { _, cmd ->
            cmd.getString("action").also(calls::add)
            JSONObject().put("count", 0)
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.networkChanged(false)
        model.accountChanged("alice", "device")
        model.observe(team, listOf("elsewhere"))
        runCurrent()
        assertEquals(item, model.open(item.id))
        assertTrue(model.hasSeen(item.id))
        model.networkChanged(true)
        runCurrent()
        assertEquals(listOf("notificationSeen", "notificationObserved", "notificationCount"), calls)
    }

    @Test fun receiptBeforeHistoryRefreshesTheBadgeWithoutAListenerChange() = runTest {
        val item = entry(5)
        val calls = mutableListOf<String>()
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            calls.add(cmd.getString("action"))
            when (cmd.getString("action")) {
                "notificationObserved" -> JSONObject().put("seen", JSONArray().put(JSONObject().put("id", item.id).put("seenAt", 1000)))
                "notificationCount" -> JSONObject().put("count", 17)
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        val snapshot = mapOf("0" to NotificationShard(18, 1, emptyMap()))
        model.badges(snapshot)
        runCurrent()
        assertEquals(18, model.count.value)
        model.observe(team, listOf("message-5"))
        runCurrent()
        assertEquals(listOf("notificationObserved", "notificationCount"), calls)
        assertEquals(17, model.count.value)
        model.badges(snapshot)
        assertEquals(17, model.count.value)
        assertTrue(model.state.value.entries.isEmpty())
    }

    @Test fun alreadySeenPageArrivingDuringReceiptStillReconcilesBadge() = runTest {
        val item = entry(5)
        val response = CompletableDeferred<JSONObject>()
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notices" -> result(item.copy(seen = true))
                "notificationObserved" -> response.await()
                "notificationCount" -> JSONObject().put("count", 17)
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(18, 1, emptyMap())))
        runCurrent()
        model.observe(team, listOf("message-5"))
        runCurrent()
        model.show(true)
        runCurrent()
        assertTrue(model.state.value.entries.single().seen)
        response.complete(JSONObject().put("seen", JSONArray().put(JSONObject().put("id", item.id).put("seenAt", 1000))))
        runCurrent()
        assertEquals(17, model.count.value)
    }

    @Test fun newerLoadedReceiptWinsOverInFlightCount() = runTest {
        val item = entry(5)
        val response = CompletableDeferred<JSONObject>()
        var counts = 0
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notices" -> result(item)
                "notificationObserved" -> {
                    val id = if (cmd.getJSONArray("messageIds").getString(0) == "message-5") item.id else entry(6).id
                    JSONObject().put("seen", JSONArray().put(JSONObject().put("id", id).put("seenAt", 1000)))
                }
                "notificationCount" -> if (++counts == 1) response.await() else JSONObject().put("count", 16)
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(18, 1, emptyMap())))
        model.show(true)
        runCurrent()
        model.observe(team, listOf("message-6"))
        runCurrent()
        assertEquals(1, counts)
        model.observe(team, listOf("message-5"))
        runCurrent()
        response.complete(JSONObject().put("count", 17))
        runCurrent()
        assertEquals(2, counts)
        assertEquals(16, model.count.value)
        assertTrue(model.state.value.entries.single().seen)
    }

    @Test fun newerBadgeWinsOverDelayedReadReconciliation() = checkDelayedCount(fail = false)

    @Test fun failedStaleCountDoesNotMarkTheNewerBadgeOffline() = checkDelayedCount(fail = true)

    private fun checkDelayedCount(fail: Boolean) = runTest {
        val item = entry(5)
        val response = CompletableDeferred<JSONObject>()
        var requested = false
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            when (cmd.getString("action")) {
                "notificationObserved" -> JSONObject().put("seen", JSONArray().put(JSONObject().put("id", item.id).put("seenAt", 1000)))
                "notificationCount" -> { requested = true; response.await() }
                else -> error(cmd.toString())
            }
        }, StandardTestDispatcher(testScheduler)) { 1000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(18, 1, emptyMap())))
        runCurrent()
        model.observe(team, listOf("message-5"))
        runCurrent()
        assertTrue(requested)
        model.badges(mapOf("0" to NotificationShard(16, 2, mapOf(item.id to "seen"), setOf(item.id))))
        if (fail) response.completeExceptionally(java.io.IOException("stale count"))
        else response.complete(JSONObject().put("count", 17))
        runCurrent()
        assertEquals(16, model.count.value)
        assertFalse(model.state.value.offline)
        assertTrue(model.state.value.entries.isEmpty())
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

    @Test fun restoredReceiptsPrioritizeExactIdsAndPreserveContiguousSourceGenerations() = runTest {
        val disk = Disk()
        val exact = (1..51).map { NotificationRead(null, entry(it).id) }
        val first = NotificationRead(team, "m1")
        val other = NotificationRead(team.copy(generation = 2), "m1")
        val last = NotificationRead(team, "m2")
        disk.reads.addAll(listOf(first, other) + exact + last)
        val calls = mutableListOf<JSONObject>()
        val model = NotificationsModel(disk, 1, backgroundScope, { _, cmd ->
            if (cmd.getString("action") != "notificationCount") calls.add(cmd)
            JSONObject().put("count", 0)
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        runCurrent()
        assertEquals(exact.map { it.id }.chunked(50), calls.take(2).map { it.getJSONArray("ids").strings() })
        assertEquals(listOf(1L, 2L, 1L), calls.drop(2).map { it.getLong("generation") })
        assertEquals(listOf("m1", "m1", "m2"), calls.drop(2).flatMap { it.getJSONArray("messageIds").strings() })
        assertEquals(calls.size, disk.expiryChecks)
        assertTrue(disk.reads.isEmpty())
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
        assertEquals(batches.size, disk.expiryChecks)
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

    @Test fun alertCheckCannotResurrectAnUnloadedNotificationAfterItWasRemoved() = runTest {
        val item = entry(1)
        val response = CompletableDeferred<JSONObject>()
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            assertEquals("notice", cmd.getString("action"))
            response.await()
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(1, 1, emptyMap())))
        runCurrent()
        val pending = async { model.peekAuthorized("alice", item.id) }
        runCurrent()
        model.badges(mapOf("0" to NotificationShard(0, 2, mapOf(item.id to "removed"))))
        runCurrent()
        response.complete(JSONObject().put("item", item.json()))
        assertNull(pending.await())
    }

    @Test fun exactReceiptSuppressesConcurrentAlertChecksEvenIfTheRowIsNotLoaded() = runTest {
        val item = entry(1)
        val responses = List(2) { CompletableDeferred<JSONObject>() }
        var calls = 0
        val model = NotificationsModel(Disk(), 1, backgroundScope, { _, cmd ->
            assertEquals("notice", cmd.getString("action"))
            responses[calls++].await()
        }, StandardTestDispatcher(testScheduler)) { 1_000 + testScheduler.currentTime }
        model.accountChanged("alice", "device")
        model.badges(mapOf("0" to NotificationShard(1, 1, emptyMap())))
        runCurrent()
        val pending = List(2) { async { model.peekAuthorized("alice", item.id) } }
        runCurrent()
        model.badges(mapOf("0" to NotificationShard(0, 2, mapOf(item.id to "seen"), setOf(item.id))))
        runCurrent()
        responses.forEachIndexed { index, response ->
            response.complete(JSONObject().put("item", item.json()))
            assertEquals(item.copy(seen = true), pending[index].await())
        }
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
