package com.lingxi.code.teams

import com.google.firebase.FirebaseApp
import com.lingxi.code.inbox.ConversationUnread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * The Teams tab badge uses the message count across the account. A manual reminder by itself shows a dot.
 *
 * It is the account inbox projection. The shell reads it at composition,
 * so the badge counts before the Teams tab has ever been opened.
 */
internal object TeamsBadge {
    val unread: StateFlow<ConversationUnread>
        get() = runCatching { com.lingxi.code.inbox.InboxController.get(FirebaseApp.getInstance().applicationContext).teamBadge }.getOrElse { silent }

    /** Used when Firebase is not initialized (previews, tests that do not set it up). */
    private val silent: StateFlow<ConversationUnread> = MutableStateFlow(ConversationUnread(0))
}
