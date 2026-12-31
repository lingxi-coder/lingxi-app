package com.lingxi.code.bots

import com.lingxi.code.conversation.ConversationSlashCommand
import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.BotMarketGrantDraft
import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.ComposerDraft
import com.lingxi.code.project.ComposerDraftCatalog
import com.lingxi.code.project.ComposerKey
import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProblem
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.project.ReviewedBotFiles
import com.lingxi.code.project.ProjectRecord
import com.lingxi.code.project.ProjectSessionSummary
import com.lingxi.code.project.ProjectSnapshot
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.project.ProjectWorkspace
import com.lingxi.code.settings.ProviderAccountModelAvailability
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PersonalBotsModelTest {
    private class Account {
        var authorized = true
        var changed: (() -> Unit)? = null
        val model = PersonalBotsModel { callback ->
            check(changed == null)
            changed = callback
            AutoCloseable { changed = null }
        }

        fun marketForm(): PersonalBotDraft {
            val source = PersonalBotMarketSource("listing", "release", "a".repeat(64), "1.0.0", "Custom",
                emptyList(), listOf(BotMarketResource("reference", false)), emptyList())
            val bound = source.copy(resources = listOf(source.resources.single().copy(text = "Unsaved private text")))
            return PersonalBotDraft(null, "Restricted", PersonalBotProfile(persona = "Restricted persona",
                skillNames = emptyList(), market = bound), ReviewedBotFiles(source, "License", { error("Unexpected read") }) { authorized })
        }
    }

    @Test fun revokedMarketDraftIsHiddenBeforeNotificationAndCannotReturnAfterAccountRestoration() {
        val account = Account()
        val original = account.marketForm()
        val model = account.model
        model.review(original)
        assertEquals(original, model.draft)
        model.cancelEdit()
        assertTrue(model.discarding)
        account.authorized = false
        assertNull(model.draft)
        checkNotNull(account.changed).invoke()
        assertFalse(model.discarding)
        assertNull(account.changed)
        model.edit(original.copy(name = "Late edit"))
        model.review(original)
        account.authorized = true
        assertNull(model.draft)
    }

    @Test fun revocationDropsQueuedMarketReviewAndKeepsLocalEditsEvenOffScreen() {
        val account = Account()
        val local = PersonalBotDraft(null, "Unfinished", PersonalBotProfile(memory = "Local notes"))
        val model = account.model
        model.edit(local)
        model.review(account.marketForm())
        account.authorized = false
        checkNotNull(account.changed).invoke()
        assertEquals(local, model.draft)
        assertNull(account.changed)
        account.authorized = true
        model.discard()
        assertNull(model.draft)
    }

    @Test fun queuedPackageIsCheckedAgainWhenAdvancingEvenBeforeTheListenerRuns() {
        val account = Account()
        val model = account.model
        model.edit(PersonalBotDraft(null, "Local"))
        model.review(account.marketForm())
        account.authorized = false
        model.discard()
        assertNull(model.draft)
        assertNull(account.changed)
    }

    @Test fun localProposalSurvivesAnExpiredInstallAndAnUnauthorizedReplacement() {
        val account = Account()
        val model = account.model
        val local = PersonalBotDraft(null, "Local proposal")
        model.review(account.marketForm())
        model.review(local)
        account.authorized = false
        checkNotNull(account.changed).invoke()
        assertEquals(local, model.draft)
        val next = PersonalBotDraft(null, "Second proposal")
        model.review(next)
        model.review(account.marketForm())
        model.discard()
        assertEquals(next, model.draft)
        assertNull(account.changed)
    }

    private fun bot(id: String, created: Long, vararg sessions: ProjectSessionSummary) = ProjectSnapshot(
        ProjectRecord(id, id, ProjectStorageKind.Internal, created, created, visibleModes = setOf(SessionMode.Code),
            personalBot = PersonalBotProfile(description = "Research", persona = "Private notes", memory = "Sensitive")),
        ProjectWorkspace(id, "/projects/$id/workspace"), sessions.toList(),
    )

    private fun chat(id: String, updated: Long) = ProjectSessionSummary(
        id, "Topic $id", 2, "", updated, SessionMode.Code, transcriptPath = "/transcripts/$id",
    )

    @Test fun directoryUsesOnlyPersonalProjectsAndVisibleHistoryForOrderingAndSearch() {
        val first = bot("Early", 10, chat("budget", 20), chat("flights", 25),
            chat("hidden", 99).copy(isArchived = true), chat("unreadable", 88).copy(transcriptPath = null),
            chat("anchor", 77).copy(messageCount = 0, title = "New Conversation"))
        val other = bot("Other", 50)
        val ordinary = other.copy(record = other.record.copy(personalBot = null))
        val rows = personalBotRows(listOf(first, ordinary, bot("New", 30)), running = "flights", awaiting = "hidden")
        assertEquals(listOf("New", "Early"), rows.map { it.record.name })
        val bot = rows.last()
        assertEquals(listOf("flights", "budget"), bot.chats.map { it.sessionId })
        assertEquals("flights", bot.running)
        assertNull(bot.awaiting)
        fun matches(query: String) = searchPersonalBots(listOf(bot), query).isNotEmpty()
        assertTrue(matches("early"))
        assertTrue(matches("SEARCH"))
        assertTrue(matches("budget"))
        assertFalse(matches("hidden"))
        assertFalse(matches("private"))
        assertFalse(matches("sensitive"))
    }

    @Test fun searchReusesTheFirstTitleHitAndDefersHistoryForNameAndDescriptionHits() {
        var reads = 0
        val history = object : AbstractList<ProjectSessionSummary>() {
            override val size = 1_000
            override fun get(index: Int): ProjectSessionSummary {
                reads++
                return chat(if (index < 998) "other" else "research-budget-$index", index.toLong())
            }
        }
        val rows = listOf(personalBotRows(listOf(bot("Budget", 1))).single().copy(chats = history))
        assertNull(searchPersonalBots(rows, " \n ").single().title)
        val byName = searchPersonalBots(rows, "  BuDGet  ").single()
        val byDescription = searchPersonalBots(rows, " RESEARCH ").single()
        assertEquals(0, reads)
        assertEquals("Topic research-budget-998", byName.title)
        assertEquals("Topic research-budget-998", byDescription.title)
        assertEquals(2 * 999, reads)
        reads = 0
        val byHistory = searchPersonalBots(rows, "  research-BUDGET  ").single()
        assertEquals(999, reads)
        repeat(3) { assertEquals("Topic research-budget-998", byHistory.title) }
        assertEquals(999, reads)
    }

    @Test fun localHistoryUsesTheSharedDraftProjectionWithoutDisclosingOtherProjectsDrafts() {
        val draft = chat("draft", 15).copy(title = "New Conversation", messageCount = 0)
        val catalog = ComposerDraftCatalog(
            mapOf(ComposerKey(ConversationScope.Project("one"), SessionMode.Code, "draft") to ComposerDraft(hasText = true)),
            emptySet(), "Attachment", "Handoff", "Draft",
        )
        val active = personalBotRows(listOf(bot("one", 9, draft)), catalog, awaiting = "draft").single()
        assertEquals("Draft", active.chats.single().title)
        assertEquals("draft", active.awaiting)
        assertTrue(personalBotRows(listOf(bot("two", 10, draft)), catalog).single().chats.isEmpty())
    }

    @Test fun modelChoicesPreserveQualifiedCustomModelsOnlyWhenAnAccountIsEligible() {
        val entry = ProviderAccountModelAvailability("provider", "route", "org/model",
            listOf("account"), emptyList(), emptyList(), emptyList())
        val choices = personalBotModels(listOf(entry, entry, entry.copy(executionBindingId = ""),
            entry.copy(modelId = "forbidden", eligibleAccountIds = emptyList())))
        assertEquals(listOf("route/org/model"), choices)
    }

    @Test fun onlyVisibleSharedSkillsAreOfferedToOtherBots() {
        val user = ConversationSlashCommand("inspect", source = "user", aliases = listOf("private-alias"))
        val options = personalBotSkills(listOf(user, user, user.copy(name = "hidden", hidden = true),
            user.copy(name = "external", source = "project"), user.copy(name = "terminal", source = "builtin"),
            user.copy(name = "a\ufffdb"), user.copy(name = "invalid name"),
            user.copy(name = "format", source = "managed"), user.copy(name = "create-bot", source = "bundled"),
            user.copy(name = "plugin:edit", source = "plugin")))
        assertEquals(listOf("create-bot", "format", "inspect", "plugin:edit"), options)
    }

    @Test fun skillSearchReusesSortedOptionsAndPreservesUnavailableSelections() {
        val options = PersonalBotSkillChoices(listOf("market:inspect", "inspect", "inspect", "build"),
            previous = listOf("old", "inspect"), selected = listOf("missing", "market:inspect"))
        val all = options.matching("")
        assertEquals(listOf("build", "inspect", "market:inspect", "missing", "old"), all)
        assertSame(all, options.matching(" \t"))
        assertEquals(listOf("inspect", "market:inspect"), options.matching("  INSpecT "))
        assertEquals(setOf("market:inspect", "inspect", "build"), options.availableNames)
        assertEquals(setOf("missing", "market:inspect"), options.selectedNames)
        val changed = PersonalBotSkillChoices(listOf("build"), options.selectedNames.toList(), selected = null)
        assertTrue(changed.selectedNames.isEmpty())
        assertEquals(listOf("market:inspect"), changed.matching("inspect"))
        assertFalse("market:inspect" in changed.availableNames)
    }

    @Test fun grantEditsLeaveTheManifestUntouchedUntilSaveAndRestoreTheOriginalDraftOnRevoke() {
        var exampleReads = 0
        val examples = object : AbstractList<String>() {
            override val size = 1
            override fun get(index: Int): String {
                exampleReads++
                return "Example"
            }
        }
        val source = PersonalBotMarketSource("listing", "release", "a".repeat(64), "1.0.0", "MIT", emptyList(),
            List(100) { BotMarketResource("doc_$it", it == 99) }, examples)
        val row = bot("Bot", 1).record
        val original = PersonalBotDraft(row.copy(personalBot = row.personalBot!!.copy(market = source)))
        var grants = BotMarketGrantDraft(source)
        var form = original
        exampleReads = 0
        repeat(30) {
            grants = grants.edit(99, "Private $it")
            form = form.withGrants(grants)
            assertTrue(form.dirty)
            assertSame(source, form.profile.market)
            assertSame(source.resources.first(), grants.resources.first())
        }
        assertEquals(0, exampleReads)
        val saved = form.copy(name = "Edited").profileForSave()
        assertEquals(1, exampleReads)
        assertEquals(BotMarketResource("doc_99", true, "Private 29"), saved.market!!.resources.last())
        assertNull(source.resources.last().text)
        assertNull(saved.validationError("Edited"))
        assertEquals(original, form.withGrants(grants.edit(99, " \n ")))
        assertThrows(IllegalArgumentException::class.java) {
            form.withGrants(BotMarketGrantDraft(source.copy(versionId = "other")).edit(99, "Wrong source"))
        }
    }

    @Test fun grantBudgetTracksUtf8LimitsMalformedRowsAndCorrectionsLikeFinalValidation() {
        val source = PersonalBotMarketSource("listing", "release", "a".repeat(64), "1.0.0", "MIT", emptyList(),
            List(100) { BotMarketResource("item_$it", false) }, emptyList())
        val form = PersonalBotDraft(null, "Bot", PersonalBotProfile(market = source))
        var grants = BotMarketGrantDraft(source)
        fun edit(index: Int, value: String, valid: Boolean) {
            grants = grants.edit(index, value)
            assertEquals(valid, grants.valid)
            val profile = form.withGrants(grants).profileForSave()
            assertEquals(if (valid) null else PersonalBotProblem.InvalidResources, profile.validationError(form.name))
        }
        val full = "😀".repeat(4_096)
        repeat(4) { edit(it, full, true) }
        edit(99, "a", false)
        edit(1, full.dropLast(2), true)
        edit(99, "数据", false)
        edit(99, "", true)
        edit(1, full + "a", false)
        edit(1, "a\u0000b", false)
        edit(2, "\uD800", false)
        edit(1, "", false)
        edit(2, "fixed", true)
    }

    @Test fun editingRetainsTheOriginalRevisionAndProtectsUncommittedChanges() {
        val model = PersonalBotsModel()
        val original = bot("Bot", 1).record
        val form = PersonalBotDraft(original)
        model.edit(form)
        model.cancelEdit()
        assertNull(model.draft)
        model.edit(form.copy(profile = form.profile.copy(memory = "changed")))
        model.cancelEdit()
        assertTrue(model.discarding)
        assertEquals(original, model.draft?.expected)
        model.discard()
        assertNull(model.draft)
        assertFalse(model.discarding)
    }
}
