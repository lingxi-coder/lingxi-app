package com.lingxi.code.teams

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TeamPreviewBudgetTest {
    @Test fun byteAndJobLimitsCoverDecodeAndReleaseOnCancellation() = runTest {
        val budget = TeamPreviewBudget(byteLimit = 12, parallelism = 2)
        val release = CompletableDeferred<Unit>()
        val started = mutableListOf<Int>()
        fun load(size: Int) = launch {
            budget.withPreview(size) {
                started += size
                release.await()
            }
        }
        val large = load(10)
        val queued = load(6)
        val small = load(1)
        testScheduler.runCurrent()
        assertEquals(listOf(10), started)
        queued.cancelAndJoin()
        val extra = load(1)
        testScheduler.runCurrent()
        assertEquals(listOf(10, 1), started)
        large.cancelAndJoin()
        testScheduler.runCurrent()
        assertEquals(listOf(10, 1, 1), started)
        release.complete(Unit)
        small.join()
        extra.join()
        assertTrue(runCatching { budget.withPreview(12) { error("decode failed") } }.isFailure)
        assertEquals("released", budget.withPreview(12) { "released" })
    }
}
