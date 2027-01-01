package com.lingxi.code.bots

import com.lingxi.code.project.*
import java.util.UUID
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BotAccessTest {
    @Test fun profileRoundTripKeepsIndependentCeilings() {
        val grants = BotAccess(domains = listOf("example.org", "*.docs.example.org"),
            localApps = listOf(BotAppGrant("notes:local.1", 7)),
            datasets = listOf(BotDatasetGrant("data", write = true, reportReview = true)), account = "alice")
        assertEquals(grants, BotAccess.decode(grants.json()))
        assertTrue(BotAccess().sandbox)
        assertNull(grants.dataset("bob", "data"))
        assertNull(grants.dataset(null, "data"))
        assertNull(BotAccess().dataset("alice", "data"))
        assertNotNull(grants.dataset("alice", "data"))
        assertFalse(grants.copy(localApps = grants.localApps + BotAppGrant("notes:local.1", 8)).valid())
        assertFalse(grants.copy(datasets = listOf(BotDatasetGrant("bad", reportReview = true))).valid())
        assertTrue(runCatching { BotAccess.decode(grants.json().put("sandbox", "false")) }.isFailure)
    }

    @Test fun rejectsMalformedDomainAndDuplicateGrants() {
        for (bad in listOf("*", ".site", "http://site", "site:443", "a.*.b", "../a", "*.bad..com", "-example", "a".repeat(64)))
            assertFalse(bad, BotAccess.validDomain(bad))
        assertFalse(BotAccess(domains = listOf("foo", "foo")).valid())
        assertFalse(BotAccess(domains = List(65) { "site$it.example" }).valid())
        assertFalse(BotAccess(localApps = listOf(BotAppGrant("x", 0))).valid())
    }

    @Test fun tableWriteAndReportRequireCurrentAccess() {
        val read = BotDatasetGrant("table")
        val edit = read.copy(write = true)
        val reports = edit.copy(reportReview = true)
        assertTrue(read.permits("query", "live", "live"))
        assertFalse(read.permits("patch", "edit", "stored"))
        assertTrue(edit.permits("put", "edit", "stored"))
        assertFalse(edit.permits("openReportReview", "edit", "stored"))
        assertTrue(reports.permits("openReportReview", "edit", "stored"))
        assertFalse(reports.permits("patch", "edit", "live"))
        assertFalse(reports.permits("patch", "live", "stored"))
        assertFalse(reports.permits("delete", "edit", "stored"))
    }

    @Test fun writesPinSchemaAndRecordAndRejectExtraFields() {
        val args = JSONObject("""{"record":"r1","partition":"main","expectedRevision":7,"changes":{"x":4}}""")
        val schema = JSONObject().put("schemaVersion", 12)
        val command = BotDatasets.command("patch", args, schema)
        assertEquals(12, command.getInt("schemaVersion"))
        assertEquals(7, command.getInt("expectedRevision"))
        assertTrue(runCatching { BotDatasets.command("patch", args.put("via", "grant"), schema) }.isFailure)
        args.remove("via")
        assertTrue(runCatching { BotDatasets.command("patch", args.put("expectedRevision", 1.5), schema) }.isFailure)
        assertEquals("queryLive", BotDatasets.command("query", JSONObject().put("query", JSONObject()),
            schema.put("mode", "live")).getString("action"))
    }

    @Test fun folderBindingsAreSessionAccountAndBotSpecific() {
        val session = UUID.randomUUID().toString()
        val owner = BotFolder.owner("alice", "bot", 10)
        val key = BotChatFolder.key(owner, session)
        assertNotNull(key)
        assertEquals(key, BotChatFolder.key(owner, session.uppercase()))
        assertNull(BotChatFolder.key(owner, "1-2-3-4-5"))
        assertNotEquals(key, BotChatFolder.key(owner, UUID.randomUUID().toString()))
        assertNotEquals(key, BotChatFolder.key(BotFolder.owner("bob", "bot", 10), session))
        assertNotEquals(key, BotChatFolder.key(BotFolder.owner("alice", "other", 10), session))
        assertNotEquals(key, BotChatFolder.key(BotFolder.owner("alice", "bot", 11), session))
    }

    @Test fun reviewCannotBeReplacedOrReused() = runBlocking {
        val prior = async { runCatching { BotResourceReview.confirm("first") } }
        yield()
        val pending = checkNotNull(BotResourceReview.pending.value)
        assertTrue(runCatching { BotResourceReview.confirm("other") }.isFailure)
        pending.answer.complete(false)
        assertTrue(prior.await().isFailure)
        assertNull(BotResourceReview.pending.value)
    }
}
