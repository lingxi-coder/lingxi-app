package com.lingxi.code.bots

import android.content.Context
import com.lingxi.code.project.DefaultProjectAtomicWriter
import com.lingxi.code.teams.TeamBotCard
import com.lingxi.code.teams.TeamMember
import com.lingxi.code.teams.TeamMemberRef
import com.lingxi.code.teams.TeamSummary
import com.lingxi.code.teams.objects
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** The approved role and publication receipt stay in app-private, non-backed-up storage.
 * Each deployment gets its own random host identity and lease. A staged command can never run. */
internal class PersonalTeamBindings internal constructor(private val file: File) {
    private val mutex = Mutex()
    private val mutable = MutableStateFlow<List<PersonalTeamBinding>>(emptyList())
    val bindings = mutable.asStateFlow()
    private val grants = MutableStateFlow<Map<String, String>>(emptyMap())
    val backgroundGrants = grants.asStateFlow()
    private var cached: List<PersonalTeamPublication>? = null

    private fun decode(text: String): List<PersonalTeamPublication> {
        val json = JSONObject(text)
        require(json.getInt("version") == 1)
        return json.getJSONArray("publications").objects().map(PersonalTeamPublication::decode)
    }

    private fun observe(entries: List<PersonalTeamPublication>) {
        cached = entries
        val confirmed = entries.filter { it.state == "published" }
        grants.value = confirmed.mapNotNull { entry ->
            val grant = entry.record.opt("backgroundGrant") as? String ?: return@mapNotNull null
            entry.binding.deploymentId to grant
        }.toMap()
        mutable.value = confirmed.map { it.binding }
        file.parentFile?.let { PersonalTeamCheckpoints.pruneRetired(it, mutable.value) }
    }

    private suspend fun <T> locked(read: (List<PersonalTeamPublication>) -> T): T = withContext(Dispatchers.IO) {
        mutex.withLock {
            val entries = cached ?: (if (file.exists()) decode(file.readText()) else emptyList()).also(::observe)
            read(entries)
        }
    }

    private fun save(entries: List<PersonalTeamPublication>) {
        val json = JSONObject().put("version", 1).put("publications", JSONArray(entries.map { it.record }))
        DefaultProjectAtomicWriter().write(file, json.toString()) { decode(it) }
        observe(entries)
    }

    suspend fun load() = locked { Unit }

    suspend fun local(uid: String, team: TeamSummary, projectId: String) = locked { rows ->
        rows.filter { it.binding.matches(team, uid, projectId) }
    }

    /** Approval belongs to one confirmed deployment. Re-publishing always requires a new opt-in. */
    suspend fun background(binding: PersonalTeamBinding, grant: String?) = locked { rows ->
        val entry = rows.single { it.state == "published" && it.binding == binding }
        save(rows.map { if (it === entry) it.withBackgroundGrant(grant) else it })
    }

    suspend fun disableBackground(uid: String, projectId: String) = locked { rows ->
        save(rows.map { row ->
            if (row.binding.uid == uid && row.binding.projectId == projectId) row.withBackgroundGrant(null) else row
        })
    }

    /** Retain the last confirmed binding until the replacement receives an exact server receipt. */
    suspend fun stage(publication: PersonalTeamPublication) = locked { rows ->
        val next = publication.binding
        require(publication.state == "pending")
        val same = rows.filter { it.sameIdentity(next) }
        require(same.none { it.state != "pending" && it.binding.revision >= next.revision })
        save(rows.filterNot { it.state == "pending" && it.sameIdentity(next) } + publication)
    }

    suspend fun confirm(publication: PersonalTeamPublication, response: JSONObject) = locked { rows ->
        publication.verifyReceipt(response)
        val next = publication.binding
        check(rows.any { it.state == "pending" && it.binding == next })
        save(rows.filterNot { it.sameIdentity(next) } + publication.withState("published"))
    }

    suspend fun stop(uid: String, team: TeamSummary, bot: TeamBotCard, remove: Boolean) = locked { rows ->
        val projectId = requireNotNull(bot.instanceId)
        require(bot.ownedBy(uid, team.generation, projectId))
        val changed = rows.mapNotNull { row ->
            val binding = row.binding
            when {
                !binding.matches(team, uid, projectId) || binding.sharedBotId != bot.sharedBotId -> row
                remove || binding.revision < bot.revision -> null
                binding.revision > bot.revision -> row
                else -> row.withState("paused")
            }
        }
        save(changed)
    }

    /** An old heartbeat must not retire a replacement or a new friendship. Only a
     * definitive membership loss removes the role. A paused deployment can resume. */
    suspend fun friendHostDenied(binding: PersonalTeamBinding, code: String) {
        if (binding.friendUid == null) return
        val ended = code == "MEMBERSHIP_REQUIRED" || code == "STALE_MEMBERSHIP"
        if (!ended && code != "DEPLOYMENT_REQUIRED") return
        locked { rows ->
            val changed = rows.mapNotNull { row ->
                val other = row.binding
                when {
                    ended && other.uid == binding.uid && other.teamId == binding.teamId &&
                        other.generation == binding.generation && other.friendUid == binding.friendUid -> null
                    other == binding && row.state == "published" -> row.withState("paused")
                    else -> row
                }
            }
            if (changed != rows) save(changed)
        }
    }

    private fun PersonalTeamPublication.sameIdentity(other: PersonalTeamBinding) =
        binding.uid == other.uid && binding.teamId == other.teamId && binding.generation == other.generation &&
            binding.projectId == other.projectId && binding.sharedBotId == other.sharedBotId

    companion object {
        @Volatile private var instance: PersonalTeamBindings? = null
        fun get(context: Context): PersonalTeamBindings = instance ?: synchronized(this) {
            instance ?: PersonalTeamBindings(File(context.applicationContext.noBackupFilesDir, "personal-team-bots.json")).also { store ->
                instance = store
                CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                    // A damaged file cannot authorize a worker. Management reads retry and surface the failure.
                    runCatching { store.load() }
                }
            }
        }
    }
}

internal data class TeamPublicationDirectory(
    val team: TeamSummary,
    val members: List<TeamMember>,
    val peers: List<TeamBotCard>,
    val current: TeamBotCard?,
    val previous: PersonalTeamPublication?,
    val sharedBotId: String,
    val friendUid: String? = null,
) {
    val roster = members.map { TeamMemberRef(it.uid, it.generation) }.toSet()
    val peerIds = peers.map { it.sharedBotId }.toSet()
    val editable get() = current == null || previous != null

    fun initialDraft(): PersonalTeamDraft {
        val old = previous?.draft() ?: PersonalTeamDraft(allMembers = team.friendship)
        return old.copy(members = old.members.intersect(roster), from = old.from.intersect(peerIds),
            to = old.to.intersect(peerIds), examples = current?.examples ?: old.examples)
    }

    companion object {
        fun from(uid: String, team: TeamSummary, members: List<TeamMember>,
                 projectId: String, cards: List<TeamBotCard>, local: List<PersonalTeamPublication>,
                 friendUid: String? = null): TeamPublicationDirectory {
            require(team.friendship == (friendUid != null))
            if (friendUid != null) {
                require(friendUid.isNotBlank() && friendUid != uid && team.memberCount == 2 && team.generation > 0)
                require(members.map { it.uid }.toSet() == setOf(uid, friendUid) &&
                    members.all { it.role == "member" && it.generation == team.generation })
            }
            require(members.mapTo(hashSetOf()) { it.uid }.size == members.size)
            require(cards.mapTo(hashSetOf()) { it.sharedBotId }.size == cards.size)
            val owned = cards.filter { it.ownedBy(uid, team.generation, projectId) }
            check(owned.size <= 1)
            val current = owned.singleOrNull()
            val ours = local.filter { it.binding.matches(team, uid, projectId) && it.binding.friendUid == friendUid }
            val previous = current?.let { card ->
                ours.singleOrNull { row ->
                    row.binding.sharedBotId == card.sharedBotId &&
                        row.binding.revision + (if (card.state == "paused") 1 else 0) == card.revision
                }
            }
            // After an ambiguous first response, keep the same ID. The server's revision check
            // prevents a retry from creating a second Bot even if the directory is still stale.
            val id = current?.sharedBotId ?: ours.singleOrNull { it.state == "pending" && it.binding.revision == 1L }
                ?.binding?.sharedBotId ?: UUID.randomUUID().toString()
            val peers = if (team.friendship) emptyList() else cards.filter { it.sharedBotId != id && it.state == "published" }
            return TeamPublicationDirectory(team, members, peers, current, previous, id, friendUid)
        }
    }
}
