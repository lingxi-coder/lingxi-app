package com.lingxi.code.tabs

import com.lingxi.code.friends.FriendsVectors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Section 8.6 "Shell": every row of the shared tables, plus the edges the tables do not spell out. */
class TabLogicTest {
    @Test fun onlyPrimaryRootsOfferTheCompactDrawer() {
        for (row in SharedVectors.mobile.getJSONArray("drawerAvailable").objects()) {
            requireNotNull(AppTab.fromKey(row.getString("tab")))
            assertEquals(row.toString(), row.getBoolean("expect"), TabLogic.drawerAvailable(row.getInt("depth"), row.getBoolean("covered")))
        }
    }

    @Test fun tabForLinkMatchesTheSharedTable() {
        val rows = SharedVectors.mobile.getJSONArray("tabForLink").objects()
        assertEquals(21, rows.size)
        rows.forEach { row ->
            assertEquals(row.getString("route"), row.getString("expect"), TabLogic.tabForLink(row.getString("route")).key)
        }
    }

    /** D16: Friends links open the Friends tab (`links.tabForLink` of `friends-vectors.json`); `friends/...` is no route. */
    @Test fun tabForLinkMatchesTheFriendsRows() {
        val rows = FriendsVectors.rows("links", "tabForLink")
        assertEquals(14, rows.size)
        rows.forEach { row ->
            assertEquals("route '${row.getString("route")}'", row.getString("expect"), TabLogic.tabForLink(row.getString("route")).key)
        }
    }

    @Test fun tabBadgeTextMatchesTheSharedTable() {
        val rows = SharedVectors.mobile.getJSONArray("tabBadgeText").objects()
        assertEquals(7, rows.size)
        rows.forEach { row ->
            assertEquals("count ${row.getInt("n")}", row.stringOrNull("expect"), TabLogic.tabBadgeText(row.getInt("n")))
        }
    }

    @Test fun botsBadgeCountMatchesTheSharedVector() {
        val vector = SharedVectors.mobile.getJSONObject("botsBadgeCount")
        val waiting = vector.getJSONArray("input").objects().map { it.getInt("waitingThreads") }
        assertEquals(listOf(2, 0, 3), waiting)
        assertEquals(vector.getInt("expect"), TabLogic.botsBadgeCount(waiting))
    }

    @Test fun aNegativeWaitingCountNeverReducesTheBadge() {
        assertEquals(3, TabLogic.botsBadgeCount(listOf(-4, 3)))
        assertEquals(0, TabLogic.botsBadgeCount(emptyList()))
    }

    @Test fun aLinkTargetNamesItsTabOrNone() {
        assertEquals(AppTab.Chat, LinkTarget.Chat.tab)
        assertEquals(AppTab.Code, LinkTarget.Code.tab)
        assertEquals(AppTab.Bots, LinkTarget.Bots.tab)
        assertEquals(AppTab.Teams, LinkTarget.Teams.tab)
        assertEquals(AppTab.Friends, LinkTarget.Friends.tab)
        assertEquals(AppTab.Settings, LinkTarget.Settings.tab)
        assertNull(LinkTarget.Stay.tab)
        assertNull(LinkTarget.None.tab)
    }

    @Test fun everySectionIsInOneDrawerGroupOrTheFooter() {
        assertEquals(
            listOf(listOf(AppTab.Chat, AppTab.Code, AppTab.Cron), listOf(AppTab.Messages, AppTab.Friends, AppTab.Teams), listOf(AppTab.Bots)),
            AppTabGroup.entries.map { it.tabs },
        )
        assertEquals(setOf(AppTab.Settings, AppTab.Notifications), AppTab.entries.toSet() - AppTabGroup.entries.flatMap { it.tabs }.toSet())
    }

    @Test fun tabKeysAreTheSavedStateAndTagNames() {
        assertEquals(listOf("chat", "code", "cron", "notifications", "bots", "teams", "messages", "friends", "settings"), AppTab.entries.map { it.key })
        assertEquals(AppTab.Teams, AppTab.fromKey("teams"))
        AppTab.entries.forEach { assertEquals(it, AppTab.fromKey(it.key)) }
        assertNull(AppTab.fromKey("chats"))
        assertNull(AppTab.fromKey(null))
    }
}
