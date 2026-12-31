package com.lingxi.code.bots

import com.lingxi.code.project.DefaultProjectAtomicWriter
import java.io.File
import java.nio.file.Files
import java.util.UUID
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** Reconstruct every wire command from the current binding. A checkpoint never
 * chooses the account, project, network endpoint, model or publication grant. */
private fun PersonalTeamBinding.waitScope(): String = teamDigest(
    JSONArray(listOf(uid, teamId, generation, sharedBotId, projectId, profileRevision, revision, model,
        definitionDigest, grantId, resourceId, resourceRevision, hostId, deploymentId, accountEpoch)).toString()
)

internal enum class WaitPhase { Pause, Waiting, Continue, Dispatch, Deliver, Cancel }

internal data class PersonalTeamCheckpoint(
    val request: PersonalTeamRequest,
    val cursor: Long,
    val partition: String?,
    val hasFiles: Boolean,
    val waitId: String,
    val target: String,
    val requestDigest: String,
    val phase: WaitPhase,
    val details: JSONObject,
    val until: Long,
    val aiGrant: String,
) {
    // Epoch one has no outgoing wait, including when answering a parent Bot.
    // Existing wait records always name the exact delegated target.
    val deliveryEpoch: Long get() = if (target.isEmpty()) 1L else 2L

    fun belongsTo(binding: PersonalTeamBinding): Boolean = request.binding == binding &&
        if (target.isEmpty()) phase == WaitPhase.Deliver || phase == WaitPhase.Cancel
        else binding.durableWait && target in binding.delegateTo && target != binding.sharedBotId

    val checkpointDigest: String get() = teamDigest(JSONArray().put(request.binding.waitScope()).put(request.sourceIdentity().toString())
        .put(cursor).put(partition).put(hasFiles).put(waitId).put(target).put(requestDigest)
        // A missing grant identifies a pre-fence wait. It may only be cancelled.
        .apply { if (aiGrant.isNotEmpty()) put(aiGrant) }.toString())

    /** Drop every question and reply, retaining only what is needed to release the server lock. */
    fun cancellation(): PersonalTeamCheckpoint {
        val permit = details.opt("permit") as? String ?: (details.opt("nonce") as? String)?.let {
            request.binding.hostPermit(request.taskId, it, deliveryEpoch)
        }
        return copy(phase = WaitPhase.Cancel, details = JSONObject().put("permit", permit))
    }

    fun commandId(action: String): String = teamDigest(JSONArray().put(action).put(request.taskId)
        .put(waitId).put(checkpointDigest).toString())

    companion object {
        fun initialReply(request: PersonalTeamRequest, cursor: Long, partition: String?, hasFiles: Boolean,
                         nonce: String, deadline: Long, aiGrant: String): PersonalTeamCheckpoint =
            PersonalTeamCheckpoint(request, cursor, partition, hasFiles, UUID.randomUUID().toString(), "",
                teamDigest(nonce), WaitPhase.Deliver, JSONObject().put("nonce", nonce), deadline, aiGrant)

        fun pause(request: PersonalTeamRequest, cursor: Long, partition: String?, hasFiles: Boolean,
                  permit: String, target: String, question: String, pausedAt: Long, aiGrant: String): PersonalTeamCheckpoint =
            PersonalTeamCheckpoint(request, cursor, partition, hasFiles, UUID.randomUUID().toString(), target,
                teamDigest(JSONArray().put(target).put(question).put(true).toString()), WaitPhase.Pause,
                JSONObject().put("permit", permit).put("question", question).put("pausedAt", pausedAt),
                pausedAt + 24 * 60 * 60 * 1000L, aiGrant)
    }
}

/** A private, non-backed-up file per task. The complete pause intent is committed
 * before sending. Once acknowledged it is replaced by only identity and timing.
 * Neither the user's original message nor conversation history is persisted. */
internal class PersonalTeamCheckpoints(
    noBackupFilesDir: File,
    private val consent: String?,
    private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val current: (PersonalTeamBinding) -> Boolean = { true },
) {
    private val root = File(noBackupFilesDir, ROOT)

    // An absent current grant is only used by revocation cleanup. It cannot create a wait.
    val aiGrant: String get() = checkNotNull(consent)
    init { require(consent == null || consent.isNotEmpty()) }

    companion object {
        private const val ROOT = "personal-team-waits-v1"
        private val directoryName = Regex("[0-9a-f]{64}")
        // Serialization covers publication changes and the final write, not any network I/O.
        private val disk = Any()

        /** Called after publishing the new set of active deployments and on cold starts.
         * A retiring worker checks that same set under the disk lock before every write. */
        fun pruneRetired(noBackupFilesDir: File, active: List<PersonalTeamBinding>) = synchronized(disk) {
            val live = active.mapTo(mutableSetOf()) { it.waitScope() }
            val root = File(noBackupFilesDir, ROOT)
            if (!root.isDirectory || Files.isSymbolicLink(root.toPath())) return@synchronized
            for (dir in root.listFiles().orEmpty()) {
                if (!directoryName.matches(dir.name) || dir.name in live || !dir.isDirectory ||
                    Files.isSymbolicLink(dir.toPath())) continue
                // A scope contains only flat private files, including any interrupted atomic writes.
                for (file in dir.listFiles().orEmpty()) if (!file.isDirectory) file.delete()
                dir.delete()
            }
        }
    }

    private fun directory(binding: PersonalTeamBinding) = File(root, binding.waitScope())
    private fun path(binding: PersonalTeamBinding, taskId: String) =
        File(directory(binding), teamDigest(taskId) + ".json")

    private fun decode(binding: PersonalTeamBinding, value: String): PersonalTeamCheckpoint {
        val envelope = JSONObject(value)
        val body = envelope.getString("body")
        check(envelope.getString("digest") == teamDigest(body))
        val data = JSONObject(body)
        check(data.getString("scope") == binding.waitScope())
        val row = PersonalTeamCheckpoint(
            PersonalTeamRequest(binding, data.getJSONObject("source")),
            data.getLong("cursor"), data.opt("partition") as? String, data.getBoolean("hasFiles"),
            data.getString("waitId"), data.getString("target"), data.getString("requestDigest"),
            WaitPhase.valueOf(data.getString("phase")), data.getJSONObject("details"), data.getLong("until"),
            data.opt("aiGrant") as? String ?: "",
        )
        check(row.belongsTo(binding) &&
            row.checkpointDigest == data.getString("checkpointDigest"))
        return row
    }

    private fun write(binding: PersonalTeamBinding, row: PersonalTeamCheckpoint) {
        check(!Files.isSymbolicLink(root.toPath()) && !Files.isSymbolicLink(directory(binding).toPath()))
        check(current(binding) && row.belongsTo(binding))
        check(row.aiGrant == consent || row.phase == WaitPhase.Cancel)
        val body = JSONObject().put("scope", binding.waitScope()).put("source", row.request.sourceIdentity())
            .put("cursor", row.cursor).put("partition", row.partition).put("hasFiles", row.hasFiles)
            .put("waitId", row.waitId).put("target", row.target).put("requestDigest", row.requestDigest)
            .put("checkpointDigest", row.checkpointDigest).put("phase", row.phase.name)
            .put("details", row.details).put("until", row.until).put("aiGrant", row.aiGrant).toString()
        val envelope = JSONObject().put("body", body).put("digest", teamDigest(body)).toString()
        DefaultProjectAtomicWriter().write(path(binding, row.request.taskId), envelope) { decode(binding, it) }
    }

    suspend fun save(binding: PersonalTeamBinding, row: PersonalTeamCheckpoint) = withContext(NonCancellable + dispatcher) {
        synchronized(disk) { write(binding, row) }
    }

    suspend fun cancel(binding: PersonalTeamBinding, row: PersonalTeamCheckpoint) = withContext(NonCancellable + dispatcher) {
        synchronized(disk) {
            // The continuation may already have committed a nonce since the polling snapshot.
            val file = path(binding, row.request.taskId)
            check(!Files.isSymbolicLink(root.toPath()) && !Files.isSymbolicLink(file.parentFile!!.toPath()) &&
                !Files.isSymbolicLink(file.toPath()))
            val latest = decode(binding, file.readText())
            check(latest.checkpointDigest == row.checkpointDigest)
            latest.cancellation().also { write(binding, it) }
        }
    }

    suspend fun remove(binding: PersonalTeamBinding, taskId: String) = withContext(NonCancellable + dispatcher) {
        synchronized(disk) {
            check(!Files.isSymbolicLink(root.toPath()) && !Files.isSymbolicLink(directory(binding).toPath()))
            val file = path(binding, taskId)
            check(!file.exists() || file.delete())
        }
    }

    suspend fun load(binding: PersonalTeamBinding, now: Long): List<PersonalTeamCheckpoint> = withContext(dispatcher) {
        synchronized(disk) {
            if (!current(binding)) return@synchronized emptyList()
            val dir = directory(binding)
            if (Files.isSymbolicLink(root.toPath()) || Files.isSymbolicLink(dir.toPath())) return@synchronized emptyList()
            dir.listFiles().orEmpty().mapNotNull { file ->
                if (!file.isFile || file.extension != "json" || file.length() > 256 * 1024 ||
                    Files.isSymbolicLink(file.toPath())) return@mapNotNull null
                val row = try { decode(binding, file.readText()) } catch (_: Exception) { return@mapNotNull null }
                if (file != path(binding, row.request.taskId)) return@mapNotNull null
                when {
                    row.until <= now -> { file.delete(); null }
                    row.phase == WaitPhase.Cancel || row.aiGrant == consent -> row
                    else -> row.cancellation().also { write(binding, it) }
                }
            }
        }
    }
}
