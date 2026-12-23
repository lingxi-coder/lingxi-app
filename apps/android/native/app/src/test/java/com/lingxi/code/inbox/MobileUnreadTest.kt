package com.lingxi.code.inbox

import com.lingxi.code.teams.TeamReadVisibility
import org.junit.Assert.*
import org.junit.Test

class MobileUnreadTest {
    @Test fun consecutiveNonCountingPagesDoNotDropTheBoundaryOrHideAGap() {
        val reader = TeamReadVisibility()
        for (first in 1L..250L step 50) {
            assertNull(reader.observe(0, emptySet(), 0, (first until first + 50).toSet()))
        }
        assertNull(reader.observe(0, setOf(252L), 10))
        assertNull(reader.observe(0, setOf(252L), 310))
        assertEquals(252L, reader.observe(0, emptySet(), 320, setOf(251L, 253L)))
    }

    @Test fun aKnownPageBoundarySurvivesPagingButAGapDoesNot() {
        for (bridge in listOf(emptySet<Long>(), setOf(50L))) {
            val reader = TeamReadVisibility()
            assertNull(reader.observe(49, emptySet(), 0, bridge))
            assertNull(reader.observe(49, setOf(51L), 100))
            assertEquals(if (bridge.isEmpty()) null else 51L, reader.observe(49, setOf(51L), 400))
        }
    }

    @Test fun observerMustSeeTheOtherUsersRequestButRequesterCanBridgeIt() {
        for (uid in listOf("viewer", "sender")) {
            val reader = TeamReadVisibility()
            val bridge = if (InboxReadPolicy.bridge(false, "user", "sender", uid)) setOf(1L) else emptySet()
            val replies = (2L..31L).toSet()
            assertNull(reader.observe(0, replies, 0, bridge))
            val result = reader.observe(0, replies, 300, bridge)
            if (uid == "viewer") {
                assertNull(result)
                assertNull(reader.observe(0, setOf(1L), 400))
                assertEquals(31L, reader.observe(0, setOf(1L), 700))
            } else assertEquals(31L, result)
        }
    }

    @Test fun recalledRowsDoNotAuthorizeAnUnloadedGapOrAnUnseenTail() {
        val reader = TeamReadVisibility()
        assertTrue(InboxReadPolicy.bridge(true, "user", "other", "viewer"))
        assertFalse(InboxReadPolicy.bridge(false, "shared_bot", "viewer", "viewer"))
        reader.observe(0, setOf(3L), 0)
        assertNull(reader.observe(0, setOf(3L), 300, setOf(1L)))
        assertEquals(3L, reader.observe(0, emptySet(), 301, setOf(1L, 2L, 4L)))
    }

    @Test fun receiptMustCoverTheWholePersonalRange() {
        assertEquals(31, InboxReadPolicy.count("bot_dm", 31, 0, 31))
        assertEquals(31, InboxReadPolicy.count("bot_dm", 31, 30, 31))
        assertEquals(0, InboxReadPolicy.count("bot_dm", 31, 31, 31))
        assertEquals(1, InboxReadPolicy.count("bot_dm", 1, 31, 32))
        assertEquals(1, InboxReadPolicy.count("channel", 1, 31, 31))
    }

    @Test fun stalePageBeforeTheWatermarkSeeksToFirstUnread() {
        assertEquals(91L, InboxReadPolicy.unreadStart("bot_dm", 90, 1, 50, 100))
    }

    @Test fun historyAndNotificationBoundaries() {
        assertEquals(11L, InboxReadPolicy.unreadStart("bot_dm", 10, 751, 800, 800))
        assertNull(InboxReadPolicy.unreadStart("bot_dm", 10, 11, 60, 800))
        assertNull(InboxReadPolicy.unreadStart("bot_dm", 800, 751, 800, 800))
        assertTrue(InboxReadPolicy.needsTally(18, true, false))
        assertFalse(InboxReadPolicy.needsTally(18, false, false))
        assertFalse(InboxReadPolicy.needsTally(18, true, true))
    }
}
