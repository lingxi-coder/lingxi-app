package com.lingxi.code.cron

import com.lingxi.code.bots.BotMcpChanges
import com.lingxi.code.bots.PersonalBotBusyException
import com.lingxi.code.conversation.SessionAdmissionGate
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class CronEngineLifetimeTest {
    private val id = UUID.randomUUID().toString()
    private val scope = CronScope(id, id, "Bot", "/host", "/guest", personalBotProjectId = id)

    private suspend fun assertFenced() {
        val failure = runCatching { BotMcpChanges.withMutation(id) { fail("Leased Bot was mutable") } }.exceptionOrNull()
        assertTrue(failure is PersonalBotBusyException)
        BotMcpChanges.withMutation("other") { }
    }

    @Test fun cancellationWaitsForTheActualTurnEvenAfterTheOwnerBarrierHasFinished() = runTest {
        val running = CompletableDeferred<Unit>()
        val settling = CompletableDeferred<Unit>()
        val admitted = CompletableDeferred<Unit>()
        val barrierDone = CompletableDeferred<Unit>()
        val releaseNative = CompletableDeferred<Unit>()
        val events = mutableListOf<String>()
        val job = launch {
            withCronEngine(scope, build = { "handle" }, destroy = { events += "destroy engine" }) {
                runAdmitted(
                    cancelAndWait = {
                        settling.complete(Unit)
                        admitted.await()
                        events += "owner finished"
                        barrierDone.complete(Unit)
                    },
                    destroyAdmission = { events += "destroy admission" },
                ) {
                    running.complete(Unit)
                    releaseNative.await()
                    events += "model exited"
                }
            }
        }
        running.await()
        assertFenced()
        job.cancel()
        settling.await()
        assertFenced()
        assertTrue(events.isEmpty())
        admitted.complete(Unit)
        barrierDone.await()
        assertFenced()
        assertEquals(listOf("owner finished"), events)
        releaseNative.complete(Unit)
        job.join()
        assertEquals(listOf("owner finished", "model exited", "destroy admission", "destroy engine"), events)
        assertTrue(job.isCancelled)
        BotMcpChanges.withMutation(id) { }
    }

    @Test fun ordinaryProjectsKeepNormalCoroutineCancellation() = runTest {
        val running = CompletableDeferred<Unit>()
        val job = launch {
            withCronEngine(scope.copy(personalBotProjectId = null), { "handle" }, {}) {
                runAdmitted(cancelAndWait = {}, destroyAdmission = {}) {
                    running.complete(Unit)
                    awaitCancellation()
                }
            }
        }
        running.await()
        job.cancel()
        job.join()
        BotMcpChanges.withMutation(id) {}
    }

    @Test fun transientBarrierFailureRecoversTheSameAdmissionWithoutReplayingTheTurn() = runTest {
        val attempt = CronOwnerAdmissionAttempt { _, _ -> true }
        var barriers = 0
        var turns = 0
        var destroyed = 0
        try {
            withCronEngine(scope, { "handle" }, {}) {
                runAdmitted(cancelAndWait = {
                    assertFenced()
                    attempt.settleAfterCaller {
                        if (++barriers == 1) error("temporary failure")
                        assertTrue(SessionAdmissionGate.hasBarrierFailure())
                    }
                }, destroyAdmission = { destroyed++ }) { turns++ }
            }
            assertEquals(1, turns)
            assertEquals(2, barriers)
            assertEquals(1, destroyed)
            assertFalse(SessionAdmissionGate.hasBarrierFailure())
            BotMcpChanges.withMutation(id) { }
        } finally {
            attempt.settleAfterCaller { }
            SessionAdmissionGate.completeOwnerScan(SessionAdmissionGate.scanEpoch())
        }
    }

    @Test fun failedNativeBarrierDoesNotAllowTheBotToBeEdited() = runTest {
        var destroyed = false
        var destroyedAdmission = false
        val failure = runCatching {
            withCronEngine(scope, build = { "handle" }, destroy = { destroyed = true }) {
                runAdmitted(cancelAndWait = { error("barrier failed") }, destroyAdmission = { destroyedAdmission = true }) {}
            }
        }.exceptionOrNull()
        assertEquals("barrier failed", failure?.message)
        assertTrue(destroyedAdmission)
        assertTrue(destroyed)
        assertFenced()
    }

    @Test fun modelAndAcknowledgementReadsReleaseAfterDestructionEvenOnFailure() = runTest {
        var destroyed = false
        val failure = runCatching {
            withCronEngine(scope, build = { "handle" }, destroy = { destroyed = true }) {
                assertFenced()
                error("read failed")
            }
        }.exceptionOrNull()
        assertEquals("read failed", failure?.message)
        assertTrue(destroyed)
        BotMcpChanges.withMutation(id) { }
    }

    @Test fun aRefusedLeaseNeverBuildsAnEngineAndConstructionFailureDoesNotLeakALease() = runTest {
        BotMcpChanges.withMutation(id) {
            val busy = runCatching { withCronEngine(scope, { fail("read credentials") }, {}) {} }.exceptionOrNull()
            assertTrue(busy is CronBotBusyException)
        }
        val failed = runCatching {
            withCronEngine<Unit, Unit>(scope, { error("cannot build") }, { fail("no handle") }) { fail("no engine") }
        }.exceptionOrNull()
        assertEquals("cannot build", failed?.message)
        BotMcpChanges.withMutation(id) { }
    }
}
