package com.lingxi.code.bots

import java.io.IOException
import java.util.concurrent.TimeoutException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PersonalTeamBackgroundTest {
    @Test fun failedLoadAndScheduleResubscribeWithCurrentApprovalAndKeepObserving() = runTest {
        val approvals = MutableStateFlow(true)
        val scheduled = mutableListOf<Boolean>()
        var reads = 0
        val observer = launch {
            reconcileTeamSchedule(observe = {
                if (++reads == 1) throw IOException("not readable")
                approvals
            }) { enabled ->
                scheduled.add(enabled)
                if (scheduled.size == 1) throw TimeoutException()
            }
        }
        advanceTimeBy(1_000)
        assertTrue(scheduled.isEmpty())
        runCurrent()
        assertEquals(listOf(true), scheduled)
        approvals.value = false
        advanceTimeBy(2_000)
        assertEquals(2, reads)
        runCurrent()
        assertEquals(listOf(true, false), scheduled)
        approvals.value = true
        runCurrent()
        assertEquals(listOf(true, false, true), scheduled)
        observer.cancelAndJoin()
        approvals.value = false
        advanceTimeBy(60_000)
        assertEquals(3, reads)
        assertEquals(3, scheduled.size)
    }

    @Test fun cancellationDuringRetryDelayStopsFurtherAttempts() = runTest {
        var reads = 0
        val observer = launch {
            reconcileTeamSchedule(observe = {
                reads++
                throw IOException()
            }) { throw AssertionError("No grant was loaded") }
        }
        runCurrent()
        observer.cancelAndJoin()
        advanceTimeBy(60_000)
        assertEquals(1, reads)
    }

    @Test fun workerVisitsOneQueueAndSendsOfflineBeforeReleasingTheDeployment() = runBlocking {
        val calls = mutableListOf<String>()
        val binding = PersonalTeamBinding("owner", "team", 1, "bot", "project", "host", "deployment", 1, 1, 1,
            "profile/model", "role", "grant", "definition", "none", emptyList(), emptyList())
        suspend fun visit(visible: Boolean, approved: Boolean) {
            PersonalTeamHostRunner(binding = binding, authorized = { approved }, polling = { !visible }, onePass = true,
                send = { action, payload, _ ->
                    when (action) {
                        "heartbeatDeployment" -> {
                            calls.add("ready=" + payload.getBoolean("ready"))
                            JSONObject().put("now", 1).put("onlineUntil", 60_000)
                        }
                        "listHostTasks" -> {
                            calls.add("queue")
                            JSONObject().put("tasks", JSONArray())
                        }
                        else -> throw AssertionError(action)
                    }
                },
                history = { _, _ -> throw AssertionError() },
                model = { _, _, _, _ -> throw AssertionError() },
                failed = "failed", delegated = "delegated",
            ).run()
        }
        visit(visible = true, approved = true)
        visit(visible = false, approved = false)
        assertTrue(calls.isEmpty())
        visit(visible = false, approved = true)
        assertEquals(listOf("ready=true", "queue", "ready=false"), calls)
    }

    @Test fun foregroundAndBackgroundSerializeOneDeploymentWithoutBlockingOthers() = runBlocking {
        val result = mutableListOf<String>()
        val release = CompletableDeferred<Unit>()
        val old = launch(start = CoroutineStart.UNDISPATCHED) {
            PersonalTeamHosting.exclusive("a") {
                result += "accepted"
                release.await()
                result += "delivered"
            }
        }
        val worker = launch(start = CoroutineStart.UNDISPATCHED) {
            PersonalTeamHosting.exclusive("a") { result += "worker" }
        }
        PersonalTeamHosting.exclusive("b") { result += "independent" }
        assertFalse(worker.isCompleted)
        release.complete(Unit)
        old.join()
        worker.join()
        assertEquals(listOf("accepted", "independent", "delivered", "worker"), result)
    }

    @Test fun cancelledWaiterCannotTakeOwnershipOrLeakTheLease() = runBlocking {
        val owner = launch(start = CoroutineStart.UNDISPATCHED) {
            PersonalTeamHosting.exclusive("a") { awaitCancellation() }
        }
        val waiter = launch(start = CoroutineStart.UNDISPATCHED) {
            PersonalTeamHosting.exclusive("a") { error("Cancelled waiter began polling") }
        }
        waiter.cancelAndJoin()
        owner.cancelAndJoin()
        assertTrue(PersonalTeamHosting.exclusive("a") { true })
    }
}
