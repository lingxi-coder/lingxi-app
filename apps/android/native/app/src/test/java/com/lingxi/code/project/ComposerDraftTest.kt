package com.lingxi.code.project

import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.EngineSessionState
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.SessionRow
import com.lingxi.code.model.withCachedRows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ComposerDraftTest {
    private val global = ConversationScope.Global
    private val project = ConversationScope.Project("work")
    private val chat = SessionMode.Chat
    private val code = SessionMode.Code
    private val anchor = ProjectSessionSummary("s", "新对话", 0, "", 100L, chat, transcriptPath = "/s.jsonl")

    private fun catalog(draft: ComposerDraft = ComposerDraft(), pinned: Boolean = false) =
        ComposerDraftCatalog(mapOf(ComposerKey(global, chat, "s") to draft),
            if (pinned) setOf("s") else emptySet(), "Attachment", "Handoff", "Draft")

    @Test fun legacyEmptyRowsStayOutOfTheListAcrossLocaleChanges() {
        val catalog = catalog()
        for (label in listOf("新对话", "新對話", "New Conversation", "新しい会話", "새 대화")) {
            assertNull(catalog.title(global, chat, "s", label, 0, false))
            assertEquals(label, catalog.title(global, chat, "s", label, 1, false))
            assertEquals(label, catalog.title(global, chat, "s", label, 0, true))
        }
        assertEquals("Named", catalog.title(project, code, "s", "Named", 0, false))
        assertEquals("新对话", catalog(pinned = true).title(global, chat, "s", "新对话", 0, false))
    }

    @Test fun liveAndSavedComposerContentRemainsReachableOnlyInItsOwnSpace() {
        val text = catalog(ComposerDraft(hasText = true))
        assertEquals("Draft", text.title(global, chat, "s", "新对话", 0, false))
        assertNull(text.title(global, code, "s", "新对话", 0, false))
        assertNull(text.title(project, chat, "s", "新对话", 0, false))
        assertEquals("Attachment", catalog(ComposerDraft(attachment = true)).title(global, chat, "s", "新对话", 0, false))
        assertEquals("Handoff", catalog(ComposerDraft(handoff = true)).title(global, chat, "s", "新对话", 0, false))
        assertEquals("新对话", catalog(ComposerDraft(active = true)).title(global, chat, "s", "新对话", 0, false))
        assertEquals("sent", catalog(ComposerDraft(submitted = "sent")).title(global, chat, "s", "新对话", 0, false))
    }

    @Test fun newChatReusesOnlyAnOrdinaryUnsentOwnerWithAnExactPath() {
        val live = catalog(ComposerDraft(ordinary = true))
        assertEquals(anchor, live.reusable(global, chat, listOf(anchor)))
        assertEquals(anchor, catalog(ComposerDraft(hasText = true, ordinary = true)).reusable(global, chat, listOf(anchor)))
        assertNull(live.reusable(project, chat, listOf(anchor)))
        assertNull(live.reusable(global, code, listOf(anchor)))
        for (row in listOf(anchor.copy(messageCount = 1), anchor.copy(title = "named"),
            anchor.copy(hasUserTitle = true), anchor.copy(isArchived = true), anchor.copy(transcriptPath = null))) {
            assertNull(live.reusable(global, chat, listOf(row)))
        }
        for (draft in listOf(ComposerDraft(), ComposerDraft(hasText = true), ComposerDraft(active = true, ordinary = true),
            ComposerDraft(hasText = true, handoff = true, ordinary = true), ComposerDraft(submitted = "sent", ordinary = true))) {
            assertNull(catalog(draft).reusable(global, chat, listOf(anchor)))
        }
        assertNull(catalog(ComposerDraft(ordinary = true), true).reusable(global, chat, listOf(anchor)))
    }

    @Test fun positiveEngineCountCannotOverruleTheFirstPromptWithAnAnchorTitle() {
        val cached = SessionRow("s", "first prompt", 1, "now", chat)
        val row = cached.copy(title = "新对话", messageCount = 4)
        fun merge(live: SessionRow) = EngineSessionState.ready(listOf(live)).withCachedRows(listOf(cached)).rows.single()
        assertEquals(row.copy(title = "first prompt"), merge(row))
        assertEquals("新对话", merge(row.copy(hasUserTitle = true)).title)
        assertEquals("AI title", merge(row.copy(title = "AI title")).title)
    }
}
