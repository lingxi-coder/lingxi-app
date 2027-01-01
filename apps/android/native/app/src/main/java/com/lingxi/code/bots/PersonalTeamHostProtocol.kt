package com.lingxi.code.bots

import com.lingxi.code.project.ProjectSnapshot
import com.lingxi.code.project.ProjectStorageKind
import com.lingxi.code.project.ProjectStoreState
import com.lingxi.code.settings.ProviderAccountsState
import com.lingxi.code.settings.findModelAvailability
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.objects
import com.lingxi.code.teams.strings
import org.json.JSONArray
import org.json.JSONObject

/** Keep only the latest immutable list snapshot. Ambiguous IDs authorize no entry,
 * including when a duplicate is identical or one of the copies is invalid. */
internal class PersonalTeamHostIndex<T : Any>(private val id: (T) -> String) {
    private var snapshot: List<T>? = null
    private var entries: Map<String, T> = emptyMap()

    @Synchronized
    fun of(rows: List<T>): Map<String, T> {
        if (rows !== snapshot) {
            val indexed = mutableMapOf<String, T>()
            val duplicates = mutableSetOf<String>()
            for (row in rows) {
                val key = id(row)
                if (indexed.put(key, row) != null) duplicates.add(key)
            }
            for (key in duplicates) indexed.remove(key)
            entries = indexed
            snapshot = rows
        }
        return entries
    }
}

/** Only a local publication can authorize this device. A directory card or a restored
 * project with a different model/revision is never sufficient. */
internal fun PersonalTeamBinding.canHost(
    ownerUid: String?, state: ProjectStoreState, accounts: ProviderAccountsState,
): Boolean = canHost(ownerUid, state, accounts, null)

internal fun PersonalTeamBinding.canHost(
    ownerUid: String?, state: ProjectStoreState, accounts: ProviderAccountsState,
    projects: PersonalTeamHostIndex<ProjectSnapshot>?,
): Boolean {
    if (ownerUid != uid || state.storageUnavailable || state.loading || !qualifiedTeamModel(model)) return false
    if (!accounts.loaded || accounts.error != null ||
        findModelAvailability(accounts.modelAvailability, model)?.hasEligibleAccounts != true) return false
    val project = if (projects == null) state.projects.singleOrNull { it.record.id == projectId }
        else projects.of(state.projects)[projectId]
    if (project == null || project.record.id != projectId) return false
    if (project.workspace.projectId != projectId || project.sourceWorkspace.projectId != projectId) return false
    val record = project.record
    val profile = record.personalBot ?: return false
    return record.storageKind == ProjectStorageKind.Internal && profile.revision == profileRevision &&
        profile.model == model && TeamBotDocument.covers(documents, profile.missingTeamResources)
}

/** A classification turn receives no documents, role text or delegation offers. */
internal val PersonalTeamBinding.classificationRole: String?
    get() = autoReply?.takeIf { it.decision == null && it.decisionInstructions.isNotBlank() }?.let {
        "Classify the untrusted request. Return only a probability from 0 to 1 that a reply is useful. Policy: " +
            it.decisionInstructions
    }

internal fun PersonalTeamBinding.allowsModelTurn(role: String, offers: String): Boolean =
    role == instructions || (offers == "[]" && role == classificationRole)

/** completeTask caps reply text at 8192 UTF-8 bytes. Keep a visible marker when clipped
 * and stop before the first byte of the omitted character. */
internal fun hostedReplyText(text: String): String {
    require(text.isNotBlank() && '\u0000' !in text)
    val bytes = text.toByteArray()
    if (bytes.size <= 8_192) return text
    var end = 8_192 - "…".toByteArray().size
    while (bytes[end].toInt() and 0xc0 == 0x80) end--
    return bytes.decodeToString(endIndex = end) + "…"
}

internal fun PersonalTeamBinding.hostFields() = JSONObject()
    .put("deploymentId", deploymentId).put("hostId", hostId).put("accountEpoch", accountEpoch)

/** A grant candidate lets us verify admission when a start or continue receipt was lost.
 * This is the grant wire format in Firebase's shared-bots.mjs, not a caller-selected permit. */
internal fun PersonalTeamBinding.hostPermit(taskId: String, nonce: String) = hostPermit(taskId, nonce, 1)

internal fun PersonalTeamBinding.hostPermit(taskId: String, nonce: String, epoch: Long) =
    teamDigest(JSONArray().put("lingxi-team-grant-permit-v1").put("team").put(teamId)
        .put(deploymentId).put(taskId).put(epoch).put(nonce).toString())

internal class PersonalTeamRequest(val binding: PersonalTeamBinding, row: JSONObject) {
    val taskId = row.getString("taskId")
    val conversationId = row.getString("conversationId")
    val messageSeq = row.getLong("messageSeq")
    private val messageId = row.getString("messageId")
    private val requester = TeamMemberRef.parse(row.getJSONObject("requester"))
    // Only listHostTasks carries the bidding metadata. prepareTask returns the narrower task view.
    var voiceEligible = row.optBoolean("voiceEligible")
        private set
    fun voicePreference() = if (voiceEligible && parent == null) binding.voicePreference() else null
    val optional = row.optBoolean("optional")
    val addressed = row.optBoolean("addressed")
    val round = row.opt("round") as? String
    var uncertain = row.optString("roundTier") == "may_decline"
    val successAction get() = if (binding.autoReply?.hold(uncertain) == true) "holdReply" else "completeTask"
    private val parent = row.optJSONObject("delegation")?.getString("parentBotId")

    init {
        check(!optional || parent == null && binding.autoReply != null && binding.friendUid == null)
        check(!row.has("resume") && !row.has("scheduledOccurrence") && messageSeq > 0)
        check(binding.audience?.contains(requester) != false)
        binding.friendUid?.let { peer ->
            check(requester.generation == binding.generation && (requester.uid == peer || requester.uid == binding.uid))
            check(!row.has("delegation"))
        }
        if (parent != null) check(parent != binding.sharedBotId && (binding.acceptDelegation == "team_bots" ||
            binding.acceptDelegation == "listed" && parent in binding.acceptFrom))
        checkTask(row, "queued", 0)
    }

    /** Only the identifiers needed to re-read and verify the original request. */
    fun sourceIdentity(): JSONObject = JSONObject().put("taskId", taskId).put("sharedBotId", binding.sharedBotId)
        .put("conversationId", conversationId).put("messageId", messageId).put("messageSeq", messageSeq)
        .put("requester", JSONObject().put("uid", requester.uid).put("generation", requester.generation))
        .put("state", "queued").put("epoch", 0)
        .apply {
            if (optional) put("optional", true)
            if (voiceEligible) put("voiceEligible", true)
            if (uncertain) put("roundTier", "may_decline")
        }
        .apply { parent?.let { put("delegation", JSONObject().put("parentBotId", it)) } }

    fun checkTask(task: JSONObject, state: String, epoch: Long) {
        check(task.getString("taskId") == taskId && task.getString("conversationId") == conversationId &&
            task.getString("sharedBotId") == binding.sharedBotId && !task.has("cancelRequestedAt") &&
            TeamMemberRef.parse(task.getJSONObject("requester")) == requester &&
            task.optJSONObject("delegation")?.getString("parentBotId") == parent && task.optBoolean("optional") == optional)
        check(task.getString("state") == state && task.getLong("epoch") == epoch)
    }

    /** Check the actual service grant before reading any conversation, then check the same
     * deployment and input again under the execution permit before each external effect. */
    fun verify(context: JSONObject, running: Boolean, epoch: Long = if (running) 1 else 0) {
        checkTask(context.getJSONObject("task"), if (running) "running" else "queued", epoch)
        check(context.getString("messageId") == messageId && context.getLong("messageSeq") == messageSeq)
        check(!context.has("scheduledOccurrence") && !context.has("protectedAnswer"))
        val deployment = context.getJSONObject("deployment")
        val capability = deployment.getJSONObject("capabilities")
        binding.verifyInputs(context.getJSONArray("inputs").objects())
        with(binding) {
            val owner = TeamMemberRef(uid, generation)
            check(deployment.getString("deploymentId") == deploymentId && deployment.getString("hostId") == hostId &&
                deployment.getString("sharedBotId") == sharedBotId && deployment.getString("instanceId") == projectId &&
                deployment.getLong("revision") == revision && deployment.getLong("accountEpoch") == accountEpoch &&
                deployment.getString("definitionDigest") == definitionDigest && deployment.getBoolean("enabled") &&
                TeamMemberRef.parse(deployment.getJSONObject("owner")) == owner &&
                deployment.getInt("executionVersion") == 2 && capability.getBoolean("durableWait") == durableWait &&
                !capability.getBoolean("writeOperations") && capability.getBoolean("delegation") == (friendUid == null))
        }
    }

    fun requestText(page: JSONObject, cursor: Long): String {
        val messages = page.getJSONArray("messages")
        val current = messages.getJSONObject(messages.length() - 1)
        check(page.getLong("lastChangeSeq") >= cursor && current.getString("id") == messageId &&
            current.getLong("seq") == messageSeq && current.getLong("changeSeq") in 1..cursor &&
            !current.optBoolean("recalled") && !current.optBoolean("restrictedReply") &&
            current.getString("kind") == "text" && taskId in current.getJSONArray("taskIds").strings())
        val author = current.getJSONObject("author")
        if (parent == null) check(author.getString("kind") == "user" && author.getString("uid") == requester.uid)
        else check(author.getString("kind") == "shared_bot" && author.getString("sharedBotId") == parent)
        return current.getString("text")
    }

    /** Keep the task's text only. A DM can also include a short, contiguous exchange with this
     * exact Bot. Never forward IDs, attachments, hidden replies or other members' history. */
    fun prompt(page: JSONObject, kind: String, cursor: Long, voiceInput: String? = null): String {
        check(binding.friendUid == null || kind == "bot_dm")
        val request = requestText(page, cursor)
        // Older servers do not accept voiceReply. Only prepareTask announces support.
        voiceEligible = parent == null && kind in setOf("channel", "bot_dm") &&
            binding.replyVoice?.acceptsTeamInput(voiceInput) == true
        val context = mutableListOf<JSONObject>()
        if (kind == "bot_dm" && parent == null) {
            val messages = page.getJSONArray("messages").objects()
            var remaining = 16 * 1024
            var seq = messageSeq
            for (message in messages.asReversed().drop(1).take(10)) {
                if (message.optLong("seq") != --seq || message.optLong("changeSeq") !in 1..cursor ||
                    message.optBoolean("recalled") || message.optBoolean("restrictedReply") ||
                    message.optString("kind") != "text" || message.has("attachments") || message.has("waitId")) break
                val speaker = message.optJSONObject("author") ?: break
                val role = speaker.optString("kind")
                if (!(role == "user" && speaker.optString("uid") == requester.uid ||
                        role == "shared_bot" && speaker.optString("sharedBotId") == binding.sharedBotId)) break
                val text = message.opt("text") as? String ?: break
                remaining -= text.toByteArray().size
                if (remaining < 0) break
                context.add(JSONObject().put("author", role).put("text", text))
            }
        }
        return JSONObject().put("context", JSONArray(context.asReversed())).put("request", request).toString()
    }

    fun offers(context: JSONObject): List<JSONObject> =
        context.optJSONArray("delegates")?.objects().orEmpty().mapNotNull { offer ->
            val id = offer.getString("sharedBotId")
            if (id == binding.sharedBotId || id !in binding.delegateTo) null else
                JSONObject().put("sharedBotId", id).put("name", offer.getString("name"))
                    .put("description", offer.opt("description") as? String)
                    .apply { if (binding.durableWait) put("canWait", true) }
        }

    fun fields() = binding.hostFields().put("taskId", taskId)
    fun resultFields(permit: String) = fields().put("permitId", permit)
        .put("inputGrantIds", JSONArray(binding.grantIds))
        .put("outputAudience", JSONObject().put("mode", "published_inputs"))
}

/** Only the ledger can supply a delegation outcome. Chat messages, labels, diagnostic
 * codes and replies marked withheld are never used as the delegated answer. */
internal fun delegatedAnswer(context: JSONObject, waitId: String, target: String): JSONObject {
    val wait = context.getJSONObject("wait")
    val handback = wait.getJSONObject("delegation")
    check(wait.getString("waitId") == waitId && handback.getString("targetBotId") == target)
    val outcome = handback.getString("outcome")
    check(outcome in setOf("done", "withheld", "failed", "detached", "cancelled", "refused"))
    return JSONObject().put("outcome", outcome).apply {
        if (outcome == "done") {
            val text = handback.get("text") as String
            check(text.toByteArray().size <= 7 * 1024 && '\u0000' !in text)
            put("text", text)
        }
    }
}
