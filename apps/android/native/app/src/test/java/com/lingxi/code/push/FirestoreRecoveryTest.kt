package com.lingxi.code.push

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class FirestoreRecoveryTest {
    @Test fun firstTeamLeavingDoesNotStrandAnotherTeam() = runTest {
        val recovery = FirestoreRecovery(this)
        var first = true
        var probes = 0
        var restarts = 0
        recovery.request("first", { first }, { probes++; true }) { restarts++; true }
        recovery.request("second", { true }, { probes++; true }) { restarts++; true }
        first = false
        advanceUntilIdle()
        assertEquals(1, probes)
        assertEquals(1, restarts)
    }

    @Test fun joiningDuringProbeAndReplacingWaitersRechecksTheCurrentReaders() = runTest {
        val recovery = FirestoreRecovery(this)
        val response = CompletableDeferred<Boolean>()
        var restarts = 0
        recovery.request("first", { true }, { response.await() }) { restarts++; true }
        advanceTimeBy(2_000)
        runCurrent()
        recovery.request("first", { false }, { error("duplicate probe") }) { error("unexpected restart") }
        recovery.request("second", { true }, { error("duplicate probe") }) { error("unexpected restart") }
        response.complete(true)
        advanceUntilIdle()
        assertEquals(1, restarts)

        var waiting = true
        recovery.request("new", { waiting }, { waiting = false; true }) { restarts++; true }
        advanceUntilIdle()
        assertEquals(1, restarts)
    }

    @Test fun retirementCannotRestartOrClearTheNextAccountsJob() = runTest {
        val recovery = FirestoreRecovery(this)
        val response = CompletableDeferred<Boolean>()
        var restarts = 0
        recovery.request("old", { true }, { response.await() }) { error("stale restart") }
        advanceTimeBy(2_000)
        runCurrent()
        recovery.cancel()
        recovery.request("new", { true }, { true }) { restarts++; true }
        response.complete(true)
        advanceUntilIdle()
        assertEquals(1, restarts)
    }

    @Test fun lateTeamKeepsProbingAfterTheFirstBudgetExpires() = runTest {
        val recovery = FirestoreRecovery(this)
        var probes = 0
        var restarts = 0
        recovery.request("first", { true }, { ++probes > 122 }) { restarts++; restarts > 1 }
        // 81 seconds for the first twenty probes, followed by 101 at eight seconds.
        advanceTimeBy(889_001)
        assertEquals(121, probes)
        recovery.request("second", { true }, { error("duplicate probe") }) { error("unexpected restart") }
        advanceUntilIdle()
        assertEquals(124, probes)
        assertEquals(2, restarts)
    }
}
