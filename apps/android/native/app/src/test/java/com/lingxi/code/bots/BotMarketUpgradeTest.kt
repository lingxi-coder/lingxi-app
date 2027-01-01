package com.lingxi.code.bots

import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.BotMarketSkill
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProfile
import org.junit.Assert.*
import org.junit.Test

class BotMarketUpgradeTest {
    private fun skill(name: String, digit: String = "b") = BotMarketSkill(name, digit.repeat(64))
    private val old = PersonalBotMarketSource("writer", "v1", "1".repeat(64), "1.0.0", "MIT",
        listOf(skill("stay"), skill("revise"), skill("unused")),
        listOf(BotMarketResource("notes", false, "private"), BotMarketResource("drop", false, "old")), emptyList())
    private val next = old.copy(versionId = "v2", releaseDigest = "2".repeat(64), version = "2.0.0",
        skills = listOf(skill("stay"), skill("revise", "c"), skill("new")),
        resources = listOf(BotMarketResource("notes", true), BotMarketResource("another", false)),
        examples = listOf("Try me"))
    private val local = PersonalBotProfile("local summary", "my role", "private memory", "provider/model",
        "auto", 7, listOf("local", "market:stay", "market:revise", "market:unused"), old)
    private val release = PersonalBotProfile("new summary", "new role", skillNames = emptyList(), market = next)
    private fun plan(source: PersonalBotMarketSource = next) =
        BotMarketUpgrade(local, release.copy(market = source), listOf("chat.read_messages"))

    @Test fun explicitRoleAndAccessChoicesPreserveOnlyUnchangedGrants() {
        val update = plan()
        assertEquals(listOf("market:new"), update.added)
        assertEquals(listOf("market:revise"), update.changed)
        assertEquals(listOf("market:unused"), update.removed)
        assertEquals(listOf("notes"), update.required)
        assertEquals(listOf("notes"), update.retainedGrants)
        assertEquals(listOf("drop"), update.removedResources)
        assertEquals(listOf("another"), update.addedResources)
        assertThrows(IllegalArgumentException::class.java) { update.merge(null, true) }
        assertThrows(IllegalArgumentException::class.java) { update.merge(true, false) }
        val kept = update.merge(false, true)
        val market = next.copy(resources = listOf(BotMarketResource("notes", true, "private"), next.resources.last()))
        assertEquals(local.copy(market = market, skillNames = listOf("local", "market:stay")), kept)
        assertEquals(kept.copy(persona = "new role"), update.merge(true, true))
        assertEquals("private", old.resources.first().text)
    }

    @Test fun rejectWrongListingReplaysAndPreboundData() {
        for (bad in listOf(next.copy(listingId = "other"), next.copy(versionId = "v1"),
            next.copy(releaseDigest = old.releaseDigest), next.copy(resources = old.resources))) {
            assertThrows(IllegalArgumentException::class.java) { plan(bad) }
        }
    }

    @Test fun previouslyUnrestrictedBotCannotAutomaticallyRunNewMarketSkills() {
        val current = local.copy(persona = release.persona, skillNames = null,
            market = old.copy(skills = emptyList(), resources = emptyList()))
        val upgrade = BotMarketUpgrade(current, release.copy(market = next.copy(resources = emptyList())), emptyList())
        assertTrue(upgrade.ready(null, false))
        assertEquals(emptyList<String>(), upgrade.merge(null, false).skillNames)
    }
}
