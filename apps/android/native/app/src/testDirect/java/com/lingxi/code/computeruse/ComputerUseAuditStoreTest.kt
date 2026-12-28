package com.lingxi.code.computeruse

import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ComputerUseAuditStoreTest {
    private val day = 24L * 60 * 60 * 1_000
    private val retention = 30 * day
    private suspend fun ComputerUseAuditStore.record(name: String) = append("device", name, ComputerUseRisk.Normal, "allowed", "ok")

    private fun inAuditDirectory(block: suspend CoroutineScope.(File) -> Unit) = runBlocking {
        val directory = Files.createTempDirectory("audit").toFile()
        try {
            block(directory)
        } finally { directory.deleteRecursively() }
    }

    private fun events(directory: File) = directory.listFiles()!!.filter { it.extension == "jsonl" }
        .flatMap { file -> file.readLines().map { JSONObject(it) } }
        .sortedBy { it.getLong("timestamp_ms") }

    private fun names(directory: File) = events(directory).map { it.getString("action_type") }

    @Test fun expiryBoundaryRestartFailureAndClear() = inAuditDirectory { directory ->
        var now = 1L
        ComputerUseAuditStore(directory, { now }).record("old")
        now += retention
        var moves = 0
        val next = ComputerUseAuditStore(directory, { now }) { from, to ->
            if (++moves == 1) throw IOException("simulated replace failure")
            check(from.renameTo(to))
        }
        next.record("boundary")
        assertEquals(0, moves)
        now++
        next.record("retry")
        assertEquals(listOf("old", "boundary", "retry"), names(directory))
        now += 60_000
        next.record("new")
        assertEquals(2, moves)
        assertEquals(listOf("boundary", "retry", "new"), names(directory))
        assertTrue(next.clear())
        assertTrue(directory.listFiles()!!.isEmpty())
        next.record("after")
        assertEquals(listOf("after"), names(directory))
    }

    @Test fun wholeDaysAreDeletedAndOnlyTheBoundaryIsCompacted() = inAuditDirectory { directory ->
        var now = 42L
        val rewritten = mutableListOf<String>()
        val store = ComputerUseAuditStore(directory, { now }) { from, to ->
            rewritten += to.name
            check(from.renameTo(to))
        }
        store.record("old")
        now = day + 10
        store.record("partial")
        now++
        store.record("retained")
        now = 2 * day
        store.record("fresh")
        val fresh = directory.resolve("events-2.jsonl")
        val original = fresh.readText()
        now = retention + day + 11
        store.record("today")
        assertFalse(directory.resolve("events-0.jsonl").exists())
        assertEquals(listOf("events-1.jsonl"), rewritten)
        assertEquals(original, fresh.readText())
        assertEquals(listOf("retained", "fresh", "today"), names(directory))
    }

    @Test fun legacyRetentionAndFailedClearAreRecoverable() = inAuditDirectory { directory ->
        val legacy = directory.resolve("events.jsonl")
        legacy.writeText(
            """{"timestamp_ms":1,"action_type":"old"}
               |malformed
               |{"timestamp_ms":2,"action_type":"keep"}
               |""".trimMargin(),
        )
        val store = ComputerUseAuditStore(directory, { retention + 2 })
        store.record("new")
        assertEquals(listOf("keep", "new"), names(directory))
        val temp = directory.resolve("events.jsonl.tmp")
        assertTrue(temp.mkdir())
        val obstruction = temp.resolve("in-use")
        obstruction.writeText("busy")
        val unrelated = directory.resolve("unrelated.txt")
        unrelated.writeText("keep")
        assertFalse(store.clear())
        assertTrue(temp.exists())
        assertFalse(legacy.exists())
        assertTrue(obstruction.delete())
        assertTrue(store.clear())
        assertFalse(temp.exists())
        assertTrue(unrelated.exists())
    }

    @Test fun clearIsABarrierForSlowWritesEvenAfterCancellation() = inAuditDirectory { directory ->
        val entered = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val store = ComputerUseAuditStore(directory, {
            entered.complete(Unit)
            check(release.await(5, TimeUnit.SECONDS))
            10L
        })
        val first = launch(start = CoroutineStart.UNDISPATCHED) { store.record("before") }
        withTimeout(5_000) { entered.await() }
        first.cancel()
        val clear = async(start = CoroutineStart.UNDISPATCHED) { store.clear() }
        val last = launch(start = CoroutineStart.UNDISPATCHED) { store.record("after") }
        release.countDown()
        first.join()
        assertTrue(clear.await())
        last.join()
        assertEquals(listOf("after"), names(directory))
    }

    @Test fun auditFailureKeepsExecutedResultAndPausesOnlyThatSession() = inAuditDirectory { directory ->
        val errors = mutableListOf<Long>()
        val gate = ComputerUseAuditGate { epoch, _ -> errors += epoch }
        val blockedDirectory = directory.resolve("unwritable").apply { writeText("not a directory") }
        val store = ComputerUseAuditStore(blockedDirectory)
        var attempts = 0
        suspend fun execute(epoch: Long) = gate.track(epoch, record = { store.record(it.result) }) { receipt ->
            attempts++
            receipt.dispatched()
            receipt.result = "success"
            true
        }
        assertTrue(execute(3))
        assertNotNull(gate.warning(3))
        gate.write(2) { throw IOException("late voice audit") }
        assertTrue(runCatching { execute(3) }.exceptionOrNull() is AndroidComputerUseFfiException.PermissionDenied)
        assertEquals(1, attempts)
        assertEquals(listOf(3L, 2L), errors)
        assertNull(gate.warning(4))
    }

    @Test fun protectedTargetStopsBeforeSlowWriteAndKeepsOriginalException() = runBlocking {
        val events = mutableListOf<String>()
        val release = CompletableDeferred<Unit>()
        val gate = ComputerUseAuditGate { _, _ -> events += "audit-failure" }
        val violation = AndroidComputerUseFfiException.ProtectedSurface("blocked")
        val result = async(start = CoroutineStart.UNDISPATCHED) {
            runCatching {
                gate.track<Unit>(5, record = {
                    events += it.result
                    release.await()
                    throw IOException("full")
                }) { receipt ->
                    receipt.dispatched()
                    receipt.protectedTarget { events += "stop" }
                    throw violation
                }
            }.exceptionOrNull()
        }
        assertEquals(listOf("stop", "protected-target"), events)
        release.complete(Unit)
        assertSame(violation, result.await())
        assertEquals(listOf("stop", "protected-target", "audit-failure"), events)
    }

    @Test fun cancellationAndPreflightFailureHaveDistinctRedactedReceipts() = inAuditDirectory { directory ->
        val gate = ComputerUseAuditGate { _, _ -> fail("write failed") }
        val store = ComputerUseAuditStore(directory)
        val write: suspend (ComputerUseActionReceipt) -> Unit = {
            store.append("device", "open_app", ComputerUseRisk.Normal, it.confirmation, it.result)
        }
        val failure = IOException("private preflight detail")
        val original = runCatching { gate.track<Unit>(1, write) { throw failure } }.exceptionOrNull()
        assertSame(failure, original)
        val pendingLaunch = launch(start = CoroutineStart.UNDISPATCHED) {
            gate.track<Unit>(1, write) { receipt ->
                receipt.dispatched()
                awaitCancellation()
            }
        }
        pendingLaunch.cancelAndJoin()
        val records = events(directory)
        assertEquals(listOf("not-dispatched", "dispatched-unconfirmed"), records.map { it.getString("result") })
        assertTrue(records.all { it.length() == 6 && !it.toString().contains("private") })
    }

    @Test fun foregroundTimeoutSurvivesAuditFailureWithoutRelaunch() = runBlocking {
        var starts = 0
        val gate = ComputerUseAuditGate { _, _ -> }
        val timeout = AndroidComputerUseFfiException.Timeout("foreground")
        val original = runCatching {
            gate.track<Unit>(1, record = {
                assertEquals("dispatched-unconfirmed", it.result)
                throw IOException("full")
            }) { receipt ->
                starts++
                receipt.dispatched()
                throw timeout
            }
        }.exceptionOrNull()
        assertSame(timeout, original)
        assertEquals(1, starts)
        assertNotNull(gate.warning(1))
    }
}
