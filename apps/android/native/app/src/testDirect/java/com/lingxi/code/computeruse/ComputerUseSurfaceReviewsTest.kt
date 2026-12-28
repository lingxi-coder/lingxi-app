package com.lingxi.code.computeruse

import kotlinx.coroutines.CompletableDeferred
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
class ComputerUseSurfaceReviewsTest {
    private val target = ComputerUseWindowTarget("org.example.notes", 8)

    @Test fun callbackClosesGateAndAQueuedNewGenerationCannotEraseATransientViolation() = runTest {
        val rejected = mutableListOf<Long>()
        val reviews = ComputerUseSurfaceReviews(this, { 1L }, { rejected.add(it) })
        val finish = CompletableDeferred<Unit>()
        val inspected = mutableListOf<Long>()
        var released = 0
        reviews.begin(1)
        val gate = async { reviews.await(1) }
        runCurrent()
        assertFalse(gate.isCompleted)
        fun submit(generation: Long) = reviews.enqueue(1, generation, target, inspect = {
            inspected += generation
            if (generation == 1L) finish.await()
            generation != 2L
        }, release = { released++ })
        submit(1)
        runCurrent()
        repeat(50) { submit(2) }
        submit(3)
        reviews.end(1)
        runCurrent()
        assertFalse(gate.isCompleted)
        assertEquals(listOf(1L), inspected)
        finish.complete(Unit)
        assertFalse(gate.await())
        assertEquals(listOf(1L, 2L, 3L), inspected)
        assertEquals(listOf(1L), rejected)
        assertEquals(52, released)
    }

    @Test fun overflowAndWorkerErrorsFailClosedAndReleaseAllCapturedRoots() = runTest {
        val rejected = mutableListOf<Long>()
        val reviews = ComputerUseSurfaceReviews(this, { 7L }, { rejected.add(it) }, capacity = 2)
        var released = 0
        reviews.enqueue(7, 1, target, { true }, { released++ })
        reviews.enqueue(7, 2, target, { error("unreadable") }, { released++ })
        reviews.enqueue(7, 3, target, { true }, { released++ })
        assertEquals(listOf(7L), rejected)
        assertFalse(reviews.await(7))
        assertEquals(listOf(7L, 7L), rejected)
        assertEquals(3, released)
    }

    @Test fun stopWakesWaitersWithoutLettingOldWorkCloseTheNewGate() = runTest {
        var epoch = 1L
        var rejections = 0
        var retired = 0
        val reviews = ComputerUseSurfaceReviews(this, { epoch }, { rejections++ })
        val finish = CompletableDeferred<Unit>()
        reviews.enqueue(1, 1, target, { finish.await(); false }, {})
        reviews.enqueue(1, 2, target, { false }, { retired++ })
        val waiting = async { reviews.await(1) }
        runCurrent()
        assertFalse(waiting.isCompleted)
        epoch++
        reviews.sessionChanged()
        runCurrent()
        assertTrue(waiting.isCompleted)
        assertEquals(1, retired)
        assertTrue(reviews.await(epoch))
        finish.complete(Unit)
        runCurrent()
        assertEquals(0, rejections)
    }

    @Test fun failureDuringCleanupBlocksOnlyTheAffectedSession() = runTest {
        var epoch = 1L
        val reviews = ComputerUseSurfaceReviews(this, { epoch }, { error("stop failed") })
        reviews.enqueue(1, 1, target, { true }, { error("release failed") })
        assertFalse(reviews.await(1))
        epoch++
        reviews.sessionChanged()
        reviews.enqueue(epoch, 1, target, { true }, {})
        assertTrue(reviews.await(epoch))
    }

    @Test fun versionedWakeupDoesNotMissChangesAndHasABoundedFallback() = runTest {
        val changes = ComputerUseChanges()
        val before = changes.version
        changes.signal()
        changes.awaitAfter(before, 500)
        assertEquals(0L, testScheduler.currentTime)
        val waiting = async { changes.awaitAfter(changes.version, 500) }
        advanceTimeBy(200)
        assertFalse(waiting.isCompleted)
        changes.signal()
        waiting.await()
        assertEquals(200L, testScheduler.currentTime)
        changes.awaitAfter(changes.version, 500)
        assertEquals(700L, testScheduler.currentTime)
    }
}
