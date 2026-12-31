package com.lingxi.code.bots

import com.lingxi.code.project.PersonalBotProfile
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class BotProposalTest {
    private val valid = """{"schemaVersion":1,"name":" Writer ","description":" Editor ","persona":" Write.\n " }"""

    @Test fun onlyTextIsPrefilledAndNativeDefaultsRemainInCharge() {
        val draft = checkNotNull(parseBotProposal(valid))
        assertNull(draft.expected)
        assertEquals("Writer", draft.name)
        assertEquals(PersonalBotProfile(description = "Editor", persona = " Write.\n "), draft.profile)
        assertNotNull(parseBotProposal(JSONObject(valid).put("persona", "a".repeat(64 * 1024)).toString()))
    }

    @Test fun malformedOversizedAndAuthorityBearingPayloadsAreOrdinaryCode() {
        listOf("", "{}", "null", valid + valid, valid.dropLast(1), valid.replace("\"name\"", "name"),
            valid.replace("\"Writer\"", "'Writer'").replace("\"schemaVersion\"", "'schemaVersion'"),
            valid.replace(":1", ":1,"), valid + "x", valid + " ".repeat(100_001),
            "[".repeat(50_000) + "]".repeat(50_000)).forEach { assertNull(parseBotProposal(it)) }
        listOf(
            "schemaVersion" to 2, "schemaVersion" to "1", "schemaVersion" to true,
            "name" to "", "name" to "a".repeat(81), "name" to "A\nB", "name" to 1,
            "description" to "a".repeat(501), "description" to JSONObject.NULL,
            "persona" to " ", "persona" to "Bad\u0000text", "persona" to "中".repeat(64 * 1024 / 3 + 1),
            "permissionMode" to "acceptEdits", "model" to "route/model", "remote" to true, "memory" to "x",
            "workspaces" to "/home", "unexpected" to JSONObject(),
        ).forEach { (key, value) ->
            assertNull(key, parseBotProposal(JSONObject(valid).put(key, value).toString()))
        }
    }

    @Test fun reviewingDoesNotReplaceAnUnsavedFormOrSaveAnything() {
        val screen = PersonalBotsModel()
        val prior = PersonalBotDraft(expected = null, name = "Earlier")
        val proposal = checkNotNull(parseBotProposal(valid))
        screen.edit(prior)
        screen.review(proposal)
        assertEquals(prior, screen.draft)
        screen.discard()
        assertEquals(proposal, screen.draft)
        assertNull(screen.selectedId)
        screen.discard()
        assertNull(screen.draft)
    }
}
