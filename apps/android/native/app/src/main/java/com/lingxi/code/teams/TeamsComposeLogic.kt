package com.lingxi.code.teams

import org.json.JSONArray
import org.json.JSONObject

/** The workspace key scopes both drafts to one account, team membership and conversation. */
internal data class ComposerDraft(
    val text: String = "", val replyToId: String? = null, val editingId: String? = null,
    val targets: Set<String> = emptySet(), val mentionEntities: List<TeamMentionEntity> = emptyList(),
    val formats: List<TeamMessageFormat> = emptyList(), val answer: TeamAnswerIntent? = null,
) {
    fun replyingTo(message: TeamMessage, conversation: TeamMessageConversation, uid: String, answerable: Boolean): ComposerDraft {
        if (answer != null) return this
        if (!message.isRestrictedQuestion && !answerable) return copy(replyToId = message.id)
        if (!message.isBotQuestion) return this
        val admission = if (conversation.kind == "channel") conversation.channelGeneration("user:$uid") else null
        val intent = TeamAnswerIntent(message.id, message.taskId.orEmpty(), message.sharedBotId.orEmpty(), requireNotNull(message.waitId), admission, this)
        return ComposerDraft(replyToId = message.id, answer = intent)
    }

    fun cancelReply(): ComposerDraft = answer?.original ?: copy(replyToId = null)

    fun json(): JSONObject = JSONObject().put("kind", if (answer == null) "message" else "answer")
        .put("text", text).put("replyTo", replyToId).put("editingId", editingId).put("targets", JSONArray(targets.toList()))
        .put("mentionEntities", JSONArray(mentionEntities.map { it.json() })).put("formats", JSONArray(formats.map { it.json() }))
        .put("answer", answer?.let {
            JSONObject().put("questionId", it.questionId).put("taskId", it.taskId).put("botId", it.botId).put("waitId", it.waitId)
                .put("channelGeneration", it.channelGeneration).put("original", it.original.json())
        })

    companion object {
        fun parse(row: JSONObject): ComposerDraft {
            val answer = when (row.getString("kind")) {
                "message" -> { require(!row.has("answer")); null }
                "answer" -> {
                    val intent = row.getJSONObject("answer")
                    val original = intent.getJSONObject("original")
                    require(original.getString("kind") == "message")
                    require(intent.getString("questionId") == row.getString("replyTo"))
                    TeamAnswerIntent(intent.getString("questionId"), intent.getString("taskId"), intent.getString("botId"), intent.getString("waitId"),
                        if (intent.has("channelGeneration")) requireNotNull(TeamsPointerParser.safeInteger(intent.get("channelGeneration"))) else null,
                        parse(original))
                }
                else -> throw TeamMessageFailure("INVALID_INPUT")
            }
            val text = row.getString("text")
            return ComposerDraft(text, row.stringOrNull("replyTo"), row.stringOrNull("editingId"), row.getJSONArray("targets").strings().toSet(),
                TeamMentionEntity.parse(row.getJSONArray("mentionEntities"), text), TeamMessageFormat.parse(row.getJSONArray("formats"), text), answer)
        }
    }
}

internal val TeamMessage.isBotQuestion get() = authorKind == "shared_bot" && waitId != null && approval == null
internal val TeamMessage.isRestrictedQuestion get() = authorKind == "shared_bot" && waitId != null && artifactId != null

internal data class TeamAnswerIntent(
    val questionId: String, val taskId: String, val botId: String, val waitId: String, val channelGeneration: Long?, val original: ComposerDraft,
) {
    fun verified(question: TeamMessage?, conversation: TeamMessageConversation, tasks: Map<String, TeamTask>,
                 viewer: TeamMemberRef, pending: Set<String>, now: Long): Boolean {
        if (question == null || !question.isBotQuestion || question.recalled || question.id != questionId ||
            question.taskId != taskId || question.sharedBotId != botId || question.waitId != waitId) return false
        return matches(conversation, tasks[taskId], viewer, pending, now)
    }

    fun matches(conversation: TeamMessageConversation, task: TeamTask?, viewer: TeamMemberRef, pending: Set<String>, now: Long): Boolean {
        if (conversation.kind == "channel") {
            if (channelGeneration == null || channelGeneration <= 0 || conversation.channelGeneration("user:${viewer.uid}") != channelGeneration) return false
        } else if (channelGeneration != null) return false
        if (task == null || task.taskId != taskId || task.sharedBotId != botId) return false
        val wait = task.wait ?: return false
        return task.conversationId == conversation.id && wait.messageId == questionId && wait.expiresAt > now &&
            TeamTaskActions.answerableWait(task, viewer, pending) == waitId
    }
}

/** Why the composer cannot be used (SPEC-mobile-team-bot-ui section 8.3; mirrors `Composer.tsx`). */
internal enum class ComposerLock { None, OwnerReading, BotHandedOver, BotUnverified, BotChecking, BotUnavailable }

/** The `@query` being typed right before the caret; [start] is the UTF-16 index of the `@`. */
internal data class MentionAt(val start: Int, val query: String)

/** Mirrors `packages/teams/compose.ts`. Indices are UTF-16 code-unit offsets (Kotlin string indices), `snippet` counts code points. */
internal object TeamsComposeLogic {
    const val MESSAGE_BYTES = 8192
    const val MAX_TARGETS = 8

    // JavaScript's \s: ASCII whitespace plus the Unicode space separators, BOM and line/paragraph separators.
    const val SPACE = "\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff"
    private val mention = Regex("(^|[$SPACE(（])@([^$SPACE@]{0,40})\\z")
    private val spaces = Regex("[$SPACE]+")

    fun byteLength(text: String): Int = text.toByteArray(Charsets.UTF_8).size

    /** Non-blank and within the server's limit; the untrimmed text is measured. */
    fun canSendText(text: String): Boolean = text.isNotBlank() && byteLength(text) <= MESSAGE_BYTES

    fun mentionAt(text: String, caret: Int): MentionAt? {
        val before = text.substring(0, caret.coerceIn(0, text.length))
        val match = mention.find(before) ?: return null
        val query = match.groupValues[2]
        return MentionAt(before.length - query.length - 1, query)
    }

    /** The text without the `@query` that ran from [start] to [caret], and without the double space it leaves. */
    fun withoutMention(text: String, start: Int, caret: Int): String {
        val before = text.substring(0, start)
        val after = text.substring(caret)
        return if (before.endsWith(' ') && after.startsWith(' ')) before + after.substring(1) else before + after
    }

    /** Bots that can be asked now: only groups and channels, usable, taking part, not chosen yet, matching what was typed. */
    fun mentionCandidates(bots: List<TeamBotCard>, conversation: TeamMessageConversation, chosenKeys: Collection<String>, query: String): List<TeamBotCard> {
        if (conversation.kind != "group" && conversation.kind != "channel") return emptyList()
        val needle = TeamMentionEntity.searchKey(query)
        return bots.filter { it.selectable && "shared_bot:${it.sharedBotId}" in conversation.participants && it.sharedBotId !in chosenKeys && (needle.isEmpty() || TeamMentionEntity.searchKey(it.name).contains(needle)) }
    }

    /**
     * What the box says once spoken words are added: after what is already there, with a space between, never in its place.
     * Nothing heard changes nothing. The words are only ever put in the box; sending is the reader's.
     */
    fun appendingTranscript(transcript: String, text: String): String {
        val heard = transcript.trim()
        if (heard.isEmpty()) return text
        if (text.isBlank()) return heard
        return text + (if (text.last().isWhitespace()) "" else " ") + heard
    }

    /** One line of a message for a quote or a reply bar: whitespace runs collapsed, cut at [length] code points plus an ellipsis. */
    fun snippet(text: String, length: Int = 90): String {
        val flat = text.replace(spaces, " ").trim()
        if (flat.codePointCount(0, flat.length) <= length) return flat
        return flat.substring(0, flat.offsetByCodePoints(0, length)) + "…"
    }

    /** A Bot DM from before its Bot changed maintainer ([readers]) is a record: the Bot answers in a new one. */
    fun composerLock(uid: String, kind: String, participants: List<String>, bots: List<TeamBotCard>, botsLoaded: Boolean, botsUnverified: Boolean, readers: List<String>? = null): ComposerLock {
        if (participants.isNotEmpty() && "user:$uid" !in participants) return ComposerLock.OwnerReading
        if (TeamsListLogic.botDmHandedOver(kind, participants, readers, bots)) return ComposerLock.BotHandedOver
        if (kind == "bot_dm" && participants.none { key -> key.startsWith("shared_bot:") && bots.any { it.sharedBotId == key.removePrefix("shared_bot:") && it.selectable } }) {
            return when {
                botsUnverified -> ComposerLock.BotUnverified
                !botsLoaded -> ComposerLock.BotChecking
                else -> ComposerLock.BotUnavailable
            }
        }
        return ComposerLock.None
    }
}
