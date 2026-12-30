package com.lingxi.code.project

import com.lingxi.code.model.ConversationScope
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.model.isNewConversationTitle

internal data class ComposerKey(val scope: ConversationScope, val mode: SessionMode, val sessionId: String)

internal data class ComposerDraft(
    val hasText: Boolean = false,
    val handoff: Boolean = false,
    val attachment: Boolean = false,
    val active: Boolean = false,
    val submitted: String? = null,
    val ordinary: Boolean = false,
)

/** Only the list is projected. The exact transcript and its owner remain in the durable index. */
internal data class ComposerDraftCatalog(
    private val drafts: Map<ComposerKey, ComposerDraft>,
    private val pinned: Set<String>,
    private val attachmentLabel: String,
    private val handoffLabel: String,
    private val draftLabel: String,
) {
    fun project(snapshot: ProjectSnapshot): ProjectSnapshot {
        val scope = ConversationScope.Project(snapshot.record.id)
        if (snapshot.record.authoringIntentId != null) return snapshot
        return snapshot.copy(sessions = snapshot.sessions.mapNotNull { row ->
            val label = title(scope, row.mode, row.sessionId, row.title, row.messageCount, row.hasUserTitle)
            when (label) {
                null -> null
                row.title -> row
                else -> row.copy(title = label)
            }
        })
    }

    fun title(scope: ConversationScope, mode: SessionMode, sessionId: String, title: String,
              count: Int, hasUserTitle: Boolean): String? {
        if (hasUserTitle || !isNewConversationTitle(title)) return title
        val id = canonicalSessionId(sessionId)
        val draft = drafts[ComposerKey(scope, mode, id)]
        if (draft?.submitted != null) return draft.submitted.ifBlank { title }
        if (count != 0) return title
        return when {
            draft?.handoff == true -> handoffLabel
            draft?.attachment == true -> attachmentLabel
            // The Android local composer store is device-scoped. Keep unsent text out of the list and search.
            draft?.hasText == true -> draftLabel
            draft?.active == true || id in pinned -> title
            else -> null
        }
    }

    /** Only the owner of the ordinary new-chat slot is reusable. Other drafts stay individually reachable. */
    fun reusable(scope: ConversationScope, mode: SessionMode, sessions: List<ProjectSessionSummary>): ProjectSessionSummary? {
        if (scope == ConversationScope.Scheduled) return null
        return sessions.firstOrNull { row ->
            val id = canonicalSessionId(row.sessionId)
            val draft = drafts[ComposerKey(scope, mode, id)] ?: return@firstOrNull false
            row.mode == mode && !row.isArchived && !row.hasUserTitle && row.messageCount == 0 &&
                isNewConversationTitle(row.title) && row.transcriptPath?.startsWith('/') == true &&
                id !in pinned && draft.ordinary && !draft.handoff && !draft.active && draft.submitted == null
        }
    }
}
