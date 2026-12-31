package com.lingxi.code.bots

import com.lingxi.code.conversation.ConversationSlashCommand
import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.SessionMode
import com.lingxi.code.project.ComposerDraft
import com.lingxi.code.project.ComposerDraftCatalog
import com.lingxi.code.project.ComposerKey
import com.lingxi.code.project.BotMarketResource
import com.lingxi.code.project.PersonalBotMarketSource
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
        assertTrue(bot.matches("early"))
        assertTrue(bot.matches("SEARCH"))
        assertTrue(bot.matches("budget"))
        assertFalse(bot.matches("hidden"))
        assertFalse(bot.matches("private"))
        assertFalse(bot.matches("sensitive"))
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
