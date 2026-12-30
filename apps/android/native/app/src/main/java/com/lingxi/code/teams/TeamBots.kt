package com.lingxi.code.teams

import org.json.JSONObject

internal data class TeamMemberRef(val uid: String, val generation: Long) {
    companion object { fun parse(v: JSONObject) = TeamMemberRef(v.getString("uid"), v.getLong("generation")) }
}
/** Present on a card when the maintainer published the Bot to judge for itself whether to answer: [daily] caps those answers per UTC day. */
internal data class TeamBotAutoReply(val daily: Int)
internal data class TeamBotCard(val sharedBotId: String, val name: String, val description: String, val maintainer: TeamMemberRef,
    val revision: Long, val state: String, val permitted: Boolean, val ready: Boolean, val onlineUntil: Long, val usePolicy: JSONObject,
    val quotas: JSONObject, val instanceId: String?, val sharedList: TeamBotListInfo? = null,
    val examples: List<String> = emptyList(), val capabilities: TeamBotCapabilities? = null,
    val availability: String? = null, val dailyRemaining: Long? = null, val quotaResetsAt: Long? = null, val statusExpiresAt: Long? = null,
    /** Client-only: an expired/failed health projection cannot lift a previously known admission block. */
    val admissionBlockedPendingRefresh: Boolean = false, val autoReply: TeamBotAutoReply? = null,
    /** What the maintainer published of their computer for the Bot to use in the Team; null when nothing. A Chat can narrow it ([TeamMessageConversation.botScopes]). */
    val scope: TeamBotScope? = null,
    /**
     * What a published Bot takes from other Bots and whom it may ask (Bot v3 B8): [acceptDelegation] is `none`, `team_bots` or `listed` (then [acceptFrom] lists the Bots), and [delegateTo] lists
     * the Bots it may ask. All three are absent for a Bot published before; a code this version does not know takes nobody. A member only reads them: they are chosen where the Bot is published.
     */
    val acceptDelegation: String? = null, val acceptFrom: List<String> = emptyList(), val delegateTo: List<String> = emptyList()) {
    val selectable get() = state == "published" && permitted
    val avatarId get() = sharedBotId
    fun canPause(uid: String, generation: Long) = state == "published" && maintainer == TeamMemberRef(uid, generation)
    companion object {
        fun parse(v: JSONObject) = TeamBotCard(v.getString("sharedBotId"), v.getString("name"), v.getString("description"),
            TeamMemberRef.parse(v.getJSONObject("maintainer")), v.getLong("revision"), v.getString("state"), v.getBoolean("permitted"),
            v.getBoolean("ready"), v.getLong("onlineUntil"), v.getJSONObject("usePolicy"), v.getJSONObject("quotas"), v.stringOrNull("instanceId"),
            v.optJSONObject("sharedList")?.let(TeamBotListInfo::parse), TeamBotEntry.examples(v), TeamBotCapabilities.parse(v.optJSONObject("capabilities")),
            (v.opt("availability") as? String)?.takeIf { it in TeamBotEntry.availabilities },
            TeamBotEntry.nonnegativeInteger(v.opt("dailyRemaining")), TeamBotEntry.nonnegativeInteger(v.opt("quotaResetsAt")),
            TeamBotEntry.nonnegativeInteger(v.opt("statusExpiresAt")),
            autoReply = v.optJSONObject("autoReply")?.let { TeamBotAutoReply(it.getInt("daily")) },
            scope = v.optJSONObject("scope")?.let(TeamBotScope::parse),
            acceptDelegation = v.opt("acceptDelegation") as? String, acceptFrom = TeamBotEntry.idList(v, "acceptFrom"), delegateTo = TeamBotEntry.idList(v, "delegateTo"))
    }
}
/** Which Bots of a Chat judge for themselves whether to answer its messages. Any person in a group, channel or Bot DM may change it. */
internal fun autoReplyRecipients(chat: TeamMessageConversation, cards: List<TeamBotCard>, uid: String): List<String> {
    if (!TeamAutoReply.hasRounds(chat)) return emptyList()
    return TeamAutoReply.bots(chat, cards, uid).on.distinct().sorted().takeIf { ids ->
        ids.size <= 8 && ids.all { id -> id in chat.sharedBotIds && id.matches(Regex("^[A-Za-z0-9_-]{8,64}$")) }
    }.orEmpty()
}

internal object TeamAutoReply {
    /** The Chats with Bots that a person in them can set up: whether the Bots answer on their own, and what they may use. */
    val kinds = setOf("group", "channel", "bot_dm")
    /** `kept`: Bots of the Chat already on that this person cannot see. The setting is the whole list, so a change here leaves them on. */
    data class Choice(val bots: List<TeamBotCard>, val on: List<String>, val kept: List<String> = emptyList())
    /** The Bots that can be switched on (published to answer on their own), and those already on, which can always be switched off. */
    fun bots(conversation: TeamMessageConversation, cards: List<TeamBotCard>, uid: String): Choice {
        if (conversation.kind !in kinds || "user:$uid" !in conversation.participants) return Choice(emptyList(), emptyList())
        val on = conversation.autoReply?.targets.orEmpty()
        val bots = cards.filter { "shared_bot:${it.sharedBotId}" in conversation.participants && (it.sharedBotId in on || available(it)) }
        val shown = { id: String -> bots.any { it.sharedBotId == id } }
        return Choice(bots, on.filter(shown), on.filter { !shown(it) && "shared_bot:$it" in conversation.participants })
    }
    fun available(card: TeamBotCard) = card.state == "published" && card.autoReply != null
    /** The setting after one Bot is switched, in the Chat's Bot order, with the Bots this person cannot see left as they are. */
    fun targets(choice: Choice, switching: String, enabled: Boolean) = choice.bots.map { it.sharedBotId }.filter { if (it == switching) enabled else it in choice.on } + choice.kept
    /** The setting as it stands, for a change of one of the other two settings. */
    fun targets(choice: Choice) = choice.bots.map { it.sharedBotId }.filter { it in choice.on } + choice.kept
    /**
     * How many Bots of a group or channel may answer one message nobody asked them about, and whether a message that mentions only people is judged too. A Bot DM has the
     * one Bot, which is always the one asked, so neither means anything there. Until someone sets them it is one Bot, and a message to people alone is theirs.
     */
    fun hasRounds(conversation: TeamMessageConversation) = conversation.kind == "group" || conversation.kind == "channel"
    fun maxReplies(conversation: TeamMessageConversation) = (conversation.autoReply?.maxReplies ?: 1).coerceIn(1, TeamExecutionContract.MAX_REPLIES_LIMIT)
    fun judgesHumanMentions(conversation: TeamMessageConversation) = conversation.autoReply?.humanMentions == "judge"
}
/** What a Bot run cost, as the host reports it: `missing` carries no figures; the cost only when the host could price it (`costMicros` is millionths of `currency`). */
internal data class TeamTaskUsage(val status: String, val inputTokens: Long = 0, val outputTokens: Long = 0, val costMicros: Double? = null, val currency: String? = null) {
    companion object { fun parse(v: JSONObject) = TeamTaskUsage(v.getString("status"), v.optLong("inputTokens"), v.optLong("outputTokens"), if (v.has("costMicros") && !v.isNull("costMicros")) v.getDouble("costMicros") else null, v.stringOrNull("currency")) }
}
/** The answer a waiting task is blocked on; present only while `state` is `waiting`. `messageId` is the Bot's question. */
internal data class TeamTaskWait(val waitId: String, val kind: String, val recipient: TeamMemberRef, val expiresAt: Long, val messageId: String,
    /** Only for `kind` `delegation` (Bot v3 B8): the task waits for another Bot's reply, which nobody types, so the [recipient] (the person who asked) has nothing to answer. */
    val delegation: TeamTaskWaitDelegation? = null) {
    companion object { fun parse(v: JSONObject) = TeamTaskWait(v.getString("waitId"), v.getString("kind"), TeamMemberRef.parse(v.getJSONObject("recipient")), v.getLong("expiresAt"), v.getString("messageId"),
        TeamTaskWaitDelegation.parse(v.optJSONObject("delegation"))) }
}
private fun JSONObject.text(key: String): String? = (opt(key) as? String)?.takeIf { it.isNotEmpty() }
/** The Bot a task that waits for another Bot's reply waits for, and the task it asked. */
internal data class TeamTaskWaitDelegation(val sharedBotId: String, val taskId: String) {
    companion object {
        /** Null when this version cannot read it: the task is still shown, as one that waits. */
        fun parse(v: JSONObject?): TeamTaskWaitDelegation? {
            if (v == null) return null
            return TeamTaskWaitDelegation(v.text("sharedBotId") ?: return null, v.text("taskId") ?: return null)
        }
    }
}
/** One Bot of a chain of delegations: its shared id and the name it had when it was asked. A chain made from a handoff may carry an id as the name. */
internal data class TeamDelegationLink(val sharedBotId: String, val name: String)
/** A task another Bot asked for (Bot v3 B8): [chain] runs from the Bot the person asked to the Bot that runs the task, and [parentBotId] is the Bot that asked for it. */
internal data class TeamTaskDelegation(val parentBotId: String, val chain: List<TeamDelegationLink>) {
    companion object {
        /** Null for no delegation, or one this version cannot read all of: the task or the row it belongs to is still shown. */
        fun parse(v: JSONObject?): TeamTaskDelegation? {
            if (v == null) return null
            val parent = v.text("parentBotId") ?: return null
            val array = v.optJSONArray("chain") ?: return null
            val chain = (0 until array.length()).map { index ->
                val link = array.optJSONObject(index) ?: return null
                TeamDelegationLink(link.text("sharedBotId") ?: return null, link.opt("name") as? String ?: return null)
            }
            return if (chain.isEmpty()) null else TeamTaskDelegation(parent, chain)
        }
    }
}
/** `deadline` ends the current phase: the pick-up limit while queued, the running budget while running, the wait's expiry while waiting, the maintainer's time to decide while the reply awaits approval. */
internal data class TeamTask(val taskId: String, val conversationId: String, val sharedBotId: String, val requester: TeamMemberRef,
    val state: String, val createdAt: Long, val deadline: Long, val replyId: String?, val artifactId: String?, val usage: TeamTaskUsage? = null,
    val cancelRequestedAt: Long? = null, val wait: TeamTaskWait? = null,
    /** Present only while queued: the message was sent while the Bot's Desktop was off, so the task waits up to a day for it instead of five minutes. */
    val hostWait: Boolean = false,
    /** Another Bot asked for this task (Bot v3 B8). */
    val delegation: TeamTaskDelegation? = null,
    val mediaUnsupported: Boolean = false, val fileInputLimited: Boolean = false, val activeSpentMs: Long? = null) {
    val terminal get() = state !in setOf("queued", "running", "waiting", "awaiting_approval")
    /** A worker has it or is about to: its state changes within seconds. A waiting task changes only with its answer or its expiry, and one whose reply awaits approval with the maintainer's decision or the end of their time. */
    val busy get() = state == "queued" || state == "running"
    /** Cancellation was asked while the Bot was working; the task ends at the worker's next check. */
    val cancelling get() = state == "running" && cancelRequestedAt != null
    /** Queued for a Desktop that was off when the message was sent (rule 6): the card says the Bot answers when it is back online. Once the day is over the task reads Expired. */
    val waitsForHost get() = state == "queued" && hostWait
    /** Desktop visibleTaskMessageIds: the requester's current membership owns this notice. */
    fun noticeMessageId(viewer: TeamMemberRef): String? {
        if (requester != viewer) return null
        return when (state) {
            "completed" -> replyId?.takeIf { it.isNotEmpty() }
            "waiting" -> wait?.takeIf { it.kind != "delegation" && it.recipient == viewer }?.messageId
            else -> null
        }
    }
    companion object { fun parse(v: JSONObject) = TeamTask(v.getString("taskId"), v.getString("conversationId"), v.getString("sharedBotId"),
        TeamMemberRef.parse(v.getJSONObject("requester")), v.getString("state"), v.getLong("createdAt"), v.getLong("deadline"), v.stringOrNull("replyId"), v.stringOrNull("artifactId"), v.optJSONObject("usage")?.let(TeamTaskUsage::parse),
        if (v.has("cancelRequestedAt") && !v.isNull("cancelRequestedAt")) v.getLong("cancelRequestedAt") else null, v.optJSONObject("wait")?.let(TeamTaskWait::parse),
        v.optBoolean("hostWait", false), TeamTaskDelegation.parse(v.optJSONObject("delegation")), v.optBoolean("mediaUnsupported"), v.optBoolean("fileInputLimited"),
        if (v.isNull("activeSpentMs")) null else v.getLong("activeSpentMs")) }
}
/** Run cards in one visible conversation window. Standalone cards never advance a read watermark. */
internal class TeamTaskPlacement(
    conversationId: String, visible: List<TeamMessage>, tasks: List<TeamTask>,
    olderHidden: Boolean, includeStandalone: Boolean,
) {
    val inlineIds = mutableMapOf<String, MutableList<String>>()
    val head = mutableListOf<TeamTask>()
    val after = mutableMapOf<String, MutableList<TeamTask>>()
    val tail = mutableListOf<TeamTask>()

    init {
        // A request, a question and its final reply can all reference one task. Prefer the
        // actual reply, otherwise keep the newest explicit reference (including refresh links).
        val links = linkedMapOf<String, String>()
        val messageIds = mutableSetOf<String>()
        for (message in visible) {
            messageIds.add(message.id)
            for (id in message.taskId?.let { listOf(it) } ?: message.taskIds) links[id] = message.id
        }
        val unlinked = mutableListOf<TeamTask>()
        for (task in tasks.distinctBy { it.taskId }) {
            if (task.conversationId != conversationId) {
                links.remove(task.taskId)
                continue
            }
            val reply = task.replyId
            if (!reply.isNullOrEmpty()) {
                if (reply in messageIds) links[task.taskId] = reply
            } else if (includeStandalone && task.taskId !in links) unlinked.add(task)
        }
        for ((id, messageId) in links) inlineIds.getOrPut(messageId) { mutableListOf() }.add(id)

        // As in Desktop stream.ts, the first newer timestamp stops a run even if a later
        // message has an earlier clock. Sorting the tasks lets us scan the window once.
        var cursor = 0
        var anchor: String? = null
        for (task in unlinked.sortedBy { it.createdAt }) {
            while (cursor < visible.size) {
                val message = visible[cursor]
                val time = message.createdAtMs
                if (time != null && time > task.createdAt) break
                if (time != null) anchor = message.id
                cursor++
            }
            when {
                anchor != null -> after.getOrPut(anchor) { mutableListOf() }.add(task)
                !olderHidden -> head.add(task)
                !task.terminal || task.state == "authorization_required" -> tail.add(task)
            }
        }
    }
}

/** The identity of one decision on a request. Made once and sent again unchanged on a retry, so a lost answer cannot post the reply twice. */
internal data class TeamDecisionIds(val commandId: String = java.util.UUID.randomUUID().toString(), val messageId: String = java.util.UUID.randomUUID().toString(),
    val changeId: String = java.util.UUID.randomUUID().toString())
/** Where a Bot's request to change its list stands for the viewer (Desktop `ApprovalCard`). */
internal sealed interface TeamApprovalState {
    /** The task waits for the viewer's decision. */
    object Decide : TeamApprovalState
    /** The task waits for this member's decision. */
    data class Waiting(val uid: String) : TeamApprovalState
    data class Approved(val uid: String) : TeamApprovalState
    data class Declined(val uid: String) : TeamApprovalState
    /** It ended without a decision: it expired, or its task was cancelled or lost its authorization. */
    object Closed : TeamApprovalState
}
/** What the viewer may do with a task (Desktop `BotRun`). */
internal object TeamTaskActions {
    enum class ExpiryUnit { MINUTES, HOURS, DAYS }
    /** The requester and the Bot's maintainer may stop a task that has not ended; so may the maintainer of the Bot that asked for it, when another Bot did ([delegator], the service's `canCancel`). */
    fun canCancel(task: TeamTask, viewer: TeamMemberRef?, maintainer: TeamMemberRef?, delegator: TeamMemberRef?): Boolean =
        viewer != null && !task.terminal && !task.cancelling && (task.requester == viewer || maintainer == viewer || delegator == viewer)
    /** The wait an answer from the viewer would resolve: the task waits for exactly this viewer and no answer to it is already on its way. */
    fun answerableWait(task: TeamTask?, viewer: TeamMemberRef?, pendingWaitIds: Set<String>): String? {
        val wait = task?.wait ?: return null
        // A proposed change is approved or declined on its own card, never answered in words.
        return if (task.state == "waiting" && wait.kind == "human_input" && viewer != null && wait.recipient == viewer && wait.waitId !in pendingWaitIds) wait.waitId else null
    }
    /** Where the request [waitId] stands: open while its task waits on it, then decided by the reply that carries the decision, else closed. */
    fun approvalState(waitId: String, task: TeamTask?, viewer: TeamMemberRef?, messages: List<TeamMessage>): TeamApprovalState {
        val wait = task?.wait
        if (task?.state == "waiting" && wait != null && wait.waitId == waitId && wait.kind == "tool_approval")
            return if (viewer != null && wait.recipient == viewer) TeamApprovalState.Decide else TeamApprovalState.Waiting(wait.recipient.uid)
        val reply = messages.firstOrNull { it.waitId == waitId && it.authorKind == "user" && it.decision != null } ?: return TeamApprovalState.Closed
        return if (reply.decision == true) TeamApprovalState.Approved(reply.authorUid) else TeamApprovalState.Declined(reply.authorUid)
    }
    /** The wait a reply to [message] would answer: [message] is a Bot's question whose task still waits for the viewer. */
    fun answerableWait(message: TeamMessage?, tasks: List<TeamTask>, viewer: TeamMemberRef?, pendingWaitIds: Set<String>): String? =
        answerableMessageWait(message, viewer, pendingWaitIds) { id -> tasks.firstOrNull { it.taskId == id } }

    fun answerableWait(message: TeamMessage?, tasks: Map<String, TeamTask>, viewer: TeamMemberRef?, pendingWaitIds: Set<String>): String? =
        answerableMessageWait(message, viewer, pendingWaitIds, tasks::get)

    private inline fun answerableMessageWait(message: TeamMessage?, viewer: TeamMemberRef?, pendingWaitIds: Set<String>, task: (String) -> TeamTask?): String? {
        val waitId = message?.waitId ?: return null
        val taskId = message.taskId ?: return null
        if (message.authorKind == "user") return null
        return answerableWait(task(taskId), viewer, pendingWaitIds).takeIf { it == waitId }
    }
    /** The waits whose answers are saved on this device and not yet confirmed. */
    fun pendingWaitIds(outbox: List<JSONObject>): Set<String> =
        outbox.mapNotNull { it.optJSONObject("payload")?.optString("waitId")?.takeIf(String::isNotEmpty) }.toSet()
    /** How long until [at] (both in milliseconds), rounded up to whole minutes, hours (under 48) or days; never less than one minute. */
    fun expiry(at: Long, now: Long): Pair<Int, ExpiryUnit> {
        val minutes = maxOf(1L, Math.ceil((at - now) / 60_000.0).toLong())
        if (minutes < 60) return minutes.toInt() to ExpiryUnit.MINUTES
        val hours = (minutes + 59) / 60
        return if (hours < 48) hours.toInt() to ExpiryUnit.HOURS else ((hours + 23) / 24).toInt() to ExpiryUnit.DAYS
    }
}
/**
 * What a task and a Bot's card say of Bots asking Bots (Bot v3 B8), without a screen and without words of their own: the run card, the Bot's card and the auto-reply log put them into the language
 * of the person. `packages/teams/delegation.ts` says the same on Web and Desktop, and iOS `TeamDelegations` too.
 */
internal object TeamDelegations {
    /** What a Bot is called: by its card as the Team lists it now, else by the name it had when it was asked. An id is never a name. */
    fun name(sharedBotId: String, cards: List<TeamBotCard>, asked: String? = null): String? =
        cards.firstOrNull { it.sharedBotId == sharedBotId }?.name?.takeIf { it.isNotEmpty() } ?: asked?.takeIf { it.isNotEmpty() && it != sharedBotId }
    /** "A → B": the Bots from the one the person asked to the one that runs the task. Null for a task nobody delegated. [unnamed] stands for a Bot with no name to give. */
    fun chain(task: TeamTask, cards: List<TeamBotCard>, unnamed: String): String? {
        val chain = task.delegation?.chain?.takeIf { it.size > 1 } ?: return null
        return chain.joinToString(" \u2192 ") { name(it.sharedBotId, cards, it.name) ?: unnamed }
    }
    /**
     * The Bot a task that waits for another Bot's reply waits for: by its card, else by the name it had when it was asked, which the task it asked carries in its chain when that task is among
     * [known]. Null for a task that waits for something else, or a Bot with no name to give.
     */
    fun waitingFor(task: TeamTask, cards: List<TeamBotCard>, known: List<TeamTask> = emptyList()): String? {
        val asked = task.takeIf { it.state == "waiting" }?.wait?.delegation ?: return null
        val link = known.firstOrNull { it.taskId == asked.taskId }?.delegation?.chain?.firstOrNull { it.sharedBotId == asked.sharedBotId }
        return name(asked.sharedBotId, cards, link?.name)
    }
    /** The maintainer of the Bot that asked for a task another Bot asked for, when its card is known: one more person who may stop the task. */
    fun delegator(task: TeamTask, cards: List<TeamBotCard>): TeamMemberRef? =
        task.delegation?.let { asked -> cards.firstOrNull { it.sharedBotId == asked.parentBotId }?.maintainer }
    /** The Bot that passed a message on, for a row of the auto-reply log, by the name it has in the chain; null for a message nobody delegated. A Bot with no name to give is [unnamed]. */
    fun delegatedBy(delegation: TeamTaskDelegation?, unnamed: String): String? {
        if (delegation == null) return null
        val named = delegation.chain.firstOrNull { it.sharedBotId == delegation.parentBotId }?.name
        return named?.takeIf { it.isNotEmpty() && it != delegation.parentBotId } ?: unnamed
    }
    /** What a published Bot takes from other Bots: nobody, any Bot of the Team, or the Bots it lists that are still in the Team (a list of Bots that are all gone takes nobody). */
    sealed interface Accepts {
        object Nobody : Accepts
        object TeamBots : Accepts
        data class Listed(val names: List<String>) : Accepts
    }
    fun accepts(bot: TeamBotCard, cards: List<TeamBotCard>): Accepts {
        if (bot.acceptDelegation == "team_bots") return Accepts.TeamBots
        val listed = if (bot.acceptDelegation == "listed") names(bot.acceptFrom, cards) else emptyList()
        return if (listed.isEmpty()) Accepts.Nobody else Accepts.Listed(listed)
    }
    /** The Bots a published Bot may hand part of a request to, by name; the ones no longer in the Team are left out. */
    fun delegatesTo(bot: TeamBotCard, cards: List<TeamBotCard>): List<String> = names(bot.delegateTo, cards)
    private fun names(ids: List<String>, cards: List<TeamBotCard>): List<String> = ids.mapNotNull { id -> cards.firstOrNull { it.sharedBotId == id }?.name }
}
/** One revision of a shared document. [currentRevision] is the document's newest revision; a revision below it is read-only history. */
internal data class TeamArtifact(val artifactId: String, val revision: Long, val digest: String, val title: String, val body: String, val currentRevision: Long,
    val replyText: String? = null, val readOnly: Boolean = false) {
    val old get() = revision < currentRevision
    companion object {
        fun parse(v: JSONObject) = TeamArtifact(v.getString("artifactId"), v.getLong("revision"), v.getString("digest"), v.getJSONObject("document").getString("title"),
            v.getJSONObject("document").getString("body"), v.getLong("currentRevision"), v.optString("replyText", "").takeIf { it.isNotEmpty() },
            v.optBoolean("readOnly", false))
    }
}
internal fun staleTeamBotSelections(selected: Collection<String>, bots: List<TeamBotCard>, participants: Collection<String>? = null): Set<String> =
    selected.filterTo(mutableSetOf()) { id -> bots.none { it.sharedBotId == id && it.selectable } || (participants != null && "shared_bot:$id" !in participants) }
/** Composer rule: a chosen Bot is stale when it is not selectable or not a participant (`shared_bot:<id>`) of the conversation. */
internal fun composerStaleTargets(targets: Collection<String>, bots: List<TeamBotCard>, conversation: TeamMessageConversation): Set<String> =
    staleTeamBotSelections(targets, bots, conversation.participants)
internal fun requireTeamBotSelections(selected: Collection<String>, bots: List<TeamBotCard>, participants: Collection<String>? = null) {
    if (selected.size > 8 || staleTeamBotSelections(selected, bots, participants).isNotEmpty()) throw TeamMessageFailure("BOT_SELECTION_STALE")
}

/** Settings are bound to the membership that opened the editor. */
internal fun TeamMessageConversation.botSettingsPayload(uid: String, expectedRevision: Long): JSONObject {
    val payload = JSONObject().put("conversationId", id).put("expectedRevision", expectedRevision)
    if (kind == "channel") {
        val admission = channelGeneration("user:$uid").takeIf { it > 0 } ?: throw TeamMessageFailure("STALE_CHANNEL_MEMBERSHIP")
        payload.put("channelGeneration", admission)
    }
    return payload
}

/** Strict execution-2 member envelope. The transport never adapts retired commands. */
internal object TeamExecutionContract {
    /** The largest shared document body the service stores, in UTF-8 bytes. */
    const val DOCUMENT_BYTES = 256 * 1024
    /** The longest text of one shared-list item, in UTF-8 bytes, and the most changes one write carries. */
    const val LIST_ITEM_BYTES = 500
    const val LIST_CHANGES = 20
    /** The most rows one page of a Bot's auto-reply log has. */
    const val TRIAGE_LIMIT = 50
    /** The most Bots of a Chat that may answer one message nobody asked them about, and what a message that mentions only people does to them ([TeamConversationAutoReply]). */
    const val MAX_REPLIES_LIMIT = 5
    val humanMentionModes = setOf("quiet", "judge")
    /** The longest reply a maintainer may approve with their own text, trimmed, in UTF-8 bytes. */
    const val HELD_REPLY_BYTES = 8192
    fun validate(v: JSONObject) {
        fun fail(): Nothing = throw TeamMessageFailure("INVALID_INPUT")
        fun JSONObject.keysSet() = keys().asSequence().toSet()
        fun id(value: Any?) = value is String && Regex("^[A-Za-z0-9_-]{8,64}$").matches(value)
        fun integer(value: Any?, minimum: Long): Boolean = value is Number && value.toDouble().let { it.isFinite() && it == Math.rint(it) && it >= minimum && it <= 9007199254740991.0 }
        if (v.keysSet() != setOf("schemaVersion", "commandId", "teamId", "generation", "action", "payload") ||
            !integer(v.opt("schemaVersion"), 1) || (v.opt("schemaVersion") as Number).toLong() != 1L || !integer(v.opt("generation"), 1) ||
            !id(v.opt("commandId")) || !id(v.opt("teamId"))) fail()
        val p = v.optJSONObject("payload") ?: fail()
        fun shape(required: Set<String>, optional: Set<String> = emptySet()) { if (!p.keysSet().containsAll(required) || !((required + optional).containsAll(p.keysSet()))) fail() }
        if (p.has("channelGeneration") && !integer(p.opt("channelGeneration"), 1)) fail()
        fun requireId(key: String) { if (!id(p.opt(key))) fail() }
        fun ids(key: String, minimum: Int = 1, maximum: Int = 8) {
            val a = p.optJSONArray(key) ?: fail(); val values = (0 until a.length()).map { a.get(it) }
            if (values.size !in minimum..maximum || values.distinct().size != values.size || values.any { !id(it) }) fail()
        }
        fun boundedInt(row: JSONObject, key: String, min: Int, max: Int): Int {
            val value = row.opt(key)
            if (!integer(value, min.toLong()) || (value as Number).toDouble() > max) fail()
            return (value as Number).toInt()
        }
        fun formats(text: String) {
            if (!p.has("formats")) return
            val rows = p.optJSONArray("formats") ?: fail()
            if (rows.length() > TeamMessageFormat.LIMIT) fail()
            val runs = (0 until rows.length()).map { index ->
                val row = rows.optJSONObject(index) ?: fail()
                if (row.keysSet() != setOf("offset", "length", "style")) fail()
                TeamMessageFormat(boundedInt(row, "offset", 0, text.length),
                    boundedInt(row, "length", 1, text.length), boundedInt(row, "style", 1, 15))
            }
            if (!TeamMessageFormat.valid(runs, text)) fail()
        }
        fun mentions(text: String) {
            if (!p.has("mentionEntities")) return
            val rows = p.optJSONArray("mentionEntities") ?: fail()
            if (rows.length() > TeamMentionEntity.LIMIT) fail()
            val entities = (0 until rows.length()).map { index ->
                val row = rows.optJSONObject(index) ?: fail()
                val uid = row.opt("userId") as? String ?: fail()
                if (row.keysSet() != setOf("userId", "offset", "length") || uid.length !in 1..128 ||
                    uid.any { it == '/' || it.code < 32 || it.code == 127 }) fail()
                val offset = boundedInt(row, "offset", 0, text.length)
                val length = boundedInt(row, "length", 2, text.length - offset)
                val label = text.substring(offset + 1, offset + length)
                if (label != label.trim() || '\r' in label || '\n' in label) fail()
                TeamMentionEntity(uid, offset, length)
            }
            if (TeamMentionEntity.valid(entities, text) != entities) fail()
        }
        fun partIndex(value: Any?) = TeamAttachments.boundedInt(value, 0 until TeamAttachments.MAX_PARTS)
        when (v.opt("action")) {
            "listSharedBots" -> {
                shape(emptySet(), setOf("after", "sharedBotId"))
                if (p.has("after")) requireId("after")
                if (p.has("sharedBotId")) requireId("sharedBotId")
                if (p.has("after") && p.has("sharedBotId")) fail()
            }
            "getTask" -> { shape(setOf("taskId")); requireId("taskId") }
            "readArtifact" -> { shape(setOf("artifactId"), setOf("revision")); requireId("artifactId"); if (p.has("revision") && !integer(p.opt("revision"), 1)) fail() }
            "listArtifactRevisions" -> { shape(setOf("artifactId")); requireId("artifactId") }
            "reviseArtifact" -> {
                shape(setOf("artifactId", "expectedRevision", "operationId", "document")); requireId("artifactId"); requireId("operationId")
                if (!integer(p.opt("expectedRevision"), 1)) fail()
                val document = p.optJSONObject("document") ?: fail(); if (document.keysSet() != setOf("title", "body")) fail()
                val title = (document.opt("title") as? String ?: fail()).trim(); val body = document.opt("body") as? String ?: fail()
                if (title.isEmpty() || title.length > 120 || body.isEmpty() || body.toByteArray(Charsets.UTF_8).size > DOCUMENT_BYTES) fail()
            }
            "listOperations" -> { shape(setOf("taskId")); requireId("taskId") }
            "readList" -> { shape(setOf("sharedBotId")); requireId("sharedBotId") }
            "listHistory" -> { shape(setOf("sharedBotId"), setOf("beforeRevision")); requireId("sharedBotId"); if (p.has("beforeRevision") && !integer(p.opt("beforeRevision"), 1)) fail() }
            "writeList" -> {
                shape(setOf("sharedBotId", "operationId", "expectedDataRevision", "changes")); requireId("sharedBotId"); requireId("operationId")
                val changes = p.optJSONArray("changes") ?: fail()
                if (!integer(p.opt("expectedDataRevision"), 0) || changes.length() !in 1..LIST_CHANGES) fail()
                fun text(value: Any?) = value is String && value.trim().isNotEmpty() && value.toByteArray(Charsets.UTF_8).size <= LIST_ITEM_BYTES && !value.contains('\u0000')
                for (index in 0 until changes.length()) {
                    val change = changes.optJSONObject(index) ?: fail(); val keys = change.keysSet()
                    val valid = when (change.opt("op")) {
                        "add" -> keys == setOf("op", "text") && text(change.opt("text"))
                        "update" -> setOf("op", "itemId", "text", "done").containsAll(keys) && id(change.opt("itemId")) && (change.has("text") || change.has("done")) &&
                            (!change.has("text") || text(change.opt("text"))) && (!change.has("done") || change.opt("done") is Boolean)
                        "remove" -> keys == setOf("op", "itemId") && id(change.opt("itemId"))
                        else -> false
                    }
                    if (!valid) fail()
                }
            }
            "resolveOperation" -> {
                shape(setOf("taskId", "operationId", "resolution")); requireId("taskId")
                val operation = p.opt("operationId"); if (operation !is String || !Regex("^[a-f0-9]{64}$").matches(operation)) fail()
                if (p.opt("resolution") !in setOf("succeeded", "failed")) fail()
            }
            "cancelTask" -> { shape(setOf("taskId")); requireId("taskId") }
            "answerWait" -> {
                shape(setOf("conversationId", "waitId", "messageId", "changeId", "text"), setOf("formats", "channelGeneration"))
                listOf("conversationId", "waitId", "messageId", "changeId").forEach(::requireId)
                val text = p.opt("text") as? String ?: fail(); if (text.isEmpty() || text.toByteArray(Charsets.UTF_8).size > 8192) fail()
                formats(text)
            }
            "decideWait" -> {
                shape(setOf("conversationId", "waitId", "messageId", "changeId", "decision"), setOf("channelGeneration"))
                listOf("conversationId", "waitId", "messageId", "changeId").forEach(::requireId)
                if ((p.opt("decision") as? String) !in setOf("approve", "deny")) fail()
            }
            "listTasks" -> { shape(emptySet(), setOf("conversationId", "after")); p.keysSet().forEach(::requireId) }
            "listChatSchedules" -> {
                shape(setOf("conversationId"), setOf("channelGeneration", "after", "summary", "scheduleId"))
                requireId("conversationId")
                if (p.has("scheduleId")) {
                    requireId("scheduleId")
                    if (p.has("after") || p.has("summary")) fail()
                }
                if (p.has("after") && !validTeamScheduleCursor(p.opt("after"))) fail()
                if (p.has("summary") && p.opt("summary") != true) fail()
            }
            "changeChatSchedule" -> {
                val action = p.opt("action") as? String ?: fail()
                if (TeamChatScheduleAction.entries.none { it.wireValue == action }) fail()
                val fields = if (action == "update") setOf("title", "prompt", "cron", "timeZone") else emptySet()
                shape(setOf("conversationId", "scheduleId", "expectedRevision", "action"), fields + "channelGeneration")
                requireId("conversationId"); requireId("scheduleId")
                val changes = fields.filter(p::has)
                if (!integer(p.opt("expectedRevision"), 1) || action == "update" && changes.isEmpty() ||
                    changes.any { !validChatScheduleField(it, p.opt(it)) }) fail()
            }
            // The maintainer's read of a Bot's auto-reply log: newest first, optionally of one Chat, from a cursor, at most one page of rows.
            "listTriage" -> {
                shape(setOf("sharedBotId"), setOf("conversationId", "cursor", "limit", "taskIds")); requireId("sharedBotId")
                if (p.has("taskIds")) {
                    if (!p.has("conversationId") || p.has("cursor") || p.has("limit")) fail()
                    ids("taskIds", maximum = TRIAGE_LIMIT)
                }
                listOf("conversationId", "cursor").filter(p::has).forEach(::requireId)
                if (p.has("limit") && (!integer(p.opt("limit"), 1) || (p.opt("limit") as Number).toLong() > TRIAGE_LIMIT)) fail()
            }
            // The maintainer's read of the replies of a Bot that wait for them, optionally of one Chat. Holding a reply is the Bot's host's command, which no member sends.
            "listHeldReplies" -> { shape(setOf("sharedBotIds"), setOf("conversationId")); ids("sharedBotIds"); if (p.has("conversationId")) requireId("conversationId") }
            // The task, and the reply as the maintainer changed it to: trimmed, with something in it, and no longer than a Bot's own.
            "approveReply" -> {
                shape(setOf("taskId"), setOf("text")); requireId("taskId")
                if (p.has("text")) { val text = (p.opt("text") as? String ?: fail()).trim(); if (text.isEmpty() || text.toByteArray(Charsets.UTF_8).size > HELD_REPLY_BYTES) fail() }
            }
            "rejectReply" -> { shape(setOf("taskId")); requireId("taskId") }
            "pauseSharedBot" -> { shape(setOf("sharedBotId", "expectedRevision")); requireId("sharedBotId"); if (!integer(p.opt("expectedRevision"), 1)) fail() }
            "setConversationPolicy" -> { shape(setOf("conversationId", "expectedRevision", "targets"), setOf("channelGeneration")); requireId("conversationId"); ids("targets", 0); if (!integer(p.opt("expectedRevision"), 0)) fail() }
            // The two settings of the Chat's auto-reply are left out by a caller that does not change them; present, each is whole and known.
            "setConversationAutoReply" -> {
                shape(setOf("conversationId", "expectedRevision", "targets"), setOf("maxReplies", "humanMentions", "channelGeneration")); requireId("conversationId"); ids("targets", 0)
                if (!integer(p.opt("expectedRevision"), 0)) fail()
                if (p.has("maxReplies") && (!integer(p.opt("maxReplies"), 1) || (p.opt("maxReplies") as Number).toLong() > MAX_REPLIES_LIMIT)) fail()
                if (p.has("humanMentions") && (p.opt("humanMentions") as? String) !in humanMentionModes) fail()
            }
            // The scope is the whole narrowing or null; a key that is left out is not a lifted narrowing.
            "setConversationBotScope" -> {
                shape(setOf("conversationId", "sharedBotId", "expectedRevision", "scope"), setOf("channelGeneration")); requireId("conversationId"); requireId("sharedBotId")
                if (!integer(p.opt("expectedRevision"), 0) || !TeamBotScopeRules.validNarrowing(p.opt("scope"))) fail()
            }
            "submit" -> {
                // A message that asks Bots, carries files, or both.
                shape(setOf("conversationId", "messageId", "changeId", "text", "targets"), setOf("replyTo", "attachments", "formats", "mentionEntities", "channelMode", "channelGeneration", "timeZone", "voiceTurn", "approvedAutoReplyBotIds"))
                if (p.has("approvedAutoReplyBotIds")) {
                    ids("approvedAutoReplyBotIds")
                    if (p.optJSONArray("targets")?.length() != 0 || p.has("voiceTurn")) fail()
                }
                if (p.has("voiceTurn") && (p.length() != 6 || p.opt("voiceTurn") != true ||
                        p.optJSONArray("targets")?.length() != 1 || !validCallText(p.optString("text")))) fail()
                listOf("conversationId", "messageId", "changeId").forEach(::requireId)
                if (p.has("channelMode") && p.optString("channelMode") !in setOf("chat", "posts")) fail()
                val files = p.has("attachments")
                ids("targets", if (files) 0 else 1)
                if (p.has("timeZone") && !validTeamTimeZone(p.opt("timeZone"))) fail()
                if (files) ids("attachments", maximum = TeamAttachments.MESSAGE_FILES)
                if (p.has("replyTo")) requireId("replyTo")
                val text = p.opt("text") as? String ?: fail(); if ((text.isEmpty() && !files) || text.toByteArray(Charsets.UTF_8).size > 8192) fail()
                formats(text)
                mentions(text)
            }
            "createUpload" -> {
                shape(setOf("conversationId", "uploadId", "name", "mime", "byteLength", "sha256"), setOf("channelGeneration", "voiceMessage")); requireId("conversationId"); requireId("uploadId")
                if (p.has("voiceMessage") && (p.opt("voiceMessage") != true || p.opt("mime") != "audio/wav")) fail()
                val name = p.opt("name") as? String ?: fail(); val digest = p.opt("sha256") as? String ?: fail()
                if (name != TeamAttachments.name(name) || p.opt("mime") !in TeamAttachments.TYPES || !integer(p.opt("byteLength"), 1) ||
                    (p.opt("byteLength") as Number).toLong() > TeamAttachments.FILE_BYTES || !Regex("^[a-f0-9]{64}$").matches(digest)) fail()
            }
            "putUploadParts" -> {
                shape(setOf("uploadId", "index", "data")); requireId("uploadId")
                val index = partIndex(p.opt("index")) ?: fail()
                val data = p.optJSONArray("data") ?: fail()
                if (data.length() !in 1..TeamAttachments.UPLOAD_BATCH_PARTS || index + data.length() > TeamAttachments.MAX_PARTS) fail()
                val base64 = Regex("^[A-Za-z0-9+/]+={0,2}$")
                for (partIndex in 0 until data.length()) {
                    val part = data.opt(partIndex) as? String ?: fail()
                    if (part.length !in 4..TeamAttachments.ENCODED_PART_BYTES || !base64.matches(part)) fail()
                }
            }
            "finalizeUpload", "cancelUpload" -> { shape(setOf("uploadId")); requireId("uploadId") }
            "readAttachmentParts" -> {
                shape(setOf("attachmentId", "index"), setOf("metadataOnly")); requireId("attachmentId")
                val index = partIndex(p.opt("index")) ?: fail()
                if (p.has("metadataOnly") && (p.opt("metadataOnly") != true || index != 0)) fail()
            }
            "retryReplyVoice" -> { shape(setOf("taskId", "changeId")); requireId("taskId"); requireId("changeId") }
            "revokeAttachment" -> { shape(setOf("attachmentId", "changeId"), setOf("channelGeneration")); requireId("attachmentId"); requireId("changeId") }
            "createConversation" -> {
                shape(setOf("conversationId", "kind", "title", "participantUids", "sharedBotIds")); requireId("conversationId"); ids("sharedBotIds")
                if (p.opt("kind") !in setOf("bot_dm", "group", "channel")) fail()
                val title = (p.opt("title") as? String)?.trim() ?: fail(); if (title.isEmpty() || title.length > 120) fail()
                val raw = p.optJSONArray("participantUids") ?: fail(); val uids = (0 until raw.length()).map { raw.get(it) }
                if (uids.size !in 1..200 || uids.distinct().size != uids.size || uids.any { it !is String || !it.matches(Regex("^[A-Za-z0-9_-]{1,128}$")) }) fail()
            }
            else -> fail()
        }
    }
}
