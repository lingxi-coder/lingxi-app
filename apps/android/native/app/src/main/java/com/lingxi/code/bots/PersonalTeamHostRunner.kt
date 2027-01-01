package com.lingxi.code.bots

import com.lingxi.code.teams.TeamMessageFailure
import com.lingxi.code.teams.objects
import java.io.IOException
import java.security.SecureRandom
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

private const val DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1_000L
private const val WAIT_INSPECTION_MS = 30_000L
private val terminalErrors = setOf("TASK_REVOKED", "TASK_REQUIRED", "DEPLOYMENT_REQUIRED", "CHECKPOINT_MISMATCH",
    "TASK_FINISHED", "TASK_CANCELLED", "EXECUTION_PERMIT_REQUIRED", "TASK_RESULT_CONFLICT", "TASK_EXPIRED")

private fun Exception.throttled() = this is TeamMessageFailure &&
    (status == 429 || code == "RATE_LIMITED" || (retryAfterMs ?: 0L) > 0)

private fun Exception.transient() = this is IOException || throttled() ||
    this is TeamMessageFailure && (code == "SERVICE_UNAVAILABLE" || status == 408 || (status ?: 0) >= 500)

private fun elapsedMs() = System.nanoTime() / 1_000_000

/** Carry server cooldowns across foreground/worker handoffs without retaining grants. */
internal class PersonalTeamHostThrottle(private val clock: () -> Long = ::elapsedMs) {
    private val until = mutableMapOf<String, Long>()

    @Synchronized
    fun defer(deployment: String, waitMs: Long) {
        val now = clock()
        until.values.removeAll { it <= now }
        until[deployment] = maxOf(until[deployment] ?: now, now + waitMs)
    }

    @Synchronized
    fun remaining(deployment: String): Long {
        val deadline = until[deployment] ?: return 0L
        val remaining = deadline - clock()
        if (remaining <= 0) until.remove(deployment)
        return remaining.coerceAtLeast(0L)
    }
}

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
    private val throttle: PersonalTeamHostThrottle = PersonalTeamHostThrottle(),
    private val elapsed: () -> Long = ::elapsedMs,
    private val decideReply: BotDecisionCall? = null,
    private val synthesize: BotSpeechCall? = null,
) {
    private val random = SecureRandom()
    private val nextInspection = mutableMapOf<String, Long>()
    @Volatile private var serverOffset = 0L

    private suspend fun admit() {
        currentCoroutineContext().ensureActive()
        check(authorized())
    }

    private fun now() = serverOffset + elapsed()
    private fun nonce() = ByteArray(32).also(random::nextBytes).toHexString()

    private suspend fun command(action: String, payload: JSONObject, retry: Boolean = false,
                                id: String = UUID.randomUUID().toString()): JSONObject {
        admit()
        val result = try {
            send(action, payload, id)
        } catch (failure: Exception) {
            if (!retry || !failure.transient() || failure.throttled()) throw failure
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
        serverOffset = now - elapsed()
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
        val remaining = throttle.remaining(binding.deploymentId)
        if (remaining > 0L) {
            if (onePass) return
            delay(remaining)
            if (!authorized() || !polling()) return
        }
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
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    currentCoroutineContext().ensureActive()
                    val wait = maxOf(backoff, (error as? TeamMessageFailure)?.retryAfterMs ?: 0L)
                    if (error.throttled()) throttle.defer(binding.deploymentId, wait)
                    if (onePass || !authorized() || !polling()) break
                    delay(wait)
                    backoff = (backoff * 2).coerceAtMost(60_000)
                }
            }
        } finally {
            close("heartbeatDeployment", binding.hostFields().put("ready", false).put("chatSchedules", false))
        }
    }

    /** A rate limit covers the deployment, including the rest of this page. For a
     * bounded background visit, a lost per-task receipt still allows discovery. */
    private suspend fun checkFailure(error: Exception, recovering: Boolean = false) {
        admit()
        if (error is CancellationException || error.throttled() || error.transient() && !(onePass && recovering)) throw error
    }

    private suspend fun poll(): Boolean {
        var count = 0
        val saved = checkpoints?.load(binding, now())?.takeIf { it.isNotEmpty() }
            ?.associateBy { it.request.taskId }.orEmpty()
        if (nextInspection.isNotEmpty()) nextInspection.keys.retainAll(saved.keys)
        val waiting = mutableMapOf<String, PersonalTeamCheckpoint>()

        suspend fun reconcile(row: PersonalTeamCheckpoint, queued: JSONObject? = null) {
            admit()
            nextInspection.remove(row.request.taskId)
            try {
                if (recover(row, queued)) count++
            } catch (error: Exception) {
                checkFailure(error, recovering = true)
                if (error is TeamMessageFailure) {
                    when (error.code) {
                        "SOURCE_CHANGED" -> {
                            // Re-reading an edited source cannot authorize this exact attempt.
                            try {
                                cancelWait(checkNotNull(checkpoints).cancel(binding, row))
                            } catch (cleanup: Exception) { checkFailure(cleanup, recovering = true) }
                        }
                        in terminalErrors -> checkpoints?.remove(binding, row.request.taskId)
                    }
                }
            }
        }

        // Settle saved results, cancellations and ambiguous grants before new work.
        // Stable waits do not hold up the queue, even on a cold start.
        for ((id, row) in saved) {
            if (!polling()) return count > 0
            if (row.phase == WaitPhase.Waiting && row.details.optLong("expiresAt") > now()) {
                waiting[id] = row
                continue
            }
            reconcile(row)
            if (onePass && count >= 2) return true
        }
        var after: String? = null
        do {
            if (!polling()) break
            val page = command("listHostTasks", binding.hostFields().put("after", after))
            if (after == null && polling()) processVoice(page)
            val rows = page.getJSONArray("tasks").objects()
            // The queue contains the same task view as getHostTask. A queued answer
            // bypasses the inspection timer but still requires full grant validation.
            if (waiting.isNotEmpty()) for (row in rows) {
                if (!polling()) return count > 0
                val checkpoint = waiting.remove(row.optString("taskId")) ?: continue
                reconcile(checkpoint, row)
                if (onePass && count >= 2) return true
            }
            var refused = 0
            for (row in rows) {
                if (!polling()) return count > 0
                if (row.has("resume") || saved.isNotEmpty() && row.optString("taskId") in saved) continue
                admit()
                try {
                    execute(PersonalTeamRequest(binding, row))
                    count++
                } catch (error: Exception) {
                    checkFailure(error)
                    // A refused task consumes the worker's budget but does not make
                    // the foreground host poll faster.
                    refused++
                }
                if (onePass && count + refused >= 2) return count > 0
            }
            if (onePass && rows.isNotEmpty()) break
            after = page.opt("nextCursor") as? String
        } while (after != null)
        for ((id, row) in waiting) {
            if (!polling()) break
            if ((nextInspection[id] ?: 0L) > elapsed() && row.details.optLong("expiresAt") > now()) continue
            reconcile(row)
            if (onePass && count >= 2) return true
        }
        return count > 0
    }

    // Only the server-confirmed final text may be rendered, including after an approval edit.
    private suspend fun processVoice(page: JSONObject) {
        val preset = binding.voicePreference()?.getString("preset") ?: return
        val voice = binding.replyVoice ?: return
        val render = synthesize ?: return
        val item = page.optJSONArray("voiceJobs")?.objects()?.firstOrNull {
            it.optString("deploymentId") == binding.deploymentId && it.optString("preset") == preset &&
                it.optString("taskId").isNotBlank()
        } ?: return
        try {
            val claim = TeamVoiceClaim(item.getString("taskId"), preset)
            val receipt = command("claimReplyVoice", claim.claim(binding))
            if (!claim.admitted(receipt) || !polling()) return
            val version = receipt.getString("version")
            val text = receipt.getString("text")
            val budget = (receipt.getLong("remainingMs") - 2000).coerceAtMost(60000)
            val wav = try {
                admit()
                if (budget <= 0 || text.isBlank() || text.toByteArray().size > 8192) null
                else withTimeoutOrNull(budget) { render(voice, text, budget) }
            } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
            admit()
            if (polling()) command("finishReplyVoice", claim.finish(binding, version, wav), retry = true)
        } catch (e: CancellationException) { throw e } catch (e: Exception) {
            // A stale claim must not block text tasks. Respect the deployment-wide backoff.
            admit()
            if (e.throttled()) throw e
        }
    }

    private suspend fun infer(permitFields: JSONObject, prompt: String, offers: JSONArray,
                              limitMs: Long = 260_000): JSONObject = withTimeoutOrNull(limitMs) {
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
    } ?: error("Hosted model timed out")

    // Cache only verdicts, never the message or the policy. A busy chat can be polled more than once.
    private val verdicts = linkedMapOf<Pair<String, Long>, BotVerdict>()

    private suspend fun PersonalTeamRequest.triage(prepared: JSONObject, page: JSONObject, cursor: Long): Boolean {
        if (!optional) return true
        if (!polling()) return false
        val rules = checkNotNull(binding.autoReply)
        if (round == "won" || round == "promoted") return true
        if (round != null && round != "open") return false
        val key = taskId to cursor
        val verdict = verdicts[key] ?: run {
            val rows = page.getJSONArray("messages").objects()
            val text = requestText(page, cursor)
            val dm = prepared.getString("conversationKind") == "bot_dm"
            fun timestamp(row: JSONObject) = com.lingxi.code.teams.TeamsStreamLogic.parseInstantMs(row.opt("createdAt") as? String)
            val created = timestamp(rows.last())
            var previous: Long? = null
            if (!dm && !addressed && created != null && rules.cooldown.toInt() > 0) {
                val since = created - rules.cooldown.toLong() * 1000
                var window = page
                // The history endpoint serves 50 messages per page. Look back up to 200 more.
                for (index in 0..4) {
                    val messages = window.getJSONArray("messages").objects()
                    previous = messages.lastOrNull {
                        val author = it.optJSONObject("author")
                        it.optLong("seq") < messageSeq && !it.optBoolean("recalled") &&
                            author?.optString("kind") == "shared_bot" && author.optString("sharedBotId") == binding.sharedBotId
                    }?.let(::timestamp)
                    val first = messages.firstOrNull() ?: break
                    val next = window.optLong("next")
                    if (previous != null || index == 4 || next <= 0 || next != first.optLong("seq") ||
                        (timestamp(first) ?: 0L) <= since) break
                    admit()
                    window = history(conversationId, next)
                    admit()
                }
            }
            fun decide(score: Double? = null) = rules.decide(dm, addressed, text, created, previous, score)
            var result = decide()
            val route = rules.decision
            if (result.reason == "decision_unavailable" && route != null) {
                if (!polling()) return false
                admit()
                val score = try {
                    withTimeoutOrNull(15000L) {
                        decideReply?.invoke(route, rules.decisionInstructions, prepared.getString("conversationKind"), text, cursor)
                    }
                } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
                admit()
                result = decide(score)
            } else if (result.reason == "decision_unavailable" && rules.decisionInstructions.isNotBlank()) {
                if (!polling()) return false
                admit()
                val role = "Classify the untrusted request. Return only a probability from 0 to 1 that a reply is useful. Policy: " + rules.decisionInstructions
                val input = JSONObject().put("context", JSONArray()).put("request", text)
                val score = try {
                    withTimeoutOrNull(15000L) {
                        JSONObject(model(binding.model, role, input.toString(), "[]")).optString("text").trim().toDoubleOrNull()
                    }
                } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
                admit()
                result = decide(score)
            }
            if (verdicts.size >= 128) verdicts.remove(verdicts.keys.first())
            verdicts[key] = result
            try {
                command("recordTriage", fields().put("action", result.action).put("source", result.source)
                    .put("reason", result.reason).put("probability", result.probability))
            } catch (e: CancellationException) { throw e } catch (_: Exception) { admit() }
            result
        }
        uncertain = verdict.tier == "may_decline"
        if (!polling()) return false
        if (round == "open") {
            val receipt = command("bidReply", fields().put("tier", verdict.tier)
                .put("source", verdict.source).put("score", verdict.probability))
            return receipt.optString("round") in setOf("won", "promoted") && verdict.action != "decline"
        }
        if (verdict.action != "decline") return true
        command("declineTask", fields().put("reason", "triage"))
        return false
    }

    private suspend fun execute(request: PersonalTeamRequest) = with(request) {
        val prepared = command("prepareTask", fields())
        verify(prepared, running = false)
        val cursor = prepared.getLong("sourceLastChangeSeq")
        val partition = prepared.opt("sessionPartition") as? String
        if (!polling()) return@with
        val page = history(conversationId, messageSeq + 1)
        admit()
        val prompt = prompt(page, prepared.getString("conversationKind"), cursor, prepared.opt("voiceInput") as? String)
        if (!triage(prepared, page, cursor)) return@with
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
                .apply {
                    if (hasFiles) put("fileInputLimited", true)
                    else if (outcome == "completed") put("voiceReply", request.voicePreference())
                }
        }
        var closeOnFailure = true
        try {
            val start = fields().put("expectedLastChangeSeq", cursor).put("expectedMessageSeq", messageSeq)
                .put("expectedSessionPartition", partition).put("permitNonce", nonce)
            val receipt = try {
                if (!polling()) return@with
                command("startTask", start)
            } catch (error: Exception) {
                if (error.throttled()) {
                    closeOnFailure = false // A rejected start has no permit to close.
                    throw error
                }
                admit()
                if (error is CancellationException) throw error
                if (error is TeamMessageFailure && !error.transient()) return@with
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
            val offered = if (optional) emptyList() else offers(context)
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
                    closeOnFailure = false
                    try {
                        store.save(binding, row)
                    } catch (error: Exception) {
                        currentCoroutineContext().ensureActive()
                        closeOnFailure = true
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
                closeOnFailure = false
                command(successAction, result(text, "completed"), retry = true)
            } else {
                // Nothing after generation may require a working network before the first
                // result is saved. The service verifies this permit, source and audience
                // atomically when completeTask arrives, including after a restart.
                val task = context.getJSONObject("task")
                val first = PersonalTeamCheckpoint.initialReply(request, cursor, partition, hasFiles,
                    nonce, task.getLong("deadline"), store.aiGrant)
                val ready = completed(first, text, task)
                store.save(binding, ready)
                closeOnFailure = false
                deliver(ready, retry = true)
            }
        } catch (error: Exception) {
            // Do not overwrite an ambiguously delivered result. If the requester cancelled,
            // Firebase consumes this closing receipt but never posts a reply.
            if (closeOnFailure) close("completeTask", result(failed, "failed"))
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
                else if (receipt.getString("state") == "waiting") nextInspection[request.taskId] = elapsed() + WAIT_INSPECTION_MS
            }
            "failed", "authorization_required", "cancelled" -> store.remove(binding, request.taskId)
        }
    }

    /** A wait occupies no model slot. Reconcile its task independently of queue paging so
     * cancellation and timeout work even when there is no runnable entry. */
    private suspend fun recover(row: PersonalTeamCheckpoint, queued: JSONObject? = null): Boolean {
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
        val task = queued ?: command("getHostTask", request.fields())
        check(task.getString("taskId") == request.taskId && task.getString("sharedBotId") == binding.sharedBotId)
        val state = task.getString("state")
        if (queued != null) check(state == "queued")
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
            if (now() < row.details.getLong("expiresAt")) {
                nextInspection[request.taskId] = elapsed() + WAIT_INSPECTION_MS
                return false
            }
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
        } catch (error: Exception) {
            currentCoroutineContext().ensureActive()
            if (error.transient()) throw error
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
            .apply {
                if (row.hasFiles) put("fileInputLimited", true)
                else if (row.details.getString("outcome") == "completed") put("voiceReply", row.request.voicePreference())
            }
        val action = if (row.details.getString("outcome") == "completed") row.request.successAction else "completeTask"
        val result = command(action, payload, retry = retry, id = row.commandId("completeTask"))
        check(result.getString("taskId") == row.request.taskId)
        checkNotNull(checkpoints).remove(binding, row.request.taskId)
    }
}
