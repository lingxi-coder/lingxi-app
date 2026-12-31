package com.lingxi.code.inbox

import com.lingxi.code.teams.TeamMessageFailure
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files
import java.io.File
import java.util.UUID

class InboxContractTest {
    private val team = InboxRef("team", "pair_42", "chat", 4)
    private val assistant = InboxRef("assistant", "host", "session", 0)

    @Test fun privateChatPinsFollowTheDisplayedFilterAndDisappearDuringTitleSearch() {
        val first = InboxItem(InboxRef("team", "alice", "friend_chat", 1), "friend", "Alice", pinOrder = 1)
        val second = first.copy(ref = first.ref.copy(sourceId = "amy"), title = "Amy", pinOrder = 3, unreadCount = 1)
        val hidden = InboxItem(assistant, "assistant", "Assistant", pinOrder = 2)
        val recent = first.copy(ref = first.ref.copy(sourceId = "ada"), title = "Ada", pinOrder = null)
        val rows = listOf(first, hidden, second, recent)
        val query = InboxQuery(category = "messages")
        val unread = query.copy(filter = InboxFilter.Unread)
        val search = query.copy(search = "Ａ")
        assertEquals(listOf(first, second, recent), query.listed(rows))
        assertEquals(2, query.pinnedCount(query.listed(rows)))
        assertEquals(1, unread.pinnedCount(unread.listed(rows)))
        assertEquals(listOf(recent, first, second), search.listed(rows))
        assertEquals(0, search.pinnedCount(search.listed(rows)))
        assertEquals(0, query.pinnedCount(emptyList()))
        assertEquals("x".repeat(119), inboxSearchText("x".repeat(119) + "🐦"))
    }

    @Test fun privateChatSearchCombinesArchiveAndUnreadAndDoesNotSplitEmoji() {
        val row = InboxItem(InboxRef("team", "f_pair", "friend_chat", 1), "friend", "Alpha", unreadCount = 1, archived = true)
        val query = InboxQuery(InboxFilter.Unread, category = "messages", search = "  ＡＬ ", archivedOnly = true)
        val later = row.copy(title = "Alpine")
        val rows = listOf(later, row.copy(archived = false), row.copy(title = "Other"), row.copy(unreadCount = 0), row)
        assertEquals(listOf(row, later), query.listed(rows))
        assertEquals("x".repeat(119), query.copy(search = "x".repeat(119) + "🐦").searchPrefix)
        assertTrue(query.copy(filter = InboxFilter.All).listed(rows).all { it.archived })
        assertEquals(3, query.copy(archivedOnly = false).listed(rows).size)
    }

    @Test fun splitOnlyKnownValidationFailuresAndKeepTheOriginalWriteOrder() {
        val first = InboxOperation.read(team, 8, 2)
        val invalid = InboxOperation.read(team.copy(conversationId = "bad"), 3, 5)
        invalid.body.remove("through")
        val row = InboxItem(team, "team", "Team")
        val preferences = InboxOperation.preferences(row, JSONObject().put("archived", true))
        val queue = mutableListOf(first, invalid, preferences)
        val batcher = InboxWriteBatcher()
        val batch = batcher.next(queue)
        assertEquals(listOf(first, invalid), batch)
        assertFalse(batcher.splitRejected(2, TeamMessageFailure("SERVICE_UNAVAILABLE", 503)))
        assertFalse(batcher.splitRejected(2, TeamMessageFailure("INVALID_INPUT")))
        assertEquals(batch, batcher.next(queue))
        val failure = TeamMessageFailure("INVALID_INPUT", 400)
        assertTrue(batcher.splitRejected(batch.size, failure))
        assertTrue(batcher.next(queue).single() === first)
        queue.removeAt(0)
        batcher.completed()
        assertTrue(batcher.next(queue).single() === invalid)
        assertFalse(batcher.splitRejected(1, failure))
        queue.removeAt(0)
        batcher.completed()
        assertTrue(batcher.next(queue).single() === preferences)
    }

    @Test fun privateChatsOnlyMatchAnAcceptedFriendsHumanConversation() {
        val pair = InboxItem(InboxRef("team", "f_pair", "friend_chat", 1), "friend", "Friend")
        val query = InboxQuery(category = "messages")
        assertTrue(pair.matches(query))
        assertTrue(checkNotNull(InboxItem.parse(pair.copy(conversationKind = "dm").json())).matches(query))
        for (kind in listOf("channel", "group", "bot_dm")) assertFalse(pair.copy(conversationKind = kind).matches(query))
        assertFalse(pair.copy(category = "team", conversationKind = "dm").matches(query))
        assertFalse(pair.copy(ref = team).matches(query))
    }

    @Test fun pushTapWaitsForItsAuthenticatedRecipient() {
        val id = "8".repeat(64)
        val cloud = NotificationLaunch.Request(id, "alice")
        assertEquals(NotificationLaunch.Decision.WaitForAccount, cloud.decision(null))
        assertEquals(NotificationLaunch.Decision.Open, cloud.decision("alice"))
        assertEquals(NotificationLaunch.Decision.Discard, cloud.decision("bob"))
        val guest = NotificationLaunch.Request(id, null)
        assertEquals(NotificationLaunch.Decision.Open, guest.decision(null))
        assertEquals(NotificationLaunch.Decision.Discard, guest.decision("alice"))
    }

    @Test fun muteRestoreUsesTheConfirmedPreviousChannelMode() {
        val all = InboxItem(team, "team", "General", notificationMode = "all")
        val muted = InboxOperation.preferences(all, JSONObject().put("notificationMode", "none")).apply(all)
        assertEquals("none", muted.notificationMode)
        val restored = checkNotNull(InboxItem.parse(muted.json()))
        assertEquals("all", restored.restoredNotificationMode)
        assertEquals("mentions", muted.copy(notificationModeBeforeMute = null).restoredNotificationMode)
    }

    @Test fun friendUsesTeamKeyAndCanonicalParserRejectsMismatchedProjection() {
        val row = InboxItem(team, "friend", "Friend", peerUid = "peer")
        assertEquals(row, InboxItem.parse(row.json()))
        val recalled = row.copy(previewRecalled = true)
        assertEquals(recalled, InboxItem.parse(recalled.json()))
        assertFalse(row.json().has("previewRecalled"))
        assertEquals("team:pair_42:chat", row.key)
        assertNull(InboxItem.parse(row.json().put("key", "friend:pair_42:chat")))
        assertNull(InboxRef.fromKey("team:pair_42:../chat", 4))
    }

    @Test fun frozenReadCannotClearALaterManualUnreadOrResolveAnAction() {
        val item = InboxItem(team, "team", "Channel", sourceCursor = 50, readThrough = 5,
            manualUnreadRevision = 3, unreadCount = 12, pendingActionCount = 1)
        val frozen = InboxOperation.read(item, 25)
        val markedUnread = InboxOperation.unread(item).apply(item)
        val result = frozen.apply(markedUnread.copy(sourceCursor = 53))
        assertEquals(25L, result.readThrough)
        assertEquals(4L, result.manualUnreadRevision)
        assertTrue(result.manualUnread)
        assertTrue(result.attention)
        val cleared = InboxOperation.read(result, 53).apply(result)
        assertFalse(cleared.unread)
        assertTrue(cleared.attention)
        assertEquals(5L, cleared.manualUnreadRevision)
        assertEquals(53L, frozen.apply(cleared).readThrough)
        assertEquals(cleared, frozen.apply(cleared.copy(ref = team.copy(generation = 5))).copy(ref = team))
    }

    @Test fun aLatePageKeepsAPrimedReceiptAndPendingActionsAreAppliedAgainstThatVersion() {
        val page = InboxItem(team, "friend", "Friend", preview = "old", sourceCursor = 8,
            sourceRevision = 8, stateRevision = 1, readThrough = 3, unreadCount = 4)
        val primed = page.copy(preview = "new", sourceCursor = 10, sourceRevision = 11, stateRevision = 3,
            readThrough = 9, unreadCount = 1, manualUnread = true, manualUnreadRevision = 2)
        assertEquals(primed, page.mergeTeamSnapshot(primed))
        assertEquals(primed, primed.mergeTeamSnapshot(page))
        assertTrue(InboxOperation.read(page).apply(page.mergeTeamSnapshot(primed)).manualUnread)
        val cleared = InboxOperation.read(primed).apply(page.mergeTeamSnapshot(primed))
        assertEquals(10L, cleared.readThrough)
        assertEquals(3L, cleared.manualUnreadRevision)
        assertFalse(cleared.unread)
        val newMember = page.copy(ref = team.copy(generation = team.generation + 1), readThrough = 0)
        assertEquals(newMember, primed.mergeTeamSnapshot(newMember))
        assertEquals(newMember, newMember.mergeTeamSnapshot(primed))
        val fartherRead = page.copy(readThrough = 10)
        assertEquals(10L, fartherRead.mergeTeamSnapshot(primed).readThrough)
        assertEquals(0, fartherRead.mergeTeamSnapshot(primed).unreadCount)
    }

    @Test fun consecutiveReadCoalescesOnlyWithIdenticalObservedRevisions() {
        val first = InboxOperation.read(team, 21, 1, 7)
        assertNull(first.coalesce(InboxOperation.read(team, 20, 2, 7)))
        assertNull(first.coalesce(InboxOperation.read(team, 20, 1, 8)))
        val second = InboxOperation.read(team, 20, 1, 7)
        val merged = requireNotNull(first.coalesce(second))
        assertEquals(21L, merged.body.getLong("through"))
        assertEquals(1L, merged.body.getLong("manualUnreadRevision"))
        assertEquals(7L, merged.body.getLong("observedPendingActionRevision"))
        assertEquals(second.admission, merged.admission)
    }

    @Test fun twoDistinctManualMarksStayOrderedBeforeTheirFrozenRead() {
        val row = InboxItem(team, "team", "Channel", sourceCursor = 71, unreadCount = 1)
        val first = InboxOperation.unread(row)
        val afterFirst = first.apply(row)
        val second = InboxOperation.unread(afterFirst)
        assertNull(first.coalesce(second))
        val afterSecond = second.apply(afterFirst)
        val frozen = InboxOperation.read(afterSecond)
        assertEquals(2L, frozen.body.getLong("manualUnreadRevision"))
        assertTrue(frozen.apply(afterFirst).manualUnread)
        assertFalse(frozen.apply(afterSecond).manualUnread)
    }

    @Test fun preferenceRetriesKeepTheirIdentityAndIndependentObservationsBreakTheChain() {
        val item = InboxItem(team, "friend", "Title", pinOrder = 123)
        val mute = InboxOperation.preferences(item, JSONObject().put("notificationMode", "none"))
        val unpin = InboxOperation.preferences(item, JSONObject().put("pinOrder", JSONObject.NULL))
        assertNull(mute.coalesce(unpin))
        val (dependent, parent) = unpin.queuedPreference(item.preferencesRevision, mute, item.preferencesRevision)
        assertEquals(mute.admission, parent)
        assertEquals(unpin.body.getString("operationId"), dependent.body.getString("operationId"))
        assertNull(unpin.queuedPreference(item.preferencesRevision + 1, mute, item.preferencesRevision).second)
        val output = dependent.apply(mute.apply(item))
        assertEquals("none", output.notificationMode)
        assertNull(output.pinOrder)
    }

    @Test fun teamBadgeKeepsAConfirmedReadUntilAnAggregateStartedAfterItReturns() {
        val unread = InboxItem(team, "team", "Channel", sourceCursor = 12, readThrough = 10, unreadCount = 2)
        val operation = InboxOperation.read(unread)
        val other = mapOf("other_team" to TeamUnreadCounts(3))
        val old = other + (team.sourceId to TeamUnreadCounts(2))
        val baseline = TeamUnreadTotals().refresh(old, null, 0).totals
        assertEquals(mapOf("other_team" to ConversationUnread(3)), baseline.badges(mapOf(unread.key to unread), listOf(operation)))

        val read = operation.apply(unread)
        val confirmed = baseline.acknowledge(team, unread, read)
        assertEquals(mapOf("other_team" to ConversationUnread(3)), confirmed.badges(mapOf(read.key to read), emptyList()))
        assertEquals(mapOf("other_team" to ConversationUnread(3)), confirmed.badges(emptyMap(), emptyList()))
        assertEquals(mapOf("other_team" to ConversationUnread(3)), confirmed.badges(mapOf(unread.key to unread), listOf(operation)))
        val stale = confirmed.refresh(old + ("other_team" to TeamUnreadCounts(4)), null, baseline.revision)
        assertEquals(setOf(team.sourceId), stale.deferred)
        assertEquals(mapOf("other_team" to ConversationUnread(4)), stale.totals.badges(mapOf(read.key to read), emptyList()))
        val fresh = stale.totals.refresh(emptyMap(), setOf(team.sourceId), confirmed.revision)
        assertTrue(fresh.deferred.isEmpty())
        assertEquals(mapOf("other_team" to ConversationUnread(4)), fresh.totals.badges(mapOf(read.key to read), emptyList()))
    }

    @Test fun aFirstAggregateCannotDoubleCountAnInFlightWrite() {
        val unread = InboxItem(team, "team", "Channel", sourceCursor = 2, readThrough = 1, unreadCount = 1)
        val other = InboxItem(team.copy(conversationId = "other"), "team", "Other", sourceCursor = 3, unreadCount = 3)
        val operation = InboxOperation.read(unread)
        val first = TeamUnreadTotals().refresh(mapOf(team.sourceId to TeamUnreadCounts(3)), null, 0, setOf(team.sourceId))
        assertEquals(setOf(team.sourceId), first.deferred)
        assertEquals(ConversationUnread(3), first.totals.badges(mapOf(unread.key to unread, other.key to other), listOf(operation))[team.sourceId])
    }

    @Test fun teamBadgeKeepsManualRemindersOutOfTheMessageCount() {
        val unread = InboxItem(team, "team", "Channel", sourceCursor = 6, readThrough = 6, manualUnread = true)
        val operation = InboxOperation.read(unread)
        val baseline = TeamUnreadTotals().refresh(mapOf(team.sourceId to TeamUnreadCounts(manualCount = 1)), null, 0).totals
        assertEquals(ConversationUnread(0, manual = true), baseline.badges(mapOf(team.key to unread), emptyList())[team.sourceId])
        assertTrue(baseline.badges(mapOf(team.key to unread), listOf(operation)).isEmpty())
    }

    @Test fun sourceCursorSkipsNothingBetweenVisibleMessages() {
        assertEquals(9L, contiguousVisibleRead(9, listOf(12, 13)))
        assertEquals(11L, contiguousVisibleRead(9, listOf(11, 10, 11, 13)))
        assertEquals(9L, contiguousVisibleRead(9, listOf(7, 8, 9, 30)))
    }

    @Test fun assistantBaselineCountsOnlyAfterBarrierAndDispatchesNoActionClear() {
        val row = InboxItem(assistant, "assistant", "Build", baselineCursor = 100, readThrough = 100,
            sourceCursor = 103, unreadCount = 3, pendingActionCount = 2)
        val partial = InboxOperation.read(row, 101).apply(row)
        assertEquals(2, partial.unreadCount)
        assertTrue(partial.matches(InboxQuery(InboxFilter.Attention, "assistant", "build")))
        val latest = InboxOperation.read(partial).apply(partial)
        assertFalse(latest.matches(InboxQuery(InboxFilter.Unread)))
        assertTrue(latest.matches(InboxQuery(InboxFilter.Attention)))
        assertFalse(latest.copy(archived = true).needsBadge)
    }

    @Test fun mutedArchivedConversationStaysArchivedWhileUnreadOrAttentionMakesItDiscoverable() {
        val row = InboxItem(assistant, "assistant", "Build", sourceCursor = 2, readThrough = 1,
            unreadCount = 1, pendingActionCount = 1, archived = true, notificationMode = "none")

        assertFalse(row.matches(InboxQuery(InboxFilter.All)))
        assertTrue(row.matches(InboxQuery(InboxFilter.Archived)))
        assertTrue(row.matches(InboxQuery(InboxFilter.Unread, "assistant", "build")))
        assertTrue(row.matches(InboxQuery(InboxFilter.Attention, "assistant", "build")))
        assertFalse(row.needsBadge)

        val read = InboxOperation.read(row).apply(row)
        assertFalse(read.matches(InboxQuery(InboxFilter.Unread)))
        assertTrue(read.matches(InboxQuery(InboxFilter.Attention)))
        assertTrue(read.matches(InboxQuery(InboxFilter.Archived)))
        assertEquals("none", read.notificationMode)
        assertFalse(read.copy(pendingActionCount = 0).matches(InboxQuery(InboxFilter.Attention)))
    }

    @Test fun globalReadFreezesArchivedAssistantUnreadAndLeavesNewActivityUnseen() {
        val archived = InboxItem(assistant, "assistant", "Build", sourceCursor = 2, readThrough = 1,
            unreadCount = 1, pendingActionCount = 1, pendingActionRevision = 3, archived = true, notificationMode = "none")
        val alreadyRead = InboxItem(assistant.copy(conversationId = "read"), "assistant", "Read", sourceCursor = 1, readThrough = 1)
        val (frozenRow, operation) = freezeLocalAssistantReads(listOf(archived, alreadyRead)).single()
        assertEquals(archived, frozenRow)
        assertEquals(2L, operation.body.getLong("through"))
        assertEquals(3L, operation.body.getLong("observedPendingActionRevision"))
        assertFalse(operation.apply(archived).unread)

        val result = operation.apply(archived.copy(sourceCursor = 3, unreadCount = 2, pendingActionRevision = 4))
        assertTrue(result.unread)
        assertTrue(result.archived)
        assertEquals("none", result.notificationMode)
        assertEquals(1, result.pendingActionCount)
        assertEquals(4L, result.pendingActionRevision)
    }

    @Test fun runtimeOrdinalsRequireVisibleFinalIdentityWithoutSkippingUnseenMiddle() {
        val home = Files.createTempDirectory("assistant-inbox-contract").toFile()
        try {
            val session = UUID.randomUUID().toString()
            val indexed = home.resolve("inbox-activity/$session")
            val entries = indexed.resolve("entries").apply { mkdirs() }
            indexed.resolve("summary.json").writeText(JSONObject().put("sourceId", "host").put("cursor", 7)
                .put("baselineCursor", 4).put("lastMeaningfulAt", 1234).put("previewKind", "reply")
                .put("sourceRevision", 7).put("latestResultUuids", JSONArray(listOf("head"))).toString())
            for ((cursor, ids) in listOf(5 to listOf("draft", "final"), 6 to listOf("middle"), 7 to listOf("head"))) {
                entries.resolve("$cursor.json").writeText(JSONObject().put("cursor", cursor).put("resultUuids", JSONArray(ids)).toString())
            }
            assertEquals("head", AssistantActivity.parse(LocalAssistantActivity.summary(home, session))?.headMessageId)
            assertEquals(4L, LocalAssistantActivity.through(home, session, "host", 4, 7, setOf("draft", "head")))
            assertEquals(5L, LocalAssistantActivity.through(home, session, "host", 4, 7, setOf("final", "head")))
            assertEquals(7L, LocalAssistantActivity.through(home, session, "host", 4, 7, setOf("final", "middle", "head")))
            assertEquals(4L, LocalAssistantActivity.through(home, session, "other-source", 4, 7, setOf("final", "middle", "head")))
        } finally {
            home.deleteRecursively()
        }
    }

    @Test fun cloudLeaseExpiresAtFiveMinutesAndRejectsBackwardsClock() {
        val verifiedAt = 10_000L
        assertTrue(isCloudInboxLeaseFresh(verifiedAt, verifiedAt + CLOUD_INBOX_AUTHORIZATION_MS - 1))
        assertFalse(isCloudInboxLeaseFresh(verifiedAt, verifiedAt + CLOUD_INBOX_AUTHORIZATION_MS))
        assertFalse(isCloudInboxLeaseFresh(verifiedAt, verifiedAt - 1))
        assertFalse(isCloudInboxLeaseFresh(0, verifiedAt))
    }

    @Test fun renewalFollowsTheOldestDisplayedPageAndBacksOffIfItCannotRefresh() {
        val first = 1_000_000L
        val later = first + 60_000
        val latest = later + 60_000
        val due = first + CLOUD_INBOX_AUTHORIZATION_MS - 30_000
        assertEquals(due, cloudInboxRenewalAt(latest, sequenceOf(later, first, latest), 0))
        assertEquals(due + 15_000, cloudInboxRenewalAt(latest, sequenceOf(first, later), due))
        assertEquals(due + 120_000, cloudInboxRenewalAt(latest, emptySequence(), 0))
        assertEquals(due + 120_000, cloudInboxRenewalAt(latest, sequenceOf(latest, latest, latest), 0))
    }

    @Test fun consentRestoresWithAnOptOutRevisionThatSupersedesAnUnconfirmedEnable() {
        val enabling = AssistantConsent().change(true)
        assertFalse(AssistantConsent.load(null).enabled)
        val restored = AssistantConsent.load(enabling.json().toString())
        val disabling = restored.change(false)
        assertFalse(disabling.enabled)
        assertTrue(disabling.revision > enabling.revision)
        assertEquals(disabling, AssistantConsent.load(disabling.json().toString()).change(false))
    }

    @Test fun prefixAndSearchCursorShareTheWireNormalization() {
        val row = InboxItem(team, "team", "ＢＵＩＬＤ notes")
        assertTrue(row.matches(InboxQuery(search = " ｂｕｉ ")))
        assertFalse(row.matches(InboxQuery(search = "notes")))
        val after = InboxCursor(18, row.key, titleSort = inboxTitleSort(row.title)).json()
        assertEquals("build notes", after.getString("titleSort"))
        assertEquals(row.key, after.getString("key"))
    }

    @Test fun pendingApprovalHasSeparateClockAndFrozenReadObservation() {
        val raw = JSONObject().put("sourceId", "host").put("cursor", 0)
            .put("baselineCursor", 0).put("lastMeaningfulAt", 0).put("sourceRevision", 1)
            .put("pendingActionKind", "approval").put("pendingActionAt", 456).put("pendingActionCount", 1)
            .put("pendingActionRevision", 3).toString()
        val activity = requireNotNull(AssistantActivity.parse(raw))
        assertEquals("approval", activity.pendingActionKind)
        assertEquals(456L, activity.pendingActionAt)
        assertEquals(0L, activity.at)
        val row = InboxItem(assistant, "assistant", "Assistant", pendingActionCount = 1, pendingActionRevision = activity.pendingActionRevision)
        val read = InboxOperation.read(row)
        assertEquals(3L, read.body.getLong("observedPendingActionRevision"))
        assertTrue(read.apply(row).attention)
    }

    @Test fun remoteOrdinalReaderPagesAndStopsAtAnUnseenResult() = kotlinx.coroutines.runBlocking {
        fun page(after: Long, stop: Long) = JSONObject().put("cursor", 130).put("baselineCursor", 3)
            .put("items", JSONArray((after + 1..stop).map { n ->
                JSONObject().put("cursor", n).put("resultUuids", JSONArray(listOf("draft-$n", "final-$n")))
            })).put("hasMore", stop < 130).toString()
        val seen = (4L..130).filterNot { it == 59L }.map { "final-$it" }.toSet()
        val queries = mutableListOf<ULong>()
        val through = visibleRemoteAssistantThrough(3, 130, seen) { after ->
            queries += after
            page(after.toLong(), minOf(130, after.toLong() + 50))
        }
        assertEquals(listOf(3UL, 53UL), queries)
        assertEquals(58L, through)
    }

    @Test fun manualUnreadReplayIsRejectedByFrozenRevision() {
        val row = InboxItem(team, "team", "Channel", manualUnreadRevision = 9)
        val mark = InboxOperation.unread(row)
        assertEquals(9L, mark.body.getLong("expectedManualUnreadRevision"))
        val accepted = mark.apply(row)
        assertEquals(10L, accepted.manualUnreadRevision)
        assertEquals(accepted, mark.apply(accepted))
        val later = accepted.copy(manualUnread = false, manualUnreadRevision = 11)
        assertEquals(later, mark.apply(later))
    }

    @Test fun preferencePatchDoesNotRebaseOverAnotherDevicesUpdate() {
        val row = InboxItem(team, "team", "Channel", preferencesRevision = 4)
        val mute = InboxOperation.preferences(row, JSONObject().put("notificationMode", "none"))
        assertEquals(mute.body.getString("operationId"), JSONObject(mute.body.toString()).getString("operationId"))
        assertEquals(4L, mute.body.getLong("expectedPreferencesRevision"))
        val changed = mute.apply(row)
        assertEquals(5L, changed.preferencesRevision)
        val archive = InboxOperation.preferences(changed, JSONObject().put("archived", true))
        assertNull(mute.coalesce(archive))
        assertEquals(changed.copy(notificationMode = "all"), mute.apply(changed.copy(notificationMode = "all")))
    }

    @Test fun conversationConsentDefaultsOnAndPersistsAnIndependentTombstoneRevision() {
        val initial = AssistantConversationConsent(assistant, sourceRevision = 10)
        assertTrue(initial.consent.enabled)
        val disabled = initial.change(false, 9)
        assertFalse(disabled.consent.enabled)
        assertEquals(10L, disabled.sourceRevision)
        val restored = requireNotNull(AssistantConversationConsent.parse(disabled.json().toString()))
        assertEquals(disabled, restored)
        assertTrue(restored.change(true, 11).consent.revision > disabled.consent.revision)
    }

    @Test fun firstTurnFailureHasItsOwnIdentityBeforeAnyResult() {
        val raw = JSONObject().put("sourceId", "host").put("cursor", 0).put("baselineCursor", 0)
            .put("lastMeaningfulAt", 0).put("sourceRevision", 2).put("failed", true)
            .put("failureRevision", 1).put("failureAt", 8_000).toString()
        val activity = requireNotNull(AssistantActivity.parse(raw))
        assertTrue(activity.failed)
        assertEquals(0L, activity.cursor)
        assertEquals(1L, activity.failureRevision)
        assertEquals(8_000L, activity.failureAt)
        val row = InboxItem(assistant, "assistant", "Assistant", failureRevision = activity.failureRevision, attentionKind = "failure")
        assertEquals(1L, InboxOperation.read(row).body.getLong("observedFailureRevision"))
        assertFalse(InboxOperation.read(row, observeFailure = false).body.has("observedFailureRevision"))
        assertTrue(InboxOperation.read(row).apply(row).attention)
    }

    @Test fun notificationEntryKeepsAnExactSourceAcrossCacheRestarts() {
        val id = "a".repeat(64)
        val value = JSONObject().put("key", team.key).put("generation", team.generation)
            .put("id", id).put("through", 12).put("lastActivityAt", 1_000)
            .put("kind", "mention").put("messageId", "message_123").put("seenAt", JSONObject.NULL)
        val row = requireNotNull(NotificationEntry.parse(value))
        assertEquals(team, row.ref)
        assertEquals("message_123", row.messageId)
        assertFalse(row.seen)
        assertTrue(requireNotNull(NotificationEntry.parse(row.copy(seen = true).json())).seen)
        assertNull(NotificationEntry.parse(value.put("id", "wrong")))
    }

    @Test fun ordinaryNotificationsFollowTheSharedGroupingFixture() {
        val fixture = generateSequence(File(checkNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .map { it.resolve("packages/inbox/fixtures/notification-vectors.json") }.first { it.isFile }
        val vectors = JSONObject(fixture.readText())
        val kinds = vectors.getJSONArray("kindsNewestFirst")
        val rows = (0 until kinds.length()).map { index ->
            NotificationEntry(index.toString(16).padStart(64, '0'), team.key, team.generation, index.toLong(),
                kinds.getString(index), "Channel", "Team", 100L - index, false, null, null, null, null)
        }
        val sizes = vectors.getJSONArray("groups")
        assertEquals((0 until sizes.length()).map(sizes::getInt), groupNotifications(rows).map { it.size })
        assertEquals(vectors.getInt("initialCount"), rows.count { !it.seen })
    }

    @Test fun assistantNoticePreviewDecodesUtf16TextAndOmitsToolBlocks() {
        val serialized = JSONObject().put("available", true).put("messages", JSONArray().put(JSONObject().put("blocks", JSONArray()
            .put(JSONObject().put("type", "text").put("text", JSONObject().put("code_units", JSONArray(listOf(0xd83d, 0xde00)))))
            .put(JSONObject().put("type", "tool_result").put("result_json", "private tool output")))))
        assertEquals(listOf("😀"), assistantNoticeText(serialized.toString()))
        assertNull(assistantNoticeText(serialized.put("available", false).toString()))
    }
}
