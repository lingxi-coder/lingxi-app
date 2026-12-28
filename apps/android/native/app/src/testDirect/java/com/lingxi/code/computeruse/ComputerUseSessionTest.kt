package com.lingxi.code.computeruse

import com.lingxi.code.bindings.android.AndroidComputerUseFfiException.SessionInactive
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ComputerUseSessionTest {
    private val session = ComputerUseSession { true }

    private fun activate(): ComputerUseServiceStart {
        val start = ComputerUseServiceStart(session.beginStart(), 1)
        assertTrue(session.claim(start))
        assertTrue(session.activate(start))
        return start
    }

    private fun stop(epoch: Long) {
        assertTrue(session.beginStop(epoch, null))
        session.finishStop(serviceEnabled = true)
    }

    private fun approval(id: String) = ComputerUseApproval(id, "example.notes", "tap", "Send", 100)

    @Test fun queuedActionCannotInheritTheNextSessionAcrossDispatcherOrMutex() = runTest {
        val worker = StandardTestDispatcher(testScheduler)
        var executions = 0
        for (pauseAtMutex in listOf(false, true)) {
            val start = activate()
            if (pauseAtMutex) session.operationMutex.lock()
            val result = async(start = CoroutineStart.UNDISPATCHED) {
                runCatching {
                    session.withActiveOperation(
                        dispatcher = if (pauseAtMutex) null else worker,
                        checkActive = { session.requireActiveState(it) },
                    ) { executions++ }
                }
            }
            assertFalse(result.isCompleted)
            stop(start.epoch)
            val replacement = activate()
            if (pauseAtMutex) session.operationMutex.unlock()
            assertTrue(result.await().exceptionOrNull() is SessionInactive)
            assertEquals(0, executions)
            stop(replacement.epoch)
        }
    }

    @Test fun oldResultIsDiscardedWhenSessionChangesDuringOperation() = runTest {
        activate()
        val result = runCatching {
            session.withActiveOperation(null, { session.requireActiveState(it) }) { epoch ->
                stop(epoch)
                activate()
                "old result"
            }
        }
        assertTrue(result.exceptionOrNull() is SessionInactive)
    }

    @Test fun stopBeforeOrDuringServiceStartupInvalidatesLateCommandsAndDestruction() {
        val notDelivered = ComputerUseServiceStart(session.beginStart(), 1)
        stop(notDelivered.epoch)
        val starting = ComputerUseServiceStart(session.beginStart(), 1)
        assertFalse(session.claim(notDelivered))
        assertTrue(session.claim(starting))
        stop(starting.epoch)
        assertFalse(session.activate(starting))
        val current = activate()
        assertFalse(session.activate(starting))
        val otherInstance = ComputerUseServiceStart(current.epoch, 1)
        assertNotEquals(current.stopIdentifier, otherInstance.stopIdentifier)
        assertFalse(session.beginStop(starting.epoch, "old service", starting))
        assertFalse(session.beginStop(current.epoch, "wrong instance", otherInstance))
        assertFalse(session.claim(otherInstance))
        assertTrue(session.owns(current))
        assertEquals(ComputerUseSessionState.Active, session.state.value.sessionState)
        assertNull(session.state.value.lastError)
        assertTrue(session.beginStop(current.epoch, "destroyed", current))
        assertThrows(SessionInactive::class.java) { session.requireActiveState(current.epoch) }
    }

    @Test fun staleApprovalRegistrationIsRejectedBeforePrompting() = runTest {
        val old = activate()
        stop(old.epoch)
        val current = activate()
        var shown = false
        val failure = runCatching {
            session.awaitApproval(old.epoch, approval("old"), 100) { shown = true }
        }.exceptionOrNull()
        assertTrue(failure is SessionInactive)
        assertFalse(shown)
        assertNull(session.approval.value)
        session.requireActiveState(current.epoch)
    }

    @Test fun stoppedWaiterCleanupAndStaleAnswersCannotAffectReplacement() = runTest {
        val first = activate()
        val old = async(start = CoroutineStart.UNDISPATCHED) {
            session.awaitApproval(first.epoch, approval("old"), 100) {}
        }
        assertTrue(session.beginStop(first.epoch, "locked", first))
        assertNull(session.approval.value)
        assertEquals(ComputerUseSessionState.Stopping, session.state.value.sessionState)
        session.finishStop(serviceEnabled = true)
        val second = activate()
        val current = async(start = CoroutineStart.UNDISPATCHED) {
            session.awaitApproval(second.epoch, approval("new"), 100) {}
        }
        // Let the old finally run only after a new waiter has registered.
        assertFalse(old.await())
        assertEquals(approval("new"), session.approval.value)
        assertEquals(ComputerUseSessionState.AwaitingApproval, session.state.value.sessionState)
        session.resolve("old", false, 10)
        session.resolve("new", true, 20)
        session.resolve("new", false, 30)
        assertTrue(current.await())
        assertNull(session.approval.value)
        assertEquals(ComputerUseSessionState.Active, session.state.value.sessionState)
    }

    @Test fun denialExpiryTimeoutAndPromptFailureAlwaysRetireTheWaiter() = runTest {
        val start = activate()
        assertFalse(session.awaitApproval(start.epoch, approval("denied"), 100) {
            session.resolve("denied", false, 10)
        })
        assertFalse(session.awaitApproval(start.epoch, approval("expired"), 100) {
            session.resolve("expired", true, 100)
        })
        assertFalse(session.awaitApproval(start.epoch, approval("timeout"), 100) {})
        assertTrue(runCatching {
            session.awaitApproval(start.epoch, approval("failed"), 100) { error("notification failed") }
        }.isFailure)
        assertTrue(session.awaitApproval(start.epoch, approval("next"), 100) {
            session.resolve("timeout", false, 20)
            session.resolve("next", true, 20)
        })
        assertNull(session.approval.value)
        assertEquals(ComputerUseSessionState.Active, session.state.value.sessionState)
    }

    @Test fun stopBetweenAnAllowedAnswerAndResumptionStillRejectsTheAction() = runTest {
        val start = activate()
        val pending = async(start = CoroutineStart.UNDISPATCHED) {
            session.awaitApproval(start.epoch, approval("approved"), 100) {}
        }
        session.resolve("approved", true, 10)
        assertTrue(session.beginStop(start.epoch, "locked"))
        assertFalse(pending.await())
        assertEquals(ComputerUseSessionState.Stopping, session.state.value.sessionState)
        assertNull(session.approval.value)
        session.finishStop(serviceEnabled = true)
        assertEquals(ComputerUseSessionState.Inactive, session.state.value.sessionState)
    }
}
