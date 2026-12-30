package com.lingxi.code.teams

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * The conversation's newest message as the backend writes it onto the conversation document
 * (`TeamsPointerParser`, SPEC-mobile-team-bot-ui section 8.4). [atMs] is null while the server has not stamped it yet.
 */
internal data class TeamLastMessage(val id: String, val seq: Long, val atMs: Long?, val authorKind: String, val authorUid: String, val authorSharedBotId: String?, val preview: String, val recalled: Boolean = false, val authorTaskName: String? = null)

/** Recipient state for a directory row outside the current Inbox page. The signal revision identifies the batch's observation. */
internal data class TeamDirectoryRead(
    val shard: String, val signalRevision: Long, val lastReadSeq: Long, val unreadCount: Int, val manualUnread: Boolean,
    val manualRevision: Long, val pendingRevision: Long?, val failureRevision: Long?,
    val sourceRevision: Long?, val stateRevision: Long?, val personalMissing: Boolean, val sourceCursor: Long? = null,
) {
    fun supersedes(row: com.lingxi.code.inbox.InboxItem?): Boolean = row == null ||
        (!personalMissing && (sourceRevision ?: -1) >= row.sourceRevision && (stateRevision ?: -1) >= row.stateRevision &&
            manualRevision >= row.manualUnreadRevision && lastReadSeq >= row.readThrough &&
            (sourceRevision != row.sourceRevision || stateRevision != row.stateRevision || manualRevision > row.manualUnreadRevision ||
                lastReadSeq > row.readThrough))

    fun badge() = com.lingxi.code.inbox.ConversationUnread(unreadCount, manualUnread)

    companion object {
        /** A changed shard may still carry a newer versioned observation. Its request revision leaves it eligible for another refresh. */
        fun applyBatch(previous: Map<String, TeamDirectoryRead>, requested: Set<String>, returned: Map<String, TeamDirectoryRead>,
                       observed: Map<String, Long>, current: Map<String, Long>): Map<String, TeamDirectoryRead> = previous.toMutableMap().apply {
            for (id in requested) {
                val old = previous[id]
                val next = returned[id]
                if (next == null) {
                    if (old == null || observed[old.shard] == current[old.shard]) remove(id)
                    continue
                }
                val stable = observed[next.shard] == current[next.shard]
                // Absence is not a read receipt. Only an omitted conversation revokes access.
                if (next.personalMissing && old != null && !old.personalMissing) {
                    if (stable) put(id, old.copy(signalRevision = next.signalRevision))
                    continue
                }
                val accept = if (next.sourceRevision == null || next.stateRevision == null) stable
                    else next.sourceRevision >= (old?.sourceRevision ?: -1L) && next.stateRevision >= (old?.stateRevision ?: -1L) &&
                        next.manualRevision >= (old?.manualRevision ?: 0L) && next.lastReadSeq >= (old?.lastReadSeq ?: 0L)
                if (accept) put(id, next.copy(lastReadSeq = maxOf(next.lastReadSeq, old?.lastReadSeq ?: 0)))
            }
        }

        fun parse(row: JSONObject, signals: Map<String, Long>): TeamDirectoryRead {
            val shard = row.getString("shard")
            fun revision(key: String) = (row.opt(key) as? Number)?.toLong()
            return TeamDirectoryRead(shard, signals[shard] ?: 0, row.getLong("lastReadSeq"),
                row.getLong("unreadCount").coerceIn(0, 100).toInt(), row.optBoolean("manualUnread"),
                row.optLong("manualUnreadRevision"), revision("pendingActionRevision"), revision("failureRevision"),
                revision("unreadSourceRevision"), revision("unreadStateRevision"), row.optBoolean("personalMissing"), revision("unreadSourceCursor"))
        }
    }
}

/**
 * The Bots of a Chat that judge for themselves whether to answer its messages. [maxReplies] (1 to 5) is how many of them may answer one message nobody asked them about,
 * and [humanMentions] (`quiet` or `judge`) whether a message that mentions only people is judged like any other; both are null until someone sets them, which reads as 1 and `quiet`.
 */
internal data class TeamConversationAutoReply(val revision: Long, val targets: List<String>, val maxReplies: Int? = null, val humanMentions: String? = null)
internal data class TeamMessageConversation(val id: String, val kind: String, val title: String, val participants: List<String>, val lastSeq: Long, val lastChangeSeq: Long, val lastReadSeq: Long, val sharedBotIds: List<String> = emptyList(), val lastMessage: TeamLastMessage? = null,
    /** Who can read it, as written when it was made: its people and the maintainers its Bots had then. Null when the source does not say. */
    val readers: List<String>? = null,
    /** Null until someone first sets it. */
    val autoReply: TeamConversationAutoReply? = null,
    /** What this Chat narrowed each of its Bots to use here, by shared Bot id, within what the Bot published. A Bot with no entry is not narrowed. */
    val botScopes: Map<String, TeamBotScopeEntry>? = null,
    val channelDescription: String = "",
    val channelGrants: Map<String, ChannelDutyGrant> = emptyMap(),
    val channelPosting: ChannelPostingRule = ChannelPostingRule(),
    val channelMemberGenerations: Map<String, Long> = emptyMap(),
    val inviteRevision: Long = 0,
    val applicationRevision: Long = 0,
    val confirmedReadSeq: Long = 0,
) {
    fun channelGeneration(principal: String): Long =
        channelMemberGenerations[principal]?.takeIf { principal in participants && it > 0 } ?: 0L

    fun merging(old: TeamMessageConversation?): TeamMessageConversation {
        if (old == null) return this
        return copy(
            lastSeq = maxOf(old.lastSeq, lastSeq),
            lastChangeSeq = maxOf(old.lastChangeSeq, lastChangeSeq),
            lastReadSeq = maxOf(old.lastReadSeq, lastReadSeq),
            confirmedReadSeq = maxOf(old.confirmedReadSeq, confirmedReadSeq),
            lastMessage = if (lastSeq < old.lastSeq || lastChangeSeq < old.lastChangeSeq) old.lastMessage else lastMessage,
        )
    }
    fun badge(row: com.lingxi.code.inbox.InboxItem?, directory: TeamDirectoryRead?): com.lingxi.code.inbox.ConversationUnread {
        val compact = directory?.takeIf { it.supersedes(row) }
        val value = compact?.badge() ?: row?.unreadBadge ?: return com.lingxi.code.inbox.ConversationUnread(0)
        val upper = (if (compact != null) compact.sourceCursor else row?.sourceCursor) ?: return value
        return value.copy(count = com.lingxi.code.inbox.InboxReadPolicy.count(kind, value.count, confirmedReadSeq, upper))
    }

    /** The raw SharedBot ID carried by the Chat's explicit `shared_bot:` participant. */
    val sharedBotId: String? get() = sharedBotIds.firstOrNull()
    companion object {
        /**
         * One conversation document, read strictly: any field that breaks the stored contract is `INVALID_DATA`
         * and the caller stops the team's listeners (a half-parsed list is never shown). [millis] converts a
         * Firestore timestamp to epoch milliseconds, or returns null for anything that is not one.
         */
        fun fromDocument(id: String, data: Map<String, Any?>, lastReadSeq: Long, millis: (Any) -> Long?): TeamMessageConversation {
            val participants = (data["participants"] as? List<*>)?.map { it as? String ?: throw TeamMessageFailure("INVALID_DATA") } ?: throw TeamMessageFailure("INVALID_DATA")
            fun long(key: String) = (data[key] as? Number)?.toLong() ?: throw TeamMessageFailure("INVALID_DATA")
            return TeamMessageConversation(id, data["kind"] as? String ?: throw TeamMessageFailure("INVALID_DATA"), data["title"] as? String ?: throw TeamMessageFailure("INVALID_DATA"), participants,
                long("lastSeq"), long("lastChangeSeq"), lastReadSeq, participants.filter { it.startsWith("shared_bot:") }.map { it.removePrefix("shared_bot:") }, TeamsPointerParser.parseLastMessage(data.containsKey("lastMessage"), data["lastMessage"], millis),
                (data["memberUids"] as? List<*>)?.takeIf { uids -> uids.all { it is String } }?.map { it as String },
                // An unreadable setting reads as off: it must not hide the conversation.
                (data["autoReply"] as? Map<*, *>)?.let { auto ->
                    val revision = (auto["revision"] as? Number)?.toLong(); val targets = (auto["targets"] as? List<*>)?.takeIf { list -> list.all { it is String } }?.map { it as String }
                    // A setting this version cannot read is left out, and the Chat reads as if it had never been set.
                    val most = (auto["maxReplies"] as? Number)?.toDouble()?.takeIf { it == Math.rint(it) && it >= 1 && it <= TeamExecutionContract.MAX_REPLIES_LIMIT }?.toInt()
                    val mode = (auto["humanMentions"] as? String)?.takeIf { it in TeamExecutionContract.humanMentionModes }
                    if (revision != null && targets != null) TeamConversationAutoReply(revision, targets, most, mode) else null
                },
                // The same: an entry that cannot be read is no narrowing, and never a reason to hide the conversation.
                TeamBotScopeRules.decode(data["botScopes"]), data["description"] as? String ?: "",
                ChannelDutyGrant.decode(data["channelGrants"]), ChannelPostingRule.decode(data["posting"]),
                (data["channelMemberGenerations"] as? Map<*, *>).orEmpty().entries.mapNotNull { (key, value) ->
                    if (key is String) TeamsPointerParser.safeInteger(value)?.takeIf { it > 0 }?.let { key to it } else null
                }.toMap(), (data["inviteRevision"] as? Number)?.toLong() ?: 0L, (data["applicationRevision"] as? Number)?.toLong() ?: 0L)
        }
    }
}
/** One change a Bot asks to make to its list. [item] is the item as it read when the Bot asked: null for an added item, and for one that was already gone. */
internal data class TeamListApprovalChange(val op: String, val text: String? = null, val done: Boolean? = null, val item: String? = null)
/** A Bot's request to change its list: the list and exactly the changes the approval is for. */
internal data class TeamListApproval(val title: String, val changes: List<TeamListApprovalChange>) {
    companion object {
        /** Never throws: one unreadable request must not hide the conversation it is in. It is then not shown as a request. */
        fun parse(value: Any?): TeamListApproval? {
            val request = value as? JSONObject ?: return null
            val title = request.opt("title") as? String ?: return null
            val list = request.optJSONArray("changes") ?: return null
            if (list.length() == 0 && !request.optBoolean("privateReview", false)) return null
            val changes = (0 until list.length()).map { index ->
                val change = list.optJSONObject(index) ?: return null
                val op = change.opt("op") as? String
                val text = change.opt("text").takeIf { change.has("text") && !change.isNull("text") }
                val done = change.opt("done").takeIf { change.has("done") && !change.isNull("done") }
                if ((text != null && text !is String) || (done != null && done !is Boolean)) return null
                when (op) {
                    "add" -> if (text == null) return null
                    "update" -> if (text == null && done == null) return null
                    "remove" -> Unit
                    else -> return null
                }
                TeamListApprovalChange(op!!, text as String?, done as Boolean?, if (op == "add") null else change.opt("item") as? String)
            }
            return TeamListApproval(title, changes)
        }
    }
}
internal data class TeamReplyVoice(val state: String, val expiresAt: Long, val retryUntil: Long)
private val teamNoticeKinds = setOf("text", "status", "question", "task_ref", "app_ref", "visualization")

internal data class TeamMessage(val id: String, val seq: Long, val authorUid: String, val authorKind: String, val text: String,
    val changeSeq: Long, val changeId: String, val recalled: Boolean, val replyTo: String?, val editedAt: String?, val kind: String = "text",
    val sharedBotId: String? = null, val taskId: String? = null, val artifactId: String? = null, val targets: List<String> = emptyList(), val createdAt: String? = null, val taskIds: List<String> = emptyList(), val authorDisplayName: String? = null,
    /** On a Bot's question and on the answer to it: the wait they belong to. */
    val waitId: String? = null,
    /** On a Bot's request to approve a list change. */
    val approval: TeamListApproval? = null,
    /** On the requester's reply to such a request: approved or declined. */
    val decision: Boolean? = null,
    /** Files the message carries, in the order they were added. */
    val attachments: List<TeamMessageAttachment> = emptyList(),
    /** On a Bot's reply: the files of this conversation its model was given. */
    val readFiles: List<TeamReadFile> = emptyList(),
    val resourceRef: DatasetResourceRef? = null, val resourceGrant: String? = null,
    val mentionEntities: List<TeamMentionEntity> = emptyList(),
    val formats: List<TeamMessageFormat> = emptyList(),
    val visualization: TeamVisualizationReference? = null,
    val channelPost: Boolean = false, val postId: String? = null, val postReplyCount: Int? = null, val chatScheduleId: String? = null,
    val voiceReply: TeamReplyVoice? = null,
    /** Scheduled sender identity, independent of any Bot run referenced by this message. */
    val authorTaskId: String? = null) {
    /** The files to show: none on a recalled message. */
    val files: List<TeamMessageAttachment> get() = if (recalled) emptyList() else attachments
    /** The request to show under this message, if it is one a Bot made. */
    val approvalRequest: TeamListApproval? get() = approval.takeIf { authorKind != "user" && !recalled && waitId != null }
    /** A hosted service has no Team task list. In a Team only a matching run can own a Bot notice. */
    fun notificationObservationId(viewerUid: String, teamTaskNotices: Set<String>? = null): String? {
        if (recalled) return null
        return when (authorKind) {
            "user" -> id.takeIf { authorUid != viewerUid && (teamTaskNotices == null || kind in teamNoticeKinds) }
            "shared_bot" -> id.takeIf { teamTaskNotices?.contains(id) ?: (taskId != null) }
            else -> null
        }
    }
    val createdAtMs: Long? = TeamsStreamLogic.parseInstantMs(createdAt)
    companion object { fun parse(v: JSONObject): TeamMessage {
        val author = v.getJSONObject("author"); val authorKind = author.getString("kind")
        if (authorKind == "task" && listOf("taskId", "logicalRun", "displayName").any { author.optString(it).isBlank() }) throw TeamMessageFailure("INVALID_DATA")
        if (authorKind !in setOf("user", "shared_bot", "task")) throw TeamMessageFailure("INVALID_DATA")
        return TeamMessage(v.getString("id"), v.getLong("seq"), if (authorKind == "user") author.getString("uid") else "", authorKind,
            v.getString("text"), v.getLong("changeSeq"), v.getString("changeId"), v.optBoolean("recalled"), v.stringOrNull("replyTo"),
            v.stringOrNull("editedAt"), v.getString("kind"), if (authorKind == "shared_bot") author.getString("sharedBotId") else null,
            v.stringOrNull("taskId"), v.stringOrNull("artifactId"), v.optJSONArray("targets")?.strings() ?: emptyList(), v.stringOrNull("createdAt"), v.optJSONArray("taskIds")?.strings() ?: emptyList(), author.stringOrNull("displayName"), v.stringOrNull("waitId"),
            TeamListApproval.parse(v.opt("approval")), when (v.opt("decision")) { "approve" -> true; "deny" -> false; else -> null },
            if (v.has("attachments") && !v.isNull("attachments") && !(authorKind == "shared_bot" && v.optBoolean("restrictedReply")))
                TeamMessageAttachment.list(v.optJSONArray("attachments") ?: throw TeamMessageFailure("INVALID_DATA")) else emptyList(),
            TeamReadFile.list(v.optJSONArray("readFiles")),
            if (v.isNull("resourceRef")) null else DatasetResourceRef.parse(v.getJSONObject("resourceRef")) ?: throw TeamMessageFailure("INVALID_DATA"),
            v.stringOrNull("resourceGrant"), TeamMentionEntity.parse(v.optJSONArray("mentionEntities"), v.getString("text")),
            TeamMessageFormat.parse(v.optJSONArray("formats"), v.getString("text")),
            if (v.optString("kind") == "visualization" && !v.optBoolean("recalled"))
                TeamVisualizationReference.parse(v.optJSONObject("visualization"), v.getString("id")) else null,
            v.optBoolean("channelPost"), v.stringOrNull("postId"),
            v.optJSONObject("postStats")?.optInt("replies"),
            (v.opt("chatScheduleId") as? String)?.takeIf { authorKind == "shared_bot" && !v.optBoolean("recalled") &&
                Regex("^[A-Za-z0-9_-]{8,64}$").matches(it) },
            v.optJSONObject("voiceReply")?.takeIf { authorKind == "shared_bot" && !v.optBoolean("recalled") &&
                !v.optBoolean("restrictedReply") && !v.stringOrNull("taskId").isNullOrBlank() }
                ?.let { TeamReplyVoice(it.optString("state"), it.optLong("expiresAt"), it.optLong("retryUntil")) },
            authorTaskId = if (authorKind == "task") author.getString("taskId") else null)
    } }
}
internal fun mergeTeamHistory(first: List<TeamMessage>, second: List<TeamMessage>): List<TeamMessage> =
    (first + second).groupingBy { it.id }.reduce { _, previous, next ->
        if (next.changeSeq >= previous.changeSeq) next else previous
    }.values.sortedBy { it.seq }

internal fun TeamMessageConversation.canSendInChannel(uid: String, reply: Boolean): Boolean {
    if (kind != "channel") return true
    val principal = "user:$uid"
    if (principal !in participants) return false
    val poster = channelPosting.senders == "all" || principal in channelPosting.selected
    return if (reply) channelPosting.replies == "all" || channelPosting.replies == "authors" && poster else poster
}

internal fun TeamMessageConversation.canReplyTo(uid: String, message: TeamMessage): Boolean {
    if (message.recalled) return false
    if (kind != "channel") return true
    val post = message.channelPost || message.postId != null
    return post == (channelPosting.mode == "posts") && canSendInChannel(uid, reply = post)
}

internal data class TeamPostPage(val root: TeamMessage, val replies: List<TeamMessage>, val next: Long?)
internal data class TeamMessageThread(val messages: List<TeamMessage> = emptyList(), val hasEarlier: Boolean = false, val hasLater: Boolean = false)
internal data class TeamMessageCache(val uid: String, val teamId: String, val generation: Long,
    val conversations: List<TeamMessageConversation> = emptyList(), val threads: Map<String, TeamMessageThread> = emptyMap(), val outbox: List<JSONObject> = emptyList(), val creation: JSONObject? = null, val commands: List<JSONObject> = emptyList()) {
    fun hasPendingDelivery(): Boolean = creation?.has("error") == false || outbox.any { !it.has("error") } || commands.any { !it.has("error") }
    fun json(): JSONObject {
        return JSONObject().put("version", 1).put("uid", uid).put("teamId", teamId).put("generation", generation).put("outbox", JSONArray(outbox)).put("creation", creation).put("commands", JSONArray(commands))
    }
    companion object {
        fun parse(v: JSONObject): TeamMessageCache {
            require(v.getInt("version") == 1)
            return TeamMessageCache(v.getString("uid"), v.getString("teamId"), v.getLong("generation"), outbox = v.getJSONArray("outbox").objects(), creation = v.optJSONObject("creation"), commands = v.getJSONArray("commands").objects())
        }
    }
}
internal class TeamMessageFailure(val code: String, val status: Int? = null, val retryAfterMs: Long? = null) : Exception(code)
internal fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
internal fun JSONArray.strings() = (0 until length()).map { getString(it) }
internal fun JSONObject.stringOrNull(key: String) = if (isNull(key)) null else getString(key)

/** Atomic, app-private HTTP command journal. Message bodies are cached by Firestore. */
internal class TeamCommandStorage(private val directory: File) {
    data class PendingScope(val teamId: String, val generation: Long)

    data class Scan(val pending: List<PendingScope>, val failed: List<File>?)

    fun pendingScopes(uid: String): List<PendingScope> = scanPending(uid).pending

    /** A null failure list means even listing the directory failed. Retry that listing,
     * or only the individual journals which failed to read or migrate. */
    fun scanPending(uid: String, retry: List<File>? = null): Scan = synchronized(lock) {
        val files = retry ?: when {
            Files.notExists(directory.toPath()) -> emptyList()
            else -> directory.listFiles { file -> file.extension == "json" }?.toList()
                ?: return@synchronized Scan(emptyList(), null)
        }
        val failed = mutableListOf<File>()
        val pending = files.mapNotNull { saved ->
            try {
                if (Files.notExists(saved.toPath())) return@mapNotNull null
                val row = JSONObject(saved.readText())
                if (row.optString("uid") != uid) return@mapNotNull null
                val cache = TeamMessageCache.parse(row)
                if (cache.generation <= 0 || saved != file(uid, cache.teamId, cache.generation)) return@mapNotNull null
                if (row.keys().asSequence().any { it !in journalFields }) write(saved, cache)
                if (cache.hasPendingDelivery()) PendingScope(cache.teamId, cache.generation) else null
            } catch (_: java.io.IOException) {
                failed += saved
                null
            } catch (_: org.json.JSONException) { null } catch (_: IllegalArgumentException) { null }
        }
        Scan(pending, failed)
    }

    // All journal instances in the process use the same lock and atomic writer.
    val revision: Long get() = version

    private fun file(uid: String, teamId: String, generation: Long): File {
        check(directory.isDirectory || directory.mkdirs())
        val key = JSONArray(listOf(uid, teamId, generation.toString())).toString()
        val hash = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
        return File(directory, "$hash.json")
    }
    fun load(uid: String, teamId: String, generation: Long): TeamMessageCache = synchronized(lock) {
        val file = file(uid, teamId, generation)
        val source = if (file.exists()) JSONObject(file.readText()) else null
        val value = source?.let(TeamMessageCache::parse) ?: TeamMessageCache(uid, teamId, generation)
        check(value.uid == uid && value.teamId == teamId && value.generation == generation)
        if (source != null && source.keys().asSequence().any { it !in journalFields }) write(file, value)
        value
    }
    fun update(uid: String, teamId: String, generation: Long, conversation: String? = null,
               originals: List<TeamDraftFile> = emptyList(), reduce: (TeamMessageCache) -> TeamMessageCache): TeamMessageCache = synchronized(lock) {
        val file = file(uid, teamId, generation)
        val old = load(uid, teamId, generation)
        val next = reduce(old)
        check(next.uid == uid && next.teamId == teamId && next.generation == generation)
        if (next === old || next == old) return@synchronized old
        // Install recovery bytes before publishing the journal. A crash between the two leaves only an orphan.
        val installed = mutableListOf<File>()
        try {
            if (originals.isNotEmpty()) {
                val key = "$uid:$teamId:$generation:${requireNotNull(conversation)}"
                val ids = next.attachmentIds() - old.attachmentIds()
                for (draft in originals) {
                    require(draft.uploadId in ids)
                    val bytes = draft.source?.read(key, draft.uploadId, draft.byteLength) ?: throw TeamMessageFailure("UPLOAD_EXPIRED")
                    installed += saveDraftFile(uid, teamId, generation, draft.uploadId, bytes)
                }
            }
            write(file, next)
        } catch (error: Exception) {
            installed.forEach { it.delete() }
            throw error
        }
        next
    }

    private fun TeamMessageCache.attachmentIds() = outbox.flatMap {
        outboxPayload(it).optJSONArray("attachments")?.strings().orEmpty()
    }.toSet()

    /** App startup and journal changes share this lock. An unreadable journal cannot prove a file is orphaned. */
    fun pruneDraftFiles() = synchronized(lock) {
        for (scope in File(directory, "draft-files").listFiles().orEmpty()) {
            if (!scope.isDirectory) continue
            val journal = File(directory, "${scope.name}.json")
            val refs = try {
                if (journal.exists()) TeamMessageCache.parse(JSONObject(journal.readText())).attachmentIds() else emptySet()
            } catch (_: Exception) { continue }
            for (file in scope.listFiles().orEmpty()) if (file.isFile && file.name !in refs) file.delete()
        }
    }
    private fun draftDirectory(uid: String, teamId: String, generation: Long) =
        File(File(directory, "draft-files"), file(uid, teamId, generation).nameWithoutExtension)

    private fun draftFile(uid: String, teamId: String, generation: Long, uploadId: String): File {
        require(uploadId.matches(Regex("^[A-Za-z0-9_-]{8,64}$")))
        return File(draftDirectory(uid, teamId, generation), uploadId)
    }

    private fun saveDraftFile(uid: String, teamId: String, generation: Long, uploadId: String, bytes: ByteArray): File {
        require(bytes.size in 1..TeamAttachments.FILE_BYTES)
        val target = draftFile(uid, teamId, generation, uploadId)
        check(!target.exists())
        val parent = requireNotNull(target.parentFile)
        check(parent.isDirectory || parent.mkdirs())
        val scratch = File.createTempFile(uploadId, ".tmp", parent)
        try {
            FileOutputStream(scratch).use { stream -> stream.write(bytes); stream.fd.sync() }
            Files.move(scratch.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE)
        } finally { scratch.delete() }
        return target
    }

    fun loadDraftFile(uid: String, teamId: String, generation: Long, uploadId: String, byteLength: Int): ByteArray = synchronized(lock) {
        val file = draftFile(uid, teamId, generation, uploadId)
        if (byteLength !in 1..TeamAttachments.FILE_BYTES || file.length() != byteLength.toLong()) throw TeamMessageFailure("UPLOAD_FAILED")
        file.readBytes()
    }

    fun removeDraftFiles(uid: String, teamId: String, generation: Long, ids: List<String>) = synchronized(lock) {
        ids.forEach { draftFile(uid, teamId, generation, it).delete() }
    }

    fun clearDraftFiles(uid: String, teamId: String, generation: Long) = synchronized(lock) {
        draftDirectory(uid, teamId, generation).deleteRecursively()
    }

    private fun write(file: File, next: TeamMessageCache) {
        val raw = next.json()
        val scratch = File.createTempFile(file.nameWithoutExtension, ".tmp", directory)
        try {
            FileOutputStream(scratch).use { stream -> stream.write(raw.toString().toByteArray(Charsets.UTF_8)); stream.fd.sync() }
            Files.move(scratch.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            version++
        } finally { if (scratch.exists()) scratch.delete() }
    }
    companion object {
        private val lock = Any()
        @Volatile private var version = 0L
        private val journalFields = setOf("version", "uid", "teamId", "generation", "outbox", "creation", "commands")
    }
}
