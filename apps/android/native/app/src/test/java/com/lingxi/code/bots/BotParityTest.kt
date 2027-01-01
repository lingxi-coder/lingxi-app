package com.lingxi.code.bots

import com.lingxi.code.conversation.ConversationSlashCommand
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.*
import org.junit.Assert.*
import org.junit.Test

class BotParityTest {
    private val scope = BotAccess(domains = listOf("example.org"),
        localApps = listOf(BotAppGrant("ledger", 3)),
        datasets = listOf(BotDatasetGrant("sales", write = true, reportReview = true)), account = "alice")
    private val record = ProjectRecord("one", "Notes", ProjectStorageKind.Internal, 8, 10, visibleModes = setOf(SessionMode.Code),
        personalBot = PersonalBotProfile(memory = "private", revision = 4, botAccess = scope))

    @Test fun reverseLookupUsesTheInstalledVersionAccountAndBuildGates() {
        val records = listOf(record, record.copy(id = "other", storageKind = ProjectStorageKind.SafMirror),
            record.copy(id = "earlier", createdAtEpochMillis = 2), record.copy(id = "normal", personalBot = null))
        val app = BotReachTarget.App("ledger", 3)
        val dataset = BotReachTarget.Table("sales", "alice")
        assertEquals(listOf("earlier", "one"), botReach(records, "alice", app, true, true).map { it.botId })
        assertTrue(botReach(records, "alice", app.copy(revision = 4), true, true).isEmpty())
        assertTrue(botReach(records, "bob", dataset, true, true).isEmpty())
        assertTrue(botReach(records, null, dataset, true, true).isEmpty())
        assertTrue(botReach(records, "alice", null, false, false).isEmpty())
        assertEquals(2, botReach(records, "alice", null, false, true).size)
        assertTrue(botReach(records, "alice", null, true, true).none { it.toString().contains("private") })
    }

    @Test fun downgradingRemovesReportReviewAndRevokePreservesUnrelatedSettings() {
        val entries = botReach(listOf(record), "alice", null, true, true)
        val app = entries.first()
        val table = entries.last()
        val downgraded = table.reducing(record, "alice", true)
        assertEquals(scope.copy(datasets = listOf(BotDatasetGrant("sales"))), downgraded.botAccess)
        assertEquals(scope.copy(datasets = emptyList(), account = null), table.reducing(record, "alice", false).botAccess)
        assertEquals(record.personalBot!!.copy(botAccess = scope.copy(localApps = emptyList())), app.reducing(record, null, false))
        assertEquals(scope, record.personalBot!!.botAccess)
    }

    @Test fun staleConfirmationCannotModifyAReplacementOrAnotherAccount() {
        val grant = botReach(listOf(record), "alice", null, false, true).single()
        val bot = record.personalBot!!
        for (changed in listOf(record.copy(id = "wrong"), record.copy(createdAtEpochMillis = 10),
            record.copy(personalBot = bot.copy(revision = 5)),
            record.copy(personalBot = bot.copy(botAccess = scope.copy(datasets = listOf(BotDatasetGrant("sales"))))))) {
            assertTrue(runCatching { grant.reducing(changed, "alice", false) }.isFailure)
        }
        assertTrue(runCatching { grant.reducing(record, "bob", false) }.isFailure)
    }

    private fun chat(id: String) = ProjectSessionSummary(id, id, 1, "", 1, SessionMode.Code)

    @Test fun historyGroupsInFolderOrderWithoutCopyingPathsOrJoiningByLabel() {
        val a = BotHistoryFolder(BotChatFolder("owner", "a"), "Work", true)
        val b = BotHistoryFolder(BotChatFolder("owner", "b"), "Work", false)
        val groups = botChatGroups(listOf("recent", "revoked", "mine", "older").map(::chat), listOf(b, a)) {
            when (it) { "mine" -> null; "revoked" -> "gone"; else -> "a" }
        }
        assertEquals(listOf(null, b, a, null), groups.map { it.folder })
        assertEquals(listOf(listOf("mine"), emptyList(), listOf("recent", "older"), listOf("revoked")),
            groups.map { it.chats.map { it.sessionId } })
        assertTrue(groups.last().removed)
        assertFalse(groups.first().removed)
        assertEquals(1, botChatGroups(listOf(chat("mine")), emptyList()) { null }.size)
    }

    @Test fun newFolderAuthorizationDoesNotRestoreOldChats() {
        val next = BotHistoryFolder(BotChatFolder("owner", "new"), "Same", false)
        val groups = botChatGroups(listOf(chat("old")), listOf(next)) { "previous" }
        assertTrue(groups[1].chats.isEmpty())
        assertTrue(groups.last().removed)
    }

    @Test fun renamingPrivateSkillRejectsCollisionsAndKeepsTheOriginalBundle() {
        val old = BotPrivateSkill("report", "Review", "a".repeat(64))
        val existing = BotPrivateSkill("taken", "Read")
        val profile = PersonalBotProfile(privateSkills = listOf(old, existing), skillNames = listOf(old.command, "safe"))
        assertTrue(runCatching { profile.changePrivateSkill(old, old.copy(name = "TAKEN")) }.isFailure)
        val next = profile.changePrivateSkill(old, old.copy(name = "new"))
        assertEquals(listOf("safe"), next.skillNames)
        assertEquals(old.bundle, next.privateSkills.single { it.name == "new" }.bundle)
    }

    @Test fun skillSearchIndexesOnlySharedDescriptionsAndSources() {
        val item = ConversationSlashCommand("format", source = "user", description = "Format invoices")
        val details = personalBotSkillInfo(listOf(item, item.copy(description = "duplicate"),
            item.copy(name = "internal", source = "project"), item.copy(name = "hidden", hidden = true),
            item.copy(name = "market:foreign", source = "plugin"),
            item.copy(name = "lint", source = "plugin", menuDescription = "Check grammar")))
        val list = PersonalBotSkillChoices(details.keys.toList(), emptyList(), listOf("gone"), details)
        assertEquals(listOf("format"), list.matching("invoice"))
        assertEquals(listOf("lint"), list.matching("grammar"))
        assertEquals(listOf("lint"), list.matching("插件", labels = mapOf("plugin" to "插件")))
        assertEquals(listOf("gone"), list.matching("", "missing"))
        assertEquals(listOf("gone"), list.matching("", "selected"))
        assertTrue(list.matching("duplicate").isEmpty())
        assertEquals(2, list.matching("", "available").size)
    }

    @Test fun bulkSelectionNeverApprovesPrivateMarketOrUnavailableSkills() {
        val info = mapOf("a" to BotSkillInfo("bundled"), "b" to BotSkillInfo("managed"))
        val list = PersonalBotSkillChoices(listOf("a", "b", "private:local", "market:new"), listOf("old"), listOf("b"), info)
        assertEquals(listOf("a"), list.additions(list.matching("")))
        assertEquals(listOf("private:local"), list.matching("", "private"))
        assertTrue(list.additions(list.matching("", "market")).isEmpty())
    }
}
