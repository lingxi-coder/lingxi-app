package com.lingxi.code.bots

import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.teams.TeamAttachments
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.teams.objects
import com.lingxi.code.teams.strings
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal fun teamDigest(text: String) = TeamAttachments.sha256Hex(text.toByteArray(Charsets.UTF_8))

internal fun teamDefinitionDigest(model: String, personaDigest: String, profileRevision: Long) =
    teamDigest(JSONArray().put(model).put(personaDigest).put(profileRevision).toString())

internal fun qualifiedTeamModel(model: String): Boolean =
    model.substringBefore('/').isNotBlank() && model.substringAfter('/', "").isNotBlank()

/** Local text belongs to the installer's personal Bot. A team publication
 * currently grants only the role, so it cannot satisfy a required resource. */
internal val PersonalBotProfile.missingTeamResources: List<String>
    get() = market?.resources.orEmpty().filter { it.required }.map { it.id }

internal data class PersonalTeamBinding(
    val uid: String, val teamId: String, val generation: Long, val sharedBotId: String,
    val projectId: String, val hostId: String, val deploymentId: String, val accountEpoch: Long,
    val revision: Long, val profileRevision: Long, val model: String, val persona: String,
    val grantId: String, val definitionDigest: String, val acceptDelegation: String,
    val acceptFrom: List<String>, val delegateTo: List<String>, val audience: List<TeamMemberRef>? = null,
    val resourceId: String = "", val resourceRevision: Long = 1,
    val durableWait: Boolean = false,
) {
    val personaDigest: String get() = teamDigest(persona)

    fun matches(team: TeamSummary, ownerUid: String, instanceId: String) =
        teamId == team.id && generation == team.generation && uid == ownerUid && projectId == instanceId
}

internal data class PersonalTeamDraft(
    val role: String = "",
    val allMembers: Boolean = false,
    val members: Set<TeamMemberRef> = emptySet(),
    val accept: String = "none",
    val from: Set<String> = emptySet(),
    val to: Set<String> = emptySet(),
    val daily: String = "10",
    val teamQuota: String = "100",
    val memberQuota: String = "20",
    val botQuota: String = "100",
) {
    /** Invalid or obsolete selections cannot broaden the audience or silently remove another grant. */
    fun valid(roster: Set<TeamMemberRef>, peers: Set<String>): Boolean =
        role.isNotBlank() && '\u0000' !in role && role.length <= 12000 &&
            (allMembers || members.size in 1..200 && roster.containsAll(members)) &&
            (accept == "none" || accept == "team_bots" ||
                accept == "listed" && from.size in 1..20 && peers.containsAll(from)) &&
            to.size <= 20 && peers.containsAll(to) &&
            listOfNotNull(teamQuota, memberQuota, botQuota, daily.takeIf { to.isNotEmpty() })
                .all { (it.toIntOrNull() ?: 0) in 1..10000 }
}

private fun TeamMemberRef.json() = JSONObject().put("uid", uid).put("generation", generation)

internal fun teamCommand(teamId: String, generation: Long, action: String, payload: JSONObject,
                         commandId: String = UUID.randomUUID().toString()): JSONObject =
    JSONObject().put("schemaVersion", 1).put("teamId", teamId).put("generation", generation)
        .put("commandId", commandId).put("action", action).put("payload", payload)

internal fun TeamBotCard.ownedBy(uid: String, generation: Long, projectId: String) =
    maintainer == TeamMemberRef(uid, generation) && instanceId == projectId && state in setOf("published", "paused")

/** The private role is authored explicitly for this team. Neither the personal Bot persona nor
 * the role text, model route, credentials, project files or skills appear on the wire. */
internal class PersonalTeamPublication private constructor(val record: JSONObject) {
    val command: JSONObject = record.getJSONObject("command")
    private val payload = command.getJSONObject("payload")
    private val deployment = payload.getJSONObject("deployment")
    private val owner = TeamMemberRef.parse(deployment.getJSONObject("owner"))
    private val input = payload.getJSONArray("inputs").objects().single()
    private val policy = payload.getJSONObject("usePolicy")
    private val sharedId = payload.getString("sharedBotId")
    private val version = payload.getLong("expectedRevision") + 1
    private val resource = input.getString("resourceId")
    val binding = PersonalTeamBinding(
        uid = owner.uid, teamId = command.getString("teamId"), generation = owner.generation,
        sharedBotId = sharedId, projectId = deployment.getString("instanceId"),
        hostId = deployment.getString("hostId"), deploymentId = deployment.getString("deploymentId"),
        accountEpoch = deployment.getLong("accountEpoch"), revision = version,
        profileRevision = record.getLong("profileRevision"), model = record.getString("model"),
        persona = record.getString("role"),
        grantId = teamDigest(JSONArray().put(sharedId).put(version).put(resource).toString()),
        definitionDigest = deployment.getString("definitionDigest"),
        acceptDelegation = payload.optString("acceptDelegation", "none"),
        acceptFrom = payload.optJSONArray("acceptFrom")?.strings().orEmpty(),
        delegateTo = payload.optJSONArray("delegateTo")?.strings().orEmpty(),
        audience = when (policy.getString("mode")) {
            "all" -> null
            "listed" -> policy.getJSONArray("members").objects().map(TeamMemberRef::parse)
            else -> error("Invalid team audience")
        },
        resourceId = resource, resourceRevision = input.getLong("revision"),
        durableWait = deployment.getJSONObject("capabilities").getBoolean("durableWait"),
    )
    val state = record.getString("state")
    init {
        require(state in setOf("pending", "published", "paused"))
        require(command.getString("action") == "publishSharedBot" && command.getLong("generation") == owner.generation)
        require(deployment.getString("sharedBotId") == sharedId && deployment.getLong("revision") == version)
        require(input.getString("kind") == "persona" && qualifiedTeamModel(binding.model) && binding.persona.isNotBlank())
        require(binding.profileRevision > 0 && input.getString("digest") == binding.personaDigest)
        require(binding.definitionDigest == teamDefinitionDigest(binding.model, binding.personaDigest, binding.profileRevision))
    }

    fun verifyReceipt(reply: JSONObject) {
        check(reply.getString("sharedBotId") == sharedId && reply.getLong("revision") == version &&
            reply.getJSONArray("grantIds").strings() == listOf(binding.grantId)) { "Invalid publication receipt" }
    }

    fun draft(): PersonalTeamDraft {
        val quotas = payload.getJSONObject("quotas")
        return PersonalTeamDraft(
            role = binding.persona, allMembers = binding.audience == null, members = binding.audience.orEmpty().toSet(),
            accept = binding.acceptDelegation, from = binding.acceptFrom.toSet(), to = binding.delegateTo.toSet(),
            daily = payload.optJSONObject("delegation")?.getInt("daily")?.toString() ?: "10",
            teamQuota = quotas.getInt("team").toString(), memberQuota = quotas.getInt("member").toString(),
            botQuota = quotas.getInt("bot").toString(),
        )
    }

    fun withState(state: String) = PersonalTeamPublication(JSONObject(record.toString()).put("state", state).also {
        if (state != "published") it.remove("backgroundGrant")
    })

    fun withBackgroundGrant(grant: String?) =
        PersonalTeamPublication(JSONObject(record.toString()).put("backgroundGrant", grant))

    companion object {
        fun decode(record: JSONObject) = PersonalTeamPublication(record)

        fun prepare(
            bot: PersonalBotRow, team: TeamSummary, ownerUid: String, hostId: String,
            draft: PersonalTeamDraft, roster: Set<TeamMemberRef>, peers: Set<String>,
            previous: PersonalTeamBinding?, current: TeamBotCard?, sharedBotId: String,
        ): PersonalTeamPublication {
            require(qualifiedTeamModel(bot.profile.model) && bot.profile == bot.record.personalBot)
            require(bot.profile.missingTeamResources.isEmpty())
            require(draft.valid(roster, peers - sharedBotId))
            if (current != null) {
                require(current.sharedBotId == sharedBotId && current.ownedBy(ownerUid, team.generation, bot.record.id))
                require(previous != null && previous.sharedBotId == sharedBotId &&
                    previous.matches(team, ownerUid, bot.record.id) &&
                    previous.revision + (if (current.state == "paused") 1 else 0) == current.revision)
            } else require(previous == null)
            val revision = (current?.revision ?: 0L) + 1
            val digest = teamDigest(draft.role)
            val resourceRevision = previous?.let { it.resourceRevision + if (it.personaDigest == digest) 0 else 1 } ?: 1L
            val input = JSONObject().put("kind", "persona").put("resourceId", previous?.resourceId ?: UUID.randomUUID().toString())
                .put("revision", resourceRevision).put("digest", digest).put("sourceAudience", JSONObject().put("mode", "team"))
            val capabilities = JSONObject().put("durableWait", true).put("writeOperations", false).put("delegation", true)
            val deployment = JSONObject().put("deploymentId", UUID.randomUUID().toString()).put("sharedBotId", sharedBotId)
                .put("revision", revision).put("hostId", hostId).put("owner", TeamMemberRef(ownerUid, team.generation).json())
                .put("instanceId", bot.record.id).put("definitionDigest", teamDefinitionDigest(bot.profile.model, digest, bot.profile.revision))
                .put("capabilitySnapshotDigest", teamDigest(capabilities.toString())).put("executionVersion", 2)
                .put("capabilities", capabilities).put("accountEpoch", (previous?.accountEpoch ?: 0L) + 1).put("enabled", true)
            val audience = if (draft.allMembers) JSONObject().put("mode", "all") else JSONObject()
                .put("mode", "listed").put("members", JSONArray(draft.members.sortedBy { it.uid }.map { it.json() }))
            val payload = JSONObject().put("sharedBotId", sharedBotId).put("expectedRevision", revision - 1)
                .put("name", bot.record.name).put("description", bot.profile.description)
                .put("deployment", deployment).put("usePolicy", audience).put("inputs", JSONArray().put(input))
                .put("quotas", JSONObject().put("team", draft.teamQuota.toInt()).put("member", draft.memberQuota.toInt())
                    .put("bot", draft.botQuota.toInt()))
                .put("acceptDelegation", draft.accept)
            if (draft.accept == "listed") payload.put("acceptFrom", JSONArray(draft.from.sorted()))
            if (draft.to.isNotEmpty()) payload.put("delegateTo", JSONArray(draft.to.sorted()))
                .put("delegation", JSONObject().put("daily", draft.daily.toInt()))
            return PersonalTeamPublication(JSONObject().put("state", "pending")
                .put("profileRevision", bot.profile.revision).put("model", bot.profile.model).put("role", draft.role)
                .put("command", teamCommand(team.id, team.generation, "publishSharedBot", payload)))
        }
    }
}
