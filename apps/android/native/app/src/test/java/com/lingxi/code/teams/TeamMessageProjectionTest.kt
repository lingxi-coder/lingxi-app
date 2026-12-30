package com.lingxi.code.teams

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

class TeamMessageProjectionTest {
    @Test fun messageCopiesRecomputeCreationTime() {
        val first = TeamMessage("m", 1L, "u", "user", "Hello", 1L, "c", false, null, null, createdAt = "1970-01-01T00:00:00Z")
        assertEquals(0L, first.createdAtMs)
        assertEquals(1000L, first.copy(createdAt = "1970-01-01T00:00:01Z").createdAtMs)
        assertNull(first.copy(createdAt = null).createdAtMs)
        assertNull(first.copy(createdAt = "bad").createdAtMs)
    }

    @Test fun oneUnreadableJournalDoesNotStarveTheOtherScopes() {
        val directory = Files.createTempDirectory("lingxi-scan-").toFile()
        try {
            val storage = TeamCommandStorage(directory)
            val reader = TeamCommandStorage(directory)
            val before = reader.revision
            for (id in listOf("a", "b", "c")) {
                storage.update("owner", id, 1) { it.copy(outbox = listOf(JSONObject().put("changeId", id))) }
            }
            assertTrue(reader.revision > before)
            val broken = directory.listFiles()!!.single { JSONObject(it.readText()).getString("teamId") == "b" }
            val content = broken.readText()
            assertTrue(broken.delete() && broken.mkdir())
            val first = reader.scanPending("owner")
            assertEquals(setOf("a", "c"), first.pending.map { it.teamId }.toSet())
            assertEquals(listOf(broken), first.failed)
            assertTrue(broken.delete())
            broken.writeText(content)
            assertTrue(reader.scanPending("other", first.failed).pending.isEmpty())
            assertEquals(listOf("b"), reader.scanPending("owner", first.failed).pending.map { it.teamId })
            assertNull(TeamCommandStorage(broken).scanPending("owner").failed)
        } finally { directory.deleteRecursively() }
    }

    @Test fun botBadgeKeepsManualReminderAndNewerDirectoryRange() {
        val chat = TeamMessageConversation("observed", "bot_dm", "Bot", listOf("user:other", "shared_bot:bot"), 31, 40, 31)
        val read = TeamDirectoryRead.parse(JSONObject().put("shard", "1").put("lastReadSeq", 0)
            .put("unreadCount", 31).put("unreadSourceCursor", 31).put("manualUnread", true), emptyMap())
        assertEquals(31, chat.badge(null, read).count)
        val confirmed = chat.copy(confirmedReadSeq = 31)
        assertEquals(0, confirmed.badge(null, read).count)
        assertTrue(confirmed.badge(null, read).manual)
        assertEquals(31, confirmed.badge(null, read.copy(sourceCursor = null)).count)
        assertEquals(1, confirmed.badge(null, read.copy(sourceCursor = 32, unreadCount = 1)).count)
        assertEquals(31L, chat.merging(confirmed).confirmedReadSeq)
    }

    @Test fun journalRetainsCommandsWithoutMessageHistoryAcrossRestart() {
        val directory = Files.createTempDirectory("lingxi-team-commands-").toFile()
        try {
            val first = TeamCommandStorage(directory)
            val intent = JSONObject().put("changeId", "pending001").put("text", "Pending text").put("attempted", true)
            first.update("owner", "test-team", 1) { old -> old.copy(outbox = listOf(intent), conversations = listOf(TeamMessageConversation("test-chat", "dm", "Private history", listOf("user:owner"), 1, 1, 0))) }
            val recovered = TeamCommandStorage(directory).load("owner", "test-team", 1)
            assertTrue(recovered.threads.isEmpty()); assertTrue(recovered.conversations.isEmpty())
            assertEquals(intent.toString(), recovered.outbox.single().toString())
            val json = JSONObject(directory.listFiles()!!.single().readText())
            assertFalse(json.has("threads")); assertFalse(json.has("conversations"))
            assertTrue(first.load("owner", "test-team", 2).outbox.isEmpty())
            assertTrue(first.load("another", "test-team", 1).outbox.isEmpty())
            try { first.update("owner", "test-team", 1) { throw TeamMessageFailure("INJECTED_CRASH") }; fail("Expected failure") } catch (_: TeamMessageFailure) { }
            assertEquals(intent.toString(), first.load("owner", "test-team", 1).outbox.single().toString())
        } finally { directory.deleteRecursively() }
    }
    @Test fun unrelatedStoredHistoryIsErasedWithoutLosingCurrentCommands() {
        val directory = Files.createTempDirectory("lingxi-team-history-retirement-").toFile()
        try {
            val storage = TeamCommandStorage(directory)
            storage.update("owner", "test-team", 1) { it.copy(outbox = listOf(JSONObject().put("changeId", "stable001"))) }
            val file = directory.listFiles()!!.single()
            file.writeText(JSONObject(file.readText()).put("threads", JSONObject().put("old", "plaintext")).put("conversations", "old").toString())
            assertEquals("stable001", storage.load("owner", "test-team", 1).outbox.single().getString("changeId"))
            assertFalse(file.readText().contains("plaintext")); assertFalse(JSONObject(file.readText()).has("conversations"))
            file.writeText(JSONObject(file.readText()).put("extra", "old body").toString())
            storage.update("owner", "test-team", 1) { it.copy(outbox = it.outbox + JSONObject().put("changeId", "stable002")) }
            assertFalse(file.readText().contains("old body"))
            assertEquals(listOf("stable001", "stable002"), TeamCommandStorage(directory).load("owner", "test-team", 1).outbox.map { it.getString("changeId") })
        } finally { directory.deleteRecursively() }
    }
    @Test fun onlyJournaledChannelFilesSurviveRestart() {
        val directory = Files.createTempDirectory("team-files-").toFile()
        try {
            val storage = TeamCommandStorage(directory)
            val scratch = java.io.File(directory, "retry")
            val staged = TeamRetryFiles(scratch, 16)
            val bytes = "pending".toByteArray()
            val key = "owner:team:1:chat"
            val source = staged.save(key, "file_001", bytes)
            staged.save(key, "file_002", bytes)
            val file = TeamDraftFile("file_001", "notes.txt", "text/plain", bytes.size, TeamDraftFile.State.Ready, source = source)
            val cmd = JSONObject("""{"action":"submit","payload":{"attachments":["file_001"]},"error":"CHANNEL_MODE_CHANGED"}""")
            assertFalse(java.io.File(directory, "draft-files").exists())
            storage.update("owner", "team", 1, "chat", listOf(file)) { it.copy(outbox = listOf(cmd)) }
            val folder = java.io.File(directory, "draft-files").listFiles()!!.single()
            val orphan = java.io.File(folder, "file_003").apply { writeBytes(bytes) }
            TeamRetryFiles(scratch).prepare()
            val reopened = TeamCommandStorage(directory)
            reopened.pruneDraftFiles()
            assertTrue(scratch.listFiles()!!.isEmpty())
            assertFalse(orphan.exists())
            assertArrayEquals(bytes, reopened.loadDraftFile("owner", "team", 1, "file_001", bytes.size))
            reopened.update("owner", "team", 1) { it.copy(outbox = emptyList()) }
            reopened.pruneDraftFiles()
            assertTrue(folder.listFiles()!!.isEmpty())
        } finally { directory.deleteRecursively() }
    }

    @Test fun explicitModeRetryChangesCommandIdentityAndPreservesItsAttachment() {
        val original = JSONObject("""{"action":"submit","schemaVersion":1,"commandId":"old_command","attempted":true,"error":"CHANNEL_MODE_CHANGED","payload":{"channelMode":"chat","channelGeneration":7,"changeId":"old_command","messageId":"old_message","text":"Keep this draft","attachments":["upload_0001"]}}""")
        assertTrue(canRetryChannelMode(original, "posts", 7))
        assertFalse(canRetryChannelMode(original, "posts", 8))
        val reply = JSONObject(original.toString()).also { outboxPayload(it).put("replyTo", "old_parent") }
        assertFalse(canRetryChannelMode(reply, "posts", 7))
        assertEquals("Keep this draft", recoverChannelDraft(reply)?.text)
        assertNull(recoverChannelDraft(reply)?.replyToId)
        val retry = retryChannelModeIntent(original, "posts", "fresh_command", "fresh_message")
        assertFalse(retry.has("error"))
        assertFalse(retry.has("attempted"))
        assertEquals("fresh_command", retry.getString("commandId"))
        assertEquals("fresh_message", outboxPayload(retry).getString("messageId"))
        assertEquals(listOf("upload_0001"), outboxPayload(retry).getJSONArray("attachments").strings())
        assertEquals("old_command", original.getString("commandId"))
    }

    @Test fun aMessageKeepsItsServerTimeAsIsoTextAndMilliseconds() {
        val wire = JSONObject().put("id", "m1").put("seq", 3).put("author", JSONObject().put("kind", "user").put("uid", "u2")).put("kind", "text").put("text", "hi").put("changeSeq", 3).put("changeId", "c1")
            .put("createdAt", "2026-11-02T08:00:00Z")
        val stamped = TeamMessage.parse(wire)
        assertEquals("2026-11-02T08:00:00Z", stamped.createdAt); assertEquals(1793606400000L, stamped.createdAtMs)
        // A timestamp the server has not stamped yet has no time, so the stream never groups or dates it.
        val pending = TeamMessage.parse(JSONObject(wire.toString()).put("createdAt", JSONObject.NULL))
        assertNull(pending.createdAt); assertNull(pending.createdAtMs)
        assertNull(TeamMessage.parse(JSONObject(wire.toString()).also { it.remove("createdAt") }).createdAtMs)
        assertNull(stamped.copy(createdAt = "not a time").createdAtMs)
    }

    @Test fun aBotMessageTakesItsBotKeyFromTheAuthor() {
        val wire = JSONObject().put("id", "m2").put("seq", 4).put("author", JSONObject().put("kind", "shared_bot").put("uid", "u5").put("sharedBotId", "sharedbot_b")).put("kind", "text").put("text", "done").put("changeSeq", 4).put("changeId", "c2")
        assertEquals("sharedbot_b", TeamMessage.parse(wire).sharedBotId)
        assertNull(TeamMessage.parse(JSONObject(wire.toString()).put("author", JSONObject().put("kind", "user").put("uid", "u2"))).sharedBotId)
    }

    @Test fun aConversationDocumentCarriesItsPointerBotKeysAndTheOwnWatermark() {
        val pointer = mapOf("id" to "m9", "seq" to 9L, "at" to null, "preview" to "see you", "author" to mapOf("kind" to "user", "uid" to "u2"), "recalled" to true)
        val data = mapOf("kind" to "group", "title" to "Crew", "participants" to listOf("user:u1", "user:u2", "shared_bot:sharedbot_b"), "lastSeq" to 9L, "lastChangeSeq" to 11L, "lastMessage" to pointer)
        val parsed = TeamMessageConversation.fromDocument("c9", data, 4) { null }
        assertEquals(listOf("sharedbot_b"), parsed.sharedBotIds)
        assertEquals(4L, parsed.lastReadSeq)
        assertEquals(TeamLastMessage("m9", 9, null, "user", "u2", null, "see you", true), parsed.lastMessage)
        assertEquals(11L, parsed.lastChangeSeq)
        // Re-reading the same document never moves the watermark or the sequence numbers backwards.
        val merged = parsed.copy(lastSeq = 2, lastChangeSeq = 3, lastReadSeq = 1, lastMessage = null).merging(parsed)
        assertEquals(9L, merged.lastSeq); assertEquals(11L, merged.lastChangeSeq); assertEquals(4L, merged.lastReadSeq)
        assertEquals(parsed.lastMessage, merged.lastMessage)
        val beforeRecall = parsed.copy(lastChangeSeq = 10, lastMessage = parsed.lastMessage!!.copy(recalled = false))
        assertEquals(true, beforeRecall.merging(parsed).lastMessage?.recalled)
        assertEquals(true, parsed.merging(beforeRecall).lastMessage?.recalled)
    }

    @Test fun directoryCountsUseOnlyTheRecipientProjection() {
        val wire = JSONObject().put("id", "dm").put("shard", "14").put("lastReadSeq", 3)
        val signals = mapOf("14" to 7L)
        assertTrue(runCatching { TeamDirectoryRead.parse(wire, signals) }.isFailure)
        val projected = TeamDirectoryRead.parse(wire.put("unreadCount", 0), signals)
        assertEquals(7L, projected.signalRevision)
        assertEquals(0, projected.badge().count)
        val manual = TeamDirectoryRead.parse(wire.put("manualUnread", true), signals).badge()
        assertTrue(manual.active)
        assertEquals(0, manual.count)
    }

    @Test fun aBusyShardCanPublishVersionedCountsAndAStableOmissionPurgesTheOldRow() {
        val before = mapOf("1" to 5L, "2" to 7L)
        val after = before + ("1" to 6L)
        fun read(shard: String, source: Long, personal: Long) = TeamDirectoryRead.parse(JSONObject()
            .put("shard", shard).put("lastReadSeq", 4).put("unreadCount", 2)
            .put("unreadSourceRevision", source).put("unreadStateRevision", personal), before)
        val old = mapOf("busy" to read("1", 4, 2), "revoked" to read("2", 1, 1), "other" to read("2", 2, 1))
        val newer = read("1", 6, 3)
        val requested = setOf("busy", "revoked")
        val result = TeamDirectoryRead.applyBatch(old, requested, mapOf("busy" to newer), before, after)
        assertEquals(newer, result["busy"])
        assertEquals(5L, result["busy"]?.signalRevision)
        assertEquals(null, result["revoked"])
        assertEquals(old["other"], result["other"])
        assertEquals(newer, TeamDirectoryRead.applyBatch(result, setOf("busy"), mapOf("busy" to read("1", 5, 2)), before, after)["busy"])
        assertEquals(newer, TeamDirectoryRead.applyBatch(result, setOf("busy"), emptyMap(), before, after)["busy"])
        val missing = TeamDirectoryRead.parse(JSONObject().put("shard", "1").put("lastReadSeq", 0).put("personalMissing", true).put("unreadCount", 0), before)
        assertEquals(newer, TeamDirectoryRead.applyBatch(result, setOf("busy"), mapOf("busy" to missing), before, after)["busy"])
        assertEquals(2, TeamDirectoryRead.applyBatch(result, setOf("busy"), mapOf("busy" to missing), before, before)["busy"]?.unreadCount)
        assertEquals(0, missing.badge().count)
    }

    @Test fun directoryNetworkFailuresRetryAndDeniedMembershipDoesNotRetry() {
        assertTrue(retryDirectoryReads(java.net.UnknownHostException()))
        assertTrue(retryDirectoryReads(java.net.SocketTimeoutException()))
        assertTrue(retryDirectoryReads(com.google.firebase.FirebaseNetworkException("offline")))
        assertTrue(retryDirectoryReads(TeamMessageFailure("SERVICE_UNAVAILABLE", 503)))
        assertFalse(retryDirectoryReads(TeamMessageFailure("PERMISSION_DENIED", 403)))
        assertFalse(retryDirectoryReads(TeamMessageFailure("STALE_MEMBERSHIP", 409)))
        assertFalse(retryDirectoryReads(kotlinx.coroutines.CancellationException()))
    }

    @Test fun compactDirectoryStateRequiresCurrentServerDirectoryAndAccountLease() {
        val signals = com.lingxi.code.inbox.InboxSignalRevisions(2, mapOf("1" to 4L))
        val read = TeamDirectoryRead.parse(JSONObject().put("shard", "1").put("lastReadSeq", 7).put("unreadCount", 0), signals.shards)
        val state = TeamMessagingState(directoryCached = false, directoryReadEpoch = signals.epoch, directoryReads = mapOf("chat" to read))
        assertEquals(read, state.authorizedDirectoryReads(signals)["chat"])
        assertTrue(state.copy(directoryCached = true).authorizedDirectoryReads(signals).isEmpty())
        assertTrue(state.authorizedDirectoryReads(null).isEmpty())
        assertTrue(state.authorizedDirectoryReads(signals.copy(epoch = 3)).isEmpty())
    }
}
