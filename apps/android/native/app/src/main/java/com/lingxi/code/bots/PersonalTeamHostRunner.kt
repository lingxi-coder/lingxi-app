package com.lingxi.code.bots

import com.lingxi.code.teams.TeamMessageFailure
import com.lingxi.code.teams.objects
import java.security.SecureRandom
import java.util.UUID
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject

private const val DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1_000L
private val terminalErrors = setOf("TASK_REVOKED", "TASK_REQUIRED", "DEPLOYMENT_REQUIRED", "CHECKPOINT_MISMATCH",
    "TASK_FINISHED", "TASK_CANCELLED", "EXECUTION_PERMIT_REQUIRED", "TASK_RESULT_CONFLICT", "TASK_EXPIRED")

internal typealias HostedBotModel = suspend (model: String, instructions: String, prompt: String, offersJson: String) -> String

/** One publication. The service owns its queue, leases, execution lock and
 * final disposition. Persist both delegated waits and finished replies before sending. */
internal class PersonalTeamHostRunner(
    private val binding: PersonalTeamBinding,
    private val authorized: () -> Boolean,
    private val send: suspend (action: String, payload: JSONObject, commandId: String) -> JSONObject,
    private val history: suspend (conversation: String, before: Long) -> JSONObject,
    private val model: HostedBotModel,
    private val failed: String,
    private val delegated: String,
    private val checkpoints: PersonalTeamCheckpoints? = null,
    private val polling: () -> Boolean = { true },
    private val onePass: Boolean = false,
) {
    private val random = SecureRandom()
    @Volatile private var serverOffset = 0L

    private suspend fun admit() {
        currentCoroutineContext().ensureActive()
        check(authorized())
    }

    private fun now() = serverOffset + System.nanoTime() / 1_000_000
    private fun nonce() = ByteArray(32).also(random::nextBytes).toHexString()

    private suspend fun command(action: String, payload: JSONObject, retry: Boolean = false,
                                id: String = UUID.randomUUID().toString()): JSONObject {
        admit()
        val result = try {
            send(action, payload, id)
        } catch (failure: Exception) {
            if (!retry || failure is TeamMessageFailure && (failure.status ?: 500) < 500) throw failure
            // Only idempotent results and delegation steps retry, with identical bodies and IDs.
            delay(500)
            admit()
            send(action, payload, id)
        }
        admit()
        return result
    }

    private suspend fun heartbeat() {
        val response = command("heartbeatDeployment", binding.hostFields().put("ready", true).put("chatSchedules", false))
        val now = response.getLong("now")
        check(!response.optBoolean("stale") && response.getLong("onlineUntil") > now)
        serverOffset = now - System.nanoTime() / 1_000_000
    }

    /** Stop promptly on loss of ownership. Never retry a user's text after authorization
     * changes. Only a fixed failure or an offline report can be sent during teardown,
     * and the authenticated transport still requires the original Firebase session. */
    private suspend fun close(action: String, payload: JSONObject) = withContext(NonCancellable) {
        try {
            withTimeout(3_000) { send(action, payload, UUID.randomUUID().toString()) }
        } catch (_: Exception) {
            // A retired account/host cannot send either report. The backend expires the lease.
        }
        Unit
    }

    suspend fun run() {
        if (!authorized() || !polling()) return
        var backoff = 5_000L
        try {
            while (currentCoroutineContext().isActive && authorized() && polling()) {
                try {
                    heartbeat()
                    coroutineScope {
                        val renewal = launch {
                            while (isActive) {
                                delay(30_000)
                                heartbeat()
                            }
                        }
                        try {
                            do {
                                val busy = poll()
                                backoff = 5_000L
                                if (onePass || !polling()) break
                                delay(if (busy) 3_000 else 10_000)
                            } while (isActive && polling())
                        } finally { renewal.cancel() }
                    }
                    if (onePass) break
                } catch (error: Exception) {
                    currentCoroutineContext().ensureActive()
                    if (onePass || !authorized() || !polling()) break
                    delay(maxOf(backoff, (error as? TeamMessageFailure)?.retryAfterMs ?: 0L))
                    backoff = (backoff * 2).coerceAtMost(60_000)
                }
            }
        } finally {
            close("heartbeatDeployment", binding.hostFields().put("ready", false).put("chatSchedules", false))
        }
    }

    private suspend fun poll(): Boolean {
        var count = 0
        var after: String? = null
        val saved = checkpoints?.load(binding, now()).orEmpty()
        for (row in saved) {
            if (!polling()) return count > 0
            admit()
            try {
                if (recover(row)) count++
            } catch (error: Exception) {
                admit()
                // Another chat must still make progress during a single background visit.
                // Keep ambiguous receipts intact for an idempotent retry.
                if (error is TeamMessageFailure) {
                    when (error.code) {
                        "SOURCE_CHANGED" -> {
                            // Re-reading an edited source cannot authorize this exact attempt.
                            try {
                                cancelWait(checkNotNull(checkpoints).cancel(binding, row))
                            } catch (_: Exception) { admit() }
                        }
                        in terminalErrors -> checkpoints?.remove(binding, row.request.taskId)
                    }
                }
            }
            if (onePass && count >= 2) return true
        }
        do {
            if (!polling()) break
            val page = command("listHostTasks", binding.hostFields().put("after", after))
            val rows = page.getJSONArray("tasks").objects()
            for (row in rows) {
                if (!polling()) return count > 0
                if (row.has("resume") || saved.any { it.request.taskId == row.optString("taskId") }) continue
                admit()
                try {
                    count++
                    execute(PersonalTeamRequest(binding, row))
                } catch (_: Exception) {
                    // A recalled, stale or already claimed row cannot block the rest.
                    admit()
                }
                if (onePass && count >= 2) return true
            }
            if (onePass && rows.isNotEmpty()) break
            after = page.opt("nextCursor") as? String
        } while (after != null)
        return count > 0
    }

    private suspend fun infer(permitFields: JSONObject, prompt: String, offers: JSONArray,
                              limitMs: Long = 260_000): JSONObject = withTimeout(limitMs) {
        coroutineScope {
            val watchdog = launch {
                while (isActive) {
                    delay(3_000)
                    check(command("checkTask", permitFields).getBoolean("active"))
                }
            }
            try {
                admit()
                check(JSONObject(prompt).getString("request").isNotBlank())
                check(polling())
                JSONObject(model(binding.model, binding.persona, prompt, offers.toString()))
            } finally {
                watchdog.cancel()
            }
        }
    }

    private suspend fun execute(request: PersonalTeamRequest) = with(request) {
        val prepared = command("prepareTask", fields())
        verify(prepared, running = false)
        val cursor = prepared.getLong("sourceLastChangeSeq")
        val partition = prepared.opt("sessionPartition") as? String
        if (!polling()) return@with
        val page = history(conversationId, messageSeq + 1)
        admit()
        val prompt = prompt(page, prepared.getString("conversationKind"), cursor)
        val hasFiles = (page.getJSONArray("messages").objects().last().optJSONArray("attachments")?.length() ?: 0) > 0
        val nonce = nonce()
        val permit = binding.hostPermit(taskId, nonce)
        fun permitFields() = fields().put("permitId", permit)
        suspend fun validate(): JSONObject {
            val context = command("validateTask", permitFields().put("expectedLastChangeSeq", cursor))
            verify(context, running = true)
            check(context.opt("sessionPartition") as? String == partition)
            return context
        }
        var startedAt = 0L
        fun result(text: String, outcome: String): JSONObject {
            val now = maxOf(startedAt, now())
            return resultFields(permit).put("outcome", outcome).put("text", text).put("finishedAt", now)
                .put("usage", JSONObject().put("status", "missing"))
                .apply { if (hasFiles) put("fileInputLimited", true) }
        }
        var delivering = false
        try {
            val start = fields().put("expectedLastChangeSeq", cursor).put("expectedMessageSeq", messageSeq)
                .put("expectedSessionPartition", partition).put("permitNonce", nonce)
            val receipt = try {
                if (!polling()) return@with
                command("startTask", start)
            } catch (error: Exception) {
                admit()
                if (error is TeamMessageFailure && (error.status ?: 500) < 500) return@with
                // A lost grant receipt is not replayable. Only a successful validate with our
                // exact nonce-derived candidate proves that this host acquired the task.
                null
            }
            if (receipt != null) {
                if (!receipt.getBoolean("execute")) return@with
                check(receipt.getString("permitId") == permit)
                verify(receipt, running = true)
            }
            val context = validate()
            startedAt = context.getJSONObject("task").getLong("deadline") - 300_000L
            val offered = offers(context)
            val answer = infer(permitFields(), prompt, JSONArray(offered))
            check(answer.length() == 1)
            val text = if (answer.has("delegate")) {
                val validated = validate()
                val call = answer.getJSONObject("delegate")
                val target = call.getString("target")
                val question = call.getString("request")
                check(question.isNotBlank() && '\u0000' !in question && question.toByteArray().size <= 2_000)
                check(offered.any { it.getString("sharedBotId") == target } &&
                    offers(validated).any { it.getString("sharedBotId") == target })
                if (binding.durableWait && call.optBoolean("expectReply")) {
                    val store = checkNotNull(checkpoints)
                    val row = PersonalTeamCheckpoint.pause(request, cursor, partition, hasFiles,
                        permit, target, question, maxOf(startedAt, now()), store.aiGrant)
                    delivering = true
                    try {
                        store.save(binding, row)
                    } catch (error: Exception) {
                        currentCoroutineContext().ensureActive()
                        delivering = false
                        throw error
                    }
                    pause(row)
                    return@with
                }
                val operation = resultFields(permit).put("logicalStepId", "$taskId/delegate/1")
                    .put("target", target).put("request", question)
                check(command("delegateTask", operation, retry = true).getBoolean("sent"))
                delegated
            } else {
                hostedReplyText(answer.get("text") as String)
            }
            admit()
            val store = checkpoints
            if (store == null) {
                // A caller without durable storage retains the synchronous validation path.
                if (!answer.has("delegate")) validate()
                delivering = true
                command("completeTask", result(text, "completed"), retry = true)
            } else {
                // Nothing after generation may require a working network before the first
                // result is saved. The service verifies this permit, source and audience
                // atomically when completeTask arrives, including after a restart.
                val task = context.getJSONObject("task")
                val first = PersonalTeamCheckpoint.initialReply(request, cursor, partition, hasFiles,
                    nonce, task.getLong("deadline"), store.aiGrant)
                val ready = completed(first, text, task)
                store.save(binding, ready)
                delivering = true
                deliver(ready, retry = true)
            }
        } catch (error: Exception) {
            // Do not overwrite an ambiguously delivered result. If the requester cancelled,
            // Firebase consumes this closing receipt but never posts a reply.
            if (!delivering) close("completeTask", result(failed, "failed"))
            throw error
        }
        Unit
    }

    private suspend fun pause(row: PersonalTeamCheckpoint) {
        val store = checkNotNull(checkpoints)
        val request = row.request
        val details = row.details
        val permit = details.getString("permit")
        val delegation = JSONObject().put("logicalStepId", request.taskId + "/delegate/1")
            .put("target", row.target).put("request", details.getString("question"))
        val payload = request.resultFields(permit).put("kind", "delegation").put("delegation", delegation)
            .put("waitId", row.waitId).put("requestDigest", row.requestDigest)
            .put("checkpointDigest", row.checkpointDigest).put("pausedAt", details.getLong("pausedAt"))
            .put("expiresInMs", 600_000L).put("dispatchedRequests", 1)
        val receipt = try {
            command("pauseTask", payload, id = row.commandId("pauseTask"))
        } catch (error: TeamMessageFailure) {
            if (error.code !in setOf("TASK_REVOKED", "TASK_REQUIRED", "TASK_CANCELLED", "WAIT_CONFLICT",
                    "EXECUTION_PERMIT_REQUIRED", "DURABLE_WAIT_UNSUPPORTED")) throw error
            close("completeTask", request.resultFields(permit).put("outcome", "failed").put("text", failed)
                .put("finishedAt", details.getLong("pausedAt")).put("usage", JSONObject().put("status", "missing")))
            store.remove(binding, request.taskId)
            return
        }
        check(receipt.getString("taskId") == request.taskId && receipt.getString("waitId") == row.waitId)
        when (receipt.getString("state")) {
            "waiting", "queued" -> {
                // A refused delegation is immediately queued. A successful one waits ten
                // minutes for an answer, but keeps its continuation for up to a day.
                val expires = receipt.getLong("expiresAt")
                val until = receipt.getLong("holdsUntil")
                check(expires > 0 && expires <= until)
                val waiting = row.copy(phase = WaitPhase.Waiting, until = until,
                    details = JSONObject().put("expiresAt", expires))
                store.save(binding, waiting)
                if (receipt.getString("state") == "queued" && polling()) recover(waiting)
            }
            "failed", "authorization_required", "cancelled" -> store.remove(binding, request.taskId)
        }
    }

    /** A wait occupies no model slot. Reconcile its task independently of queue paging so
     * cancellation and timeout work even when there is no runnable entry. */
    private suspend fun recover(row: PersonalTeamCheckpoint): Boolean {
        val store = checkNotNull(checkpoints)
        val request = row.request
        // completeTask validates the original permit and completion timestamp and
        // accepts delayed delivery. A post-deadline task view only says "interrupted".
        when (row.phase) {
            WaitPhase.Cancel -> { cancelWait(row); return false }
            WaitPhase.Deliver -> { deliver(row); return true }
            WaitPhase.Pause -> { pause(row); return true }
            else -> Unit
        }
        val task = command("getHostTask", request.fields())
        check(task.getString("taskId") == request.taskId && task.getString("sharedBotId") == binding.sharedBotId)
        val state = task.getString("state")
        if (state !in setOf("waiting", "queued", "running")) {
            store.remove(binding, request.taskId)
            return false
        }
        if (state == "waiting") {
            check(row.phase == WaitPhase.Waiting)
            request.checkTask(task, state, 1)
            val wait = task.getJSONObject("wait")
            check(wait.getString("waitId") == row.waitId && wait.getString("kind") == "delegation" &&
                wait.getJSONObject("delegation").getString("sharedBotId") == row.target)
            if (now() < row.details.getLong("expiresAt")) return false
            // The service arbitrates a reply racing the timeout. Never infer a timeout locally.
            val detached = command("detachDelegation", request.fields().put("waitId", row.waitId),
                id = row.commandId("detachDelegation"))
            check(detached.getString("taskId") == request.taskId)
            if (detached.getString("state") != "queued") return true
        }
        if (state == "queued" || state == "waiting") {
            if (state == "queued") request.checkTask(task, state, 1)
            check(row.phase == WaitPhase.Waiting || row.phase == WaitPhase.Continue)
            if (!polling()) return false
            val prepared = command("prepareTask", request.fields())
            request.verify(prepared, running = false, epoch = 1)
            check(prepared.opt("sessionPartition") as? String == row.partition)
            val answer = delegatedAnswer(prepared, row.waitId, row.target)
            val intent = if (row.phase == WaitPhase.Continue) {
                check(answer.toString() == row.details.getJSONObject("answer").toString())
                row
            } else {
                // continueTask consumes resume and cannot replay its reply or permit. Save
                // the authorized answer and nonce together before attempting the grant.
                row.copy(phase = WaitPhase.Continue, until = row.until + 300_000,
                    details = JSONObject().put("nonce", nonce()).put("answer", answer))
                    .also { store.save(binding, it) }
            }
            val nonce = intent.details.getString("nonce")
            val payload = request.fields().put("expectedEpoch", 1).put("checkpointDigest", row.checkpointDigest)
                .put("reason", "answer").put("dispatchedRequests", 1).put("permitNonce", nonce)
            if (!polling()) return false
            val receipt = command("continueTask", payload, id = intent.commandId("continueTask"))
            if (!receipt.getBoolean("execute")) return true
            check(receipt.getString("permitId") == binding.hostPermit(request.taskId, nonce, 2))
            request.verify(receipt, running = true, epoch = 2)
            check(receipt.opt("sessionPartition") as? String == row.partition &&
                delegatedAnswer(receipt, row.waitId, row.target).toString() == answer.toString())
            resume(intent)
            return true
        }

        check(task.getLong("epoch") == 2L)
        if (task.has("cancelRequestedAt") || row.phase == WaitPhase.Dispatch) {
            // A crash after dispatch may have consumed the model request. Do not dispatch a
            // second time. Close the attempt with a fixed failure and the original permit.
            finish(row, null, task)
        } else {
            request.checkTask(task, "running", 2)
            when (row.phase) {
                WaitPhase.Continue -> resume(row) // Lost grant receipt, nonce proves ownership.
                else -> error("Invalid delegation checkpoint")
            }
        }
        return true
    }

    /** The maintainer can cancel a stale wait, but cancelTask accepts only a task ID.
     * Prove the exact deployment first. A cancelled running permit also needs closure. */
    private suspend fun cancelWait(row: PersonalTeamCheckpoint) {
        val request = row.request
        val task = command("getHostTask", request.fields())
        check(task.getString("taskId") == request.taskId && task.getString("sharedBotId") == binding.sharedBotId &&
            task.getString("conversationId") == request.conversationId)
        if (task.getString("state") in setOf("queued", "waiting", "running")) {
            val receipt = command("cancelTask", JSONObject().put("taskId", request.taskId), id = row.commandId("cancelTask"))
            check(receipt.getString("taskId") == request.taskId)
            when (receipt.getString("state")) {
                "cancelled" -> Unit
                "running" -> {
                    val permit = row.details.opt("permit") as? String ?: return
                    val payload = request.resultFields(permit).put("text", failed).put("outcome", "failed")
                        .put("finishedAt", now()).put("usage", JSONObject().put("status", "missing"))
                    command("completeTask", payload, retry = true)
                }
                else -> error("Invalid cancellation receipt")
            }
        }
        checkNotNull(checkpoints).remove(binding, request.taskId)
    }

    private fun continuationFields(row: PersonalTeamCheckpoint): JSONObject = row.request.fields()
        .put("permitId", binding.hostPermit(row.request.taskId, row.details.getString("nonce"), 2))

    private suspend fun validateContinuation(row: PersonalTeamCheckpoint): JSONObject {
        val context = command("validateTask", continuationFields(row).put("expectedLastChangeSeq", row.cursor))
        row.request.verify(context, running = true, epoch = 2)
        check(context.opt("sessionPartition") as? String == row.partition)
        return context.getJSONObject("task")
    }

    private suspend fun resume(row: PersonalTeamCheckpoint) {
        // Also prove the grant before re-reading any text after a lost continue receipt.
        val admission = validateContinuation(row)
        if (!polling()) return finish(row, null, admission)
        val request = row.request
        val page = history(request.conversationId, request.messageSeq + 1)
        admit()
        val original = request.requestText(page, row.cursor)
        val prompt = JSONObject().put("request", original).put("delegation", row.details.getJSONObject("answer"))
        val task = validateContinuation(row)
        if (!polling()) return finish(row, null, task)
        val dispatched = row.copy(phase = WaitPhase.Dispatch, until = task.getLong("deadline"),
            details = JSONObject().put("nonce", row.details.getString("nonce")))
        checkNotNull(checkpoints).save(binding, dispatched)
        val text = try {
            val time = minOf(260_000L, task.getLong("deadline") - now() - 5_000L)
            val reply = infer(continuationFields(row), prompt.toString(), JSONArray(), time)
            check(reply.length() == 1)
            // Persist the finished text before any further network I/O. completeTask
            // rechecks the source watermark and audience in its posting transaction.
            hostedReplyText(reply.get("text") as String)
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            null
        }
        finish(dispatched, text, task)
    }

    private fun completed(row: PersonalTeamCheckpoint, text: String?, task: JSONObject): PersonalTeamCheckpoint {
        val deadline = task.getLong("deadline")
        val startedAt = deadline - 300_000 + task.optLong("activeSpentMs")
        return row.copy(phase = WaitPhase.Deliver, until = deadline + DELIVERY_RETENTION_MS,
            details = JSONObject().put("nonce", row.details.getString("nonce"))
                .put("finishedAt", maxOf(startedAt, now())).put("text", text ?: failed)
                .put("outcome", if (text == null) "failed" else "completed"))
    }

    private suspend fun finish(row: PersonalTeamCheckpoint, text: String?, task: JSONObject) {
        val result = completed(row, text, task)
        checkNotNull(checkpoints).save(binding, result)
        deliver(result)
    }

    private suspend fun deliver(row: PersonalTeamCheckpoint, retry: Boolean = false) {
        val text = row.details.getString("text")
        val permit = binding.hostPermit(row.request.taskId, row.details.getString("nonce"), row.deliveryEpoch)
        val payload = row.request.resultFields(permit).put("text", text)
            .put("outcome", row.details.getString("outcome"))
            .put("finishedAt", row.details.getLong("finishedAt"))
            .put("usage", JSONObject().put("status", "missing"))
            .apply { if (row.hasFiles) put("fileInputLimited", true) }
        val result = command("completeTask", payload, retry = retry, id = row.commandId("completeTask"))
        check(result.getString("taskId") == row.request.taskId)
        checkNotNull(checkpoints).remove(binding, row.request.taskId)
    }
}
