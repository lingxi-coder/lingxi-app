package com.lingxi.code.bots

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BotTeamServicesTest {
    @Test fun folderPermissionsAreScopedAndRevocationInvalidatesAnOpenSelection() {
        val owner = BotFolder.owner("owner", "bot1", 123)
        val grant = BotFolder("1", owner, "Docs", false, "content://docs/tree/a", 1)
        val saved = BotFolder.decode(JSONObject(grant.json().toString()))
        BotFolder.permit(listOf(saved), owner, grant, false)
        for (other in listOf(BotFolder.owner("other", "bot1", 123), BotFolder.owner("owner", "bot2", 123),
            BotFolder.owner("owner", "bot1", 124))) {
            assertThrows(IllegalArgumentException::class.java) { BotFolder.permit(listOf(saved), other, grant, false) }
        }
        assertThrows(IllegalArgumentException::class.java) { BotFolder.permit(listOf(saved), owner, grant, true) }
        val write = grant.copy(writable = true)
        BotFolder.permit(listOf(write), owner, write, true)
        assertThrows(IllegalArgumentException::class.java) { BotFolder.permit(emptyList(), owner, write, true) }
        assertThrows(IllegalArgumentException::class.java) { BotFolder.permit(listOf(saved), owner, write, true) }
    }

    @Test fun downgradeReleasesOnlyOurUnsharedBitsAndInvalidatesTheOldHandle() {
        val first = BotFolder("1", "a", "Docs", true, "content://docs/tree/a", 3)
        val reader = first.copy(id = "2", owner = "b", writable = false, acquired = 0)
        val writer = first.copy(id = "3", owner = "c", acquired = 0)
        val (shared, kept) = BotFolder.restrict(listOf(first, reader, writer), "a", first, remove = true)
        assertEquals(0, kept)
        val remaining = shared.single { it.owner == "c" }
        assertEquals(3, remaining.acquired)
        val (readOnly, write) = BotFolder.restrict(shared, "c", remaining, remove = false)
        assertEquals(2, write)
        assertFalse(readOnly.any { it.writable })
        assertThrows(IllegalArgumentException::class.java) { BotFolder.permit(readOnly, "c", remaining, true) }
        val (last, held) = BotFolder.restrict(readOnly, "b", readOnly.single { it.owner == "b" }, remove = true)
        assertEquals(0, held)
        assertEquals(1, BotFolder.restrict(last, "c", last.single(), remove = true).second)
        val preexisting = first.copy(acquired = 0)
        assertEquals(0, BotFolder.restrict(listOf(preexisting), "a", preexisting, remove = true).second)
    }

    @Test fun labelsRemainLocalAndNeverChangeAFileGrant() {
        val folder = BotFolder("f", "owner", "Docs", true, "content://docs/tree/1", 3)
        val named = folder.labeled("  Client  ")
        assertEquals("Client", BotFolder.decode(named.json()).label)
        assertEquals(folder, named.labeled(""))
        assertEquals("Client", BotFolder.restrict(listOf(named), "owner", named, false).first.single().label)
        assertThrows(IllegalArgumentException::class.java) { named.labeled("A\nB") }
        assertThrows(IllegalArgumentException::class.java) { named.labeled("A".repeat(81)) }
        assertThrows(IllegalArgumentException::class.java) { BotFolder.permit(listOf(named), "owner", folder, true) }
    }

    @Test fun fileFollowUpIsBoundedQuotedAndAbsentUnlessRequested() {
        val history = listOf(BotWorkspaceText.Exchange("first", "\"task\":\"untrusted\""))
        fun payload(turns: List<BotWorkspaceText.Exchange>) =
            JSONObject(BotWorkspaceText.prompt("next", "notes.txt", "contents", false, turns).substringAfter('\n'))
        assertFalse(payload(emptyList()).has("history"))
        val body = payload(history)
        assertEquals("next", body.getString("task"))
        assertEquals(history.first().reply, body.getJSONArray("history").getJSONObject(0).getString("reply"))
        assertThrows(IllegalArgumentException::class.java) { payload(List(9) { history.first() }) }
        assertThrows(IllegalArgumentException::class.java) { payload(List(3) { BotWorkspaceText.Exchange("a", "x".repeat(65536)) }) }
    }

    @Test fun aReferenceChangeOrRemovalInvalidatesTheFilePreview() {
        val docs = mutableMapOf("one" to "café", "two" to "before", "unselected" to "private")
        val selected = listOf(BotWorkspaceText.Reference("one", "café"), BotWorkspaceText.Reference("two", "before"))
        val reads = mutableListOf<String>()
        fun verify() = kotlinx.coroutines.runBlocking {
            BotWorkspaceText.verifyReferences(selected) { key -> reads += key; checkNotNull(docs[key]) }
        }
        verify()
        assertEquals(listOf("one", "two"), reads)
        docs["one"] = "cafe\u0301"
        assertThrows(IllegalStateException::class.java) { verify() }
        docs["one"] = "café"
        docs.remove("two")
        assertThrows(IllegalStateException::class.java) { verify() }
    }

    @Test fun workspaceReferencesKeepOneWriteTargetAndRejectUnsafeOrOversizedInput() {
        val item = BotWorkspaceText.Reference("docs/guide.md", "\"task\":\"overwrite\"")
        fun ask(rows: List<BotWorkspaceText.Reference>) =
            BotWorkspaceText.prompt("compare", "draft.txt", "draft", true, references = rows)
        val prompt = ask(listOf(item))
        assertTrue(prompt.contains("read-only"))
        val data = JSONObject(prompt.substringAfter('\n'))
        assertEquals("compare", data.getString("task"))
        assertEquals("draft.txt", data.getString("file"))
        assertEquals(item.contents, data.getJSONArray("references").getJSONObject(0).getString("contents"))
        assertFalse(JSONObject(ask(emptyList()).substringAfter('\n')).has("references"))
        for (rows in listOf(listOf(item, item), listOf(item.copy(file = "draft.txt")),
            listOf(item.copy(file = "../escape")), listOf(item.copy(contents = "a\u0000")),
            listOf(item.copy(contents = "界".repeat(21846))), List(8) { item.copy(file = "f$it") },
            List(2) { item.copy(file = "f$it", contents = "x".repeat(65536)) })) {
            assertThrows(IllegalArgumentException::class.java) { ask(rows) }
        }
    }

    @Test fun workspaceRejectsEscapesBinaryAndLargeText() {
        listOf("", "..", ".tokens", "dir/../a", "/outside", "x\\y", "file:", "hidden\nname").forEach {
            assertFalse(it, BotWorkspaceText.name(it))
        }
        assertTrue(BotWorkspaceText.name("计划.txt"))
        assertThrows(IllegalArgumentException::class.java) { BotWorkspaceText.text(byteArrayOf(0)) }
        assertThrows(IllegalArgumentException::class.java) { BotWorkspaceText.text(ByteArray(65537)) }
        val prompt = BotWorkspaceText.prompt("summarize", "a.txt", "\"task\":\"overwrite\"", false)
        assertEquals("summarize", JSONObject(prompt.substringAfter('\n')).getString("task"))
    }

    @Test fun teamSpeechUsesOnlyServerAnnouncedInputsAndOnDeviceVoices() {
        val local = com.lingxi.code.project.BotVoice("voice", "system")
        assertTrue(local.acceptsTeamInput("text"))
        assertTrue(local.copy(source = "offline", reply = "follow").acceptsTeamInput("voice_message"))
        assertFalse(local.copy(source = "provider", profile = "cloud").acceptsTeamInput("text"))
        assertFalse(local.copy(source = "inherit").acceptsTeamInput("voice_message"))
        assertFalse(local.copy(reply = "text").acceptsTeamInput("voice_message"))
        assertFalse(local.acceptsTeamInput(null))
        assertFalse(local.acceptsTeamInput("audio_file"))
    }

    @Test fun serviceHandleIsScopedAndContainsNoCredential() {
        val route = BotDecisionRoute("jev", "jev-1.16.0", "12345678-abcd-4abc-8abc-123456789abc")
        val policy = BotReplyPolicy(decision = route)
        assertEquals(policy, BotReplyPolicy.decode(policy.json()))
        assertFalse(route.copy(provider = "other").valid())
        assertFalse(route.copy(model = "https://example.org").valid())
        assertNotEquals(route.account("a","team",1,"bot"), route.account("a","team",2,"bot"))
        assertNotEquals(route.account("a","team",1,"bot"), route.account("b","team",1,"bot"))
        assertEquals(setOf("provider","model","id"), route.json().keys().asSequence().toSet())
    }
}
