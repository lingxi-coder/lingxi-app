package com.lingxi.code.teams

/** A fresh projection from existing conversation subscriptions. No background listener or polling. */
internal sealed interface BotVoiceReply {
    data object Thinking : BotVoiceReply
    data object Approval : BotVoiceReply
    data object Finished : BotVoiceReply
    data class Personal(val text: String) : BotVoiceReply
    data class Team(val message: TeamMessage, val file: TeamMessageAttachment?) : BotVoiceReply
}

internal class BotVoicePort(
    val current: () -> Boolean,
    val busy: Boolean,
    val revision: Any?,
    val submit: suspend (String) -> String,
    val cancel: suspend (String) -> Unit,
    val read: suspend (String) -> BotVoiceReply,
    val audio: suspend (TeamMessage, TeamMessageAttachment) -> ByteArray = { _, _ -> error("No team") },
    val raw: (suspend (String) -> String)? = null,
    val retainUntilStopped: (() -> () -> Unit)? = null,
)

internal fun teamVoicePort(model: TeamMessagingModel, state: TeamMessagingState, id: String, bot: String): BotVoicePort {
    val owner = state.cache
    fun valid(): Boolean {
        val now = model.state.value
        val cache = now.cache ?: return false
        return !now.offline && !now.revoked && now.selected == id && cache.uid == owner?.uid && cache.teamId == owner.teamId &&
            cache.generation == owner.generation && now.bots.any { it.sharedBotId == bot && it.ready && it.selectable } &&
            cache.conversations.any { it.id == id && it.kind == "bot_dm" && it.sharedBotIds.singleOrNull() == bot &&
                "user:${cache.uid}" in it.participants && "shared_bot:$bot" in it.participants }
    }
    return BotVoicePort(::valid, state.submitting, state, { model.submitVoice(id, bot, it) }, { model.cancelVoice(id, it) }, { key ->
        check(valid())
        val now = model.state.value
        val task = now.tasks.firstOrNull { it.taskId == key }
        val message = now.cache?.threads?.get(id)?.messages?.firstOrNull {
            it.taskId == key && it.waitId == null && it.authorKind == "shared_bot" && it.sharedBotId == bot &&
                (task?.replyId == null || it.id == task.replyId)
        }
        when {
            task != null && (task.requester.uid != owner?.uid || task.requester.generation != owner.generation ||
                task.conversationId != id || task.sharedBotId != bot) -> BotVoiceReply.Finished
            task?.state in setOf("waiting", "awaiting_approval", "authorization_required") -> BotVoiceReply.Approval
            task != null && task.state !in setOf("queued", "running", "completed") -> BotVoiceReply.Finished
            message == null -> BotVoiceReply.Thinking
            message.recalled -> BotVoiceReply.Finished
            else -> BotVoiceReply.Team(message, message.files.firstOrNull { message.voiceReply?.state == "ready" &&
                it.mime == "audio/wav" && !it.revoked })
        }
    }, { message, file ->
        check(valid())
        val bytes = model.download(file)
        model.authorizeVoicePlayback(file, message.id)
        check(valid())
        bytes
    })
}
