package com.lingxi.code.computeruse

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ComputerUseApprovalWindowTest {
    @Test fun lateLayoutRestartsTheQuietPeriodBeforeReadingBounds() = runTest {
        val changes = ComputerUseChanges()
        val waiting = async { changes.awaitApprovalWindowIdle {} }
        advanceTimeBy(300)
        changes.signal()
        advanceTimeBy(399)
        assertFalse(waiting.isCompleted)
        assertTrue(waiting.await())
        assertEquals(700L, testScheduler.currentTime)
    }

    @Test fun targetLossAbortsImmediatelyEvenIfTheOriginalWindowCouldReturn() = runTest {
        val changes = ComputerUseChanges()
        val lost = IllegalStateException("window changed")
        val waiting = async { runCatching { changes.awaitApprovalWindowIdle { throw lost } } }
        advanceTimeBy(80)
        changes.signal()
        val failure = waiting.await().exceptionOrNull()
        assertTrue(failure is IllegalStateException)
        assertEquals(lost.message, failure?.message)
        assertEquals(80L, testScheduler.currentTime)
    }

    @Test fun anUnstableWindowCannotExtendTheApprovalIndefinitely() = runTest {
        val changes = ComputerUseChanges()
        val waiting = async { changes.awaitApprovalWindowIdle {} }
        repeat(9) {
            advanceTimeBy(210)
            changes.signal()
        }
        assertFalse(waiting.await())
        assertEquals(2_000L, testScheduler.currentTime)
    }

    @Test fun cancellationDoesNotResumeTheApproval() = runTest {
        val changes = ComputerUseChanges()
        var verified = false
        val waiting = async { changes.awaitApprovalWindowIdle { verified = true } }
        runCurrent()
        waiting.cancel()
        waiting.join()
        assertTrue(waiting.isCancelled)
        assertFalse(verified)
    }
}
