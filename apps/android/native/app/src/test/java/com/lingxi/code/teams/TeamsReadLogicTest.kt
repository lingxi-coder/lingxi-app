package com.lingxi.code.teams

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** D12 / SPEC-mobile-team-bot-ui section 8.6: when the app marks a conversation read by itself. */
class TeamsReadLogicTest {
    @Test fun eachVisibleRowKeepsItsOwnDwellWhenTheViewportChanges() {
        val reader = TeamReadVisibility()
        assertNull(reader.observe(4, setOf(5L), 0))
        assertNull(reader.observe(4, setOf(5L, 6L), 200))
        assertEquals(100L, reader.nextDelay(200))
        assertEquals(5L, reader.observe(4, setOf(5L, 6L), 300))
        assertEquals(6L, reader.observe(4, setOf(6L), 500))
        assertNull(reader.observe(4, setOf(6L), 501))
    }

    @Test fun backgroundTimeDoesNotCountAndJumpingAheadNeverSkipsAGap() {
        val reader = TeamReadVisibility()
        assertNull(reader.observe(2, setOf(4L), 0))
        reader.pause()
        assertNull(reader.observe(2, setOf(4L), 1_000))
        assertNull(reader.observe(2, setOf(4L), 1_300))
        assertNull(reader.observe(2, setOf(3L), 1_301))
        assertEquals(4L, reader.observe(2, setOf(3L), 1_601))
    }

    @Test fun everyAutoMarkReadCaseMatchesTheVectors() {
        val cases = TeamsVectors.root.getJSONObject("mobile").getJSONArray("autoMarkRead").objects()
        assertEquals(10, cases.size)
        cases.forEach { case ->
            val input = case.getJSONObject("input")
            val got = TeamsReadLogic.autoMarkReadSeq(
                input.getBoolean("online"), input.getBoolean("fromCache"), input.getBoolean("foreground"),
                if (input.isNull("atBottomMs")) null else input.getLong("atBottomMs"), input.getLong("newestRenderedSeq"), input.getLong("lastReadSeq"),
                if (input.isNull("thresholdMs")) null else input.getLong("thresholdMs"),
            )
            assertEquals(case.getString("name"), if (case.isNull("expect")) null else case.getLong("expect"), got)
        }
    }

    @Test fun theShippedThresholdIsOneSecondAndTheDefaultArgumentUsesIt() {
        assertEquals(1000L, TeamsReadLogic.AUTO_MARK_READ_MS)
        assertEquals(12L, TeamsReadLogic.autoMarkReadSeq(online = true, fromCache = false, foreground = true, atBottomMs = 1000, newestRenderedSeq = 12, lastReadSeq = 9))
        assertEquals(null, TeamsReadLogic.autoMarkReadSeq(online = true, fromCache = false, foreground = true, atBottomMs = 999, newestRenderedSeq = 12, lastReadSeq = 9))
    }
}
