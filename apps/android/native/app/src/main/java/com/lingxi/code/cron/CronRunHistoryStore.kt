package com.lingxi.code.cron

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.UUID

internal const val MAX_CRON_RUNS_PER_TASK = 20
internal const val MAX_CRON_RUNS_TOTAL = 500
internal const val MAX_CRON_RESULT_BYTES = 256 * 1024

/**
 * App-private, atomic run-history index. History is intentionally separate from
 * Engine session transcripts. Each result links to its real conversation; the
 * compact generated-session index outlives bounded run-history retention.
 */
internal class CronRunHistoryStore(
    private val historyRoot: File,
    private val now: () -> Long = System::currentTimeMillis,
    private val newId: () -> String = { UUID.randomUUID().toString().lowercase() },
    private val atomicWriter: com.lingxi.code.project.ProjectAtomicWriter = com.lingxi.code.project.DefaultProjectAtomicWriter(),
) {
    private val indexFile = File(historyRoot, "index.json")
    private val backupFile = File(historyRoot, "index.last-good.json")
    private val sessionsFile = File(historyRoot, "sessions.json")
    // Serialize history read/modify/write without holding the navigation gate.
    // Newly introduced receipts separately reserve their UUIDs below.
    private val lock = historyLock
    private var receiptWriteToken: Long? = null
    private val rootKey = historyRoot.absoluteFile.normalize().path

    init {
        historyRoot.mkdirs()
    }

    fun records(): List<CronRunRecord> = synchronized(lock) { readLocked() }

    /** Session discovery is independent of bounded execution history. */
    fun generatedSessions(): List<CronRunRecord> = synchronized(lock) {
        (readSessionIndex() + readLocked()).filter { it.sessionId != null }
            .sortedByDescending(CronRunRecord::triggeredAtMs)
            .distinctBy(CronRunRecord::sessionIdentityKey)
    }

    private fun readSessionIndex(): List<CronRunRecord> = readRequiredWhenObserved(sessionsFile, observedSessionIndexes)

    /** Read both sources before any new owner claim; never repair or hide damage. */
    fun validatedOwnerReceipts(): List<CronRunRecord> {
        val gate = com.lingxi.code.conversation.SessionAdmissionGate
        while (true) {
            val version = gate.receiptVersion()
            val read = runCatching {
                val history = readLocked()
                val sessions = readSessionIndex()
                check(sessionsFile.isFile || history.none { it.sessionId != null }) { "scheduled session index is missing" }
                validateReceipts(history + sessions)
            }
            if (version == gate.receiptVersion()) return read.getOrThrow()
        }
    }

    /** Fence only newly mirrored UUIDs while their durable files are staged. */
    internal fun <T> withReceiptReservations(discovered: List<CronRunRecord>, cronToken: Long? = null, block: () -> T): T = synchronized(lock) {
        // Keep conflicting existing receipts visible for recovery. Validation at
        // the admission boundary will reject them without erasing evidence.
        val existing = (readSessionIndex() + readLocked()).filter { it.sessionId != null }
            .mapTo(mutableSetOf(), CronRunRecord::sessionIdentityKey)
        val newReceipts = validateReceipts(discovered).filter { it.sessionIdentityKey() !in existing }
        if (newReceipts.isEmpty()) return@synchronized block()
        check(receiptWriteToken == null) { "Nested scheduled receipt publication" }
        val gate = com.lingxi.code.conversation.SessionAdmissionGate
        val identities = newReceipts.mapTo(mutableSetOf()) { receipt ->
            com.lingxi.code.conversation.SessionAdmissionGate.ReceiptIdentity(
                com.lingxi.code.model.canonicalSessionId(checkNotNull(receipt.sessionId)),
                checkNotNull(receipt.sessionScopeKey), com.lingxi.code.model.sessionModeFromWireValue(checkNotNull(receipt.sessionMode)),
                checkNotNull(receipt.sessionTranscriptPath))
        }
        val token = checkNotNull(gate.beginReceiptWrite(identities, cronToken)) { "Scheduled owner is being claimed" }
        receiptWriteToken = token
        try {
            block()
        } finally {
            receiptWriteToken = null
            gate.finishReceiptWrite(token)
        }
    }

    private fun validateReceipts(records: List<CronRunRecord>): List<CronRunRecord> {
        records.forEach { run ->
            val parts = listOf(run.sessionId, run.sessionTranscriptPath, run.sessionMode, run.sessionScopeKey)
            check(parts.all { it == null } || parts.all { it != null }) { "scheduled session receipt is incomplete" }
        }
        val receipts = records.filter { it.sessionId != null }
        receipts.forEach { run ->
            validateCronOwnerIdentity(CronOwnerIdentity(checkNotNull(run.sessionId),
                checkNotNull(run.sessionTranscriptPath), checkNotNull(run.sessionMode), checkNotNull(run.sessionScopeKey)))
        }
        receipts.groupBy { com.lingxi.code.model.canonicalSessionId(checkNotNull(it.sessionId)) }.forEach { (id, group) ->
            check(group.map { Triple(it.sessionScopeKey, it.sessionMode, it.sessionTranscriptPath) }.distinct().size == 1) {
                "scheduled session $id has conflicting owners or transcript identities"
            }
        }
        return receipts.distinctBy(CronRunRecord::sessionIdentityKey)
    }

    /** Reconcile committed SDK runs, including a crash before Android mirrored them. */
    fun mergeSdkOwnerReceipts(discovered: List<CronRunRecord>) = synchronized(lock) {
        val history = readLocked()
        val previous = readSessionIndex()
        check(sessionsFile.isFile || history.none { it.sessionId != null }) { "scheduled session index is missing" }
        val validated = validateReceipts(history + previous + discovered)
        val known = previous.mapTo(mutableSetOf(), CronRunRecord::sessionIdentityKey)
        if (validated.none { it.sessionIdentityKey() !in known }) return@synchronized
        if (!indexFile.exists()) writeLocked(history)
        val combined = (previous + history.filter { it.sessionId != null } + discovered).sortedByDescending(CronRunRecord::triggeredAtMs)
            .distinctBy(CronRunRecord::sessionIdentityKey).map { it.copy(resultText = null, errorMessage = null) }
        atomicWrite(sessionsFile, encode(combined))
        observedSessionIndexes += rootKey
    }

    private fun readRequiredWhenObserved(target: File, observed: MutableSet<String>): List<CronRunRecord> {
        val exists = target.exists() || Files.isSymbolicLink(target.toPath())
        if (!exists) {
            check(rootKey !in observed) { "scheduled index ${target.name} is missing" }
            return emptyList()
        }
        check(target.isFile && !Files.isSymbolicLink(target.toPath())) { "scheduled index ${target.name} is unavailable" }
        val records = decode(target.readText(Charsets.UTF_8))
        observed += rootKey
        return records
    }


    fun record(runId: String): CronRunRecord? =
        synchronized(lock) { readLocked().firstOrNull { it.runId == runId } }

    /**
     * Atomically claims an occurrence. A task may have one running and one coalesced queued run,
     * so repeated Alarm broadcasts/watchdog passes cannot build a duplicate.
     */
    fun enqueue(
        scope: CronScope,
        taskId: String,
        prompt: String,
        scheduledAtMs: Long,
        triggeredAtMs: Long = now(),
        manual: Boolean = false,
        notificationPolicy: String = "none",
    ): CronRunRecord? = synchronized(lock) {
        // Only a task with an explicit policy can authorize delivery after a restart.
        require(notificationPolicy in setOf("all", "failed", "none"))
        val current = readLocked()
        if (current.any {
                it.scopeId == scope.scopeId && it.taskId == taskId &&
                    (it.status == CronRunStatus.Queued || it.scheduledAtMs == scheduledAtMs)
            }) {
            return@synchronized null
        }
        val record = CronRunRecord(
            runId = newId(),
            taskId = taskId,
            scopeId = scope.scopeId,
            projectId = scope.projectId,
            projectName = scope.projectName,
            prompt = prompt,
            scheduledAtMs = scheduledAtMs,
            triggeredAtMs = triggeredAtMs,
            manual = manual,
            notificationPolicy = notificationPolicy,
        )
        writeLocked(current + record)
        record
    }

    fun markRunning(runId: String, attempt: Int): CronRunRecord? =
        update(runId) {
            if (it.status.isTerminal) it else it.copy(
                status = CronRunStatus.Running,
                startedAtMs = it.startedAtMs ?: now(),
                attempt = maxOf(it.attempt, attempt),
                errorMessage = null,
            )
        }

    fun markRetry(runId: String, attempt: Int, message: String): CronRunRecord? = synchronized(lock) {
        val current = readLocked()
        val target = current.firstOrNull { it.runId == runId } ?: return@synchronized null
        if (target.status.isTerminal) return@synchronized target
        val queued = target.copy(
            status = CronRunStatus.Queued,
            // WorkManager attempt counts restart for each busy wake's new job.
            // The persisted attempt also guards stale wakes and cannot rewind.
            attempt = maxOf(target.attempt, attempt),
            errorMessage = truncateUtf8(message, MAX_CRON_RESULT_BYTES),
        )
        // A later occurrence may have queued while this run was checking its
        // target. Match native busy coalescing: retry this stable run ID once.
        writeLocked(current.map { record ->
            when {
                record.runId == runId -> queued
                record.scopeId == target.scopeId && record.taskId == target.taskId && record.status == CronRunStatus.Queued ->
                    record.copy(status = CronRunStatus.Cancelled, finishedAtMs = now(), errorMessage = "Coalesced with an earlier queued execution")
                else -> record
            }
        })
        queued
    }

    /** Close only a started run that has no native result. A confirmed terminal
     * result or an independently parked retry may already have won the race. */
    fun markInterruptedWithoutReceipt(runId: String): CronRunRecord? =
        update(runId) {
            if (it.status != CronRunStatus.Running) it else it.copy(
                status = CronRunStatus.Interrupted,
                finishedAtMs = now(),
                errorMessage = "Execution was interrupted; it will not be replayed",
                notificationPolicy = "none",
            )
        }

    fun markTerminal(
        runId: String,
        status: CronRunStatus,
        resultText: String? = null,
        errorMessage: String? = null,
        finishedAtMs: Long? = null,
    ): CronRunRecord? {
        require(status.isTerminal)
        return update(runId) {
            if (it.status.isTerminal) it else it.copy(
                status = status,
                startedAtMs = it.startedAtMs ?: now(),
                finishedAtMs = finishedAtMs ?: now(),
                resultText = resultText?.let { text -> truncateUtf8(text, MAX_CRON_RESULT_BYTES) },
                errorMessage = errorMessage?.let { text -> truncateUtf8(text, MAX_CRON_RESULT_BYTES) },
            )
        }
    }

    fun unfinished(scopeId: String, taskId: String): CronRunRecord? =
        synchronized(lock) {
            readLocked().firstOrNull {
                it.scopeId == scopeId && it.taskId == taskId && !it.status.isTerminal
            }
        }

    fun cancelUnfinished(scopeId: String, taskId: String, message: String): List<CronRunRecord> =
        synchronized(lock) {
            val current = readLocked()
            val cancelled = mutableListOf<CronRunRecord>()
            val next = current.map { record ->
                if (record.scopeId == scopeId && record.taskId == taskId && !record.status.isTerminal) {
                    record.copy(
                        status = CronRunStatus.Cancelled,
                        startedAtMs = record.startedAtMs ?: now(),
                        finishedAtMs = now(),
                        errorMessage = truncateUtf8(message, MAX_CRON_RESULT_BYTES),
                    ).also(cancelled::add)
                } else {
                    record
                }
            }
            if (cancelled.isNotEmpty()) writeLocked(next)
            cancelled
        }

    fun attachExecution(runId: String, sessionId: String? = null, model: String? = null,
        sessionTranscriptPath: String? = null, sessionMode: String? = null, sessionScopeKey: String? = null): CronRunRecord? = update(runId) {
        if (it.sessionId != null) {
            require(sessionId == null || com.lingxi.code.model.canonicalSessionId(sessionId) == com.lingxi.code.model.canonicalSessionId(it.sessionId))
            require(sessionTranscriptPath == null || sessionTranscriptPath == it.sessionTranscriptPath)
            require(sessionMode == null || sessionMode == it.sessionMode)
            require(sessionScopeKey == null || sessionScopeKey == it.sessionScopeKey)
        }
        val next = it.copy(sessionId = sessionId ?: it.sessionId, model = model ?: it.model,
            sessionTranscriptPath = sessionTranscriptPath ?: it.sessionTranscriptPath,
            sessionMode = sessionMode ?: it.sessionMode, sessionScopeKey = sessionScopeKey ?: it.sessionScopeKey)
        validateReceipts(listOf(next))
        next
    }

    /** Reserve delivery durably before posting; process recovery never repeats a notification. */
    fun claimNotification(runId: String): Boolean = synchronized(lock) {
        val record = readLocked().firstOrNull { it.runId == runId } ?: return@synchronized false
        if (record.notificationDelivered || !shouldNotifyCronRun(record.notificationPolicy, record.status)) return@synchronized false
        update(runId) { it.copy(notificationDelivered = true) }
        true
    }

    /** Undo a claim whose notification never reached the shade, so recovery can retry it. */
    fun releaseNotificationClaim(runId: String) {
        synchronized(lock) { update(runId) { it.copy(notificationDelivered = false) } }
    }

    /** Recover notification delivery without dispatching or consulting mutable task settings. */
    fun postPendingNotifications(
        runId: String? = null,
        onFailure: (Exception) -> Unit = { throw it },
        post: (CronRunRecord) -> Unit,
    ) {
        for (record in records()) {
            if (record.notificationDelivered || (runId != null && record.runId != runId)) continue
            try {
                if (shouldNotifyCronRun(record.notificationPolicy, record.status) &&
                    claimNotification(record.runId)) {
                    // The claim is durable, so `post` MUST release it again when
                    // the notification does not actually reach the shade —
                    // otherwise the result is marked delivered forever and this
                    // very recovery path skips it (see `releaseNotificationClaim`).
                    try {
                        post(record)
                    } catch (error: Exception) {
                        releaseNotificationClaim(record.runId)
                        throw error
                    }
                }
            } catch (error: Exception) {
                onFailure(error)
            }
        }
    }

    fun cancelQueued(scopeId: String, taskId: String) {
        records().filter { it.scopeId == scopeId && it.taskId == taskId && it.status == CronRunStatus.Queued }
            .forEach { markTerminal(it.runId, CronRunStatus.Cancelled, errorMessage = "Task is paused or completed") }
    }

    private fun update(
        runId: String,
        transform: (CronRunRecord) -> CronRunRecord,
    ): CronRunRecord? = synchronized(lock) {
        val current = readLocked()
        val index = current.indexOfFirst { it.runId == runId }
        if (index < 0) return@synchronized null
        val nextRecord = transform(current[index])
        val next = current.toMutableList().also { it[index] = nextRecord }
        withReceiptReservations(listOf(nextRecord)) { writeLocked(next) }
        nextRecord
    }

    private fun readLocked(): List<CronRunRecord> {
        if (!indexFile.exists() && !Files.isSymbolicLink(indexFile.toPath())) {
            check(!backupFile.exists() && !sessionsFile.exists()) { "scheduled history index is missing" }
        }
        return readRequiredWhenObserved(indexFile, observedHistoryIndexes)
    }

    private fun writeLocked(records: List<CronRunRecord>) {
        historyRoot.mkdirs()
        val previousSessions = readSessionIndex()
        val retained = retainCronHistory(records)
        val text = encode(retained)
        decode(text)
        // A sidecar write failure is surfaced, retaining the already-written
        // primary and all old session identities for explicit recovery.
        atomicWrite(indexFile, text)
        val sessions = (records.filter { it.sessionId != null } + previousSessions)
            .sortedByDescending(CronRunRecord::triggeredAtMs)
            .distinctBy(CronRunRecord::sessionIdentityKey)
            .map { it.copy(resultText = null, errorMessage = null) }
        atomicWrite(sessionsFile, encode(sessions))
        observedHistoryIndexes += rootKey
        observedSessionIndexes += rootKey
        // A second atomic file gives checksum-verified recovery if external
        // storage corruption damages the primary after its rename.
        runCatching { atomicWrite(backupFile, text) }
    }

    companion object {
        private val historyLock = Any()
        private val observedHistoryIndexes = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        private val observedSessionIndexes = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    }

    private fun atomicWrite(target: File, text: String) {
        val token = receiptWriteToken
        if (token == null) atomicWriter.write(target, text) { staged -> decode(staged) }
        else atomicWriter.writeGuarded(target, text, { staged -> decode(staged) }) { commit ->
            val gate = com.lingxi.code.conversation.SessionAdmissionGate
            synchronized(gate.lock) {
                check(gate.permitsReceiptWrite(token)) { "Scheduled owner changed before publication" }
                commit()
                gate.noteReceiptPublication(token)
            }
        }
    }

    private fun encode(records: List<CronRunRecord>): String {
        val payload = JSONObject()
            .put("version", 1)
            .put(
                "runs",
                JSONArray().also { array ->
                records.sortedByDescending(CronRunRecord::triggeredAtMs).forEach { run ->
                    array.put(
                        JSONObject()
                            .put("runId", run.runId)
                            .put("taskId", run.taskId)
                            .put("scopeId", run.scopeId)
                            .put("projectId", run.projectId)
                            .put("projectName", run.projectName)
                            .put("prompt", run.prompt)
                            .put("scheduledAtMs", run.scheduledAtMs)
                            .put("triggeredAtMs", run.triggeredAtMs)
                            .put("startedAtMs", run.startedAtMs)
                            .put("finishedAtMs", run.finishedAtMs)
                            .put("status", run.status.name)
                            .put("attempt", run.attempt)
                            .put("resultText", run.resultText)
                            .put("errorMessage", run.errorMessage)
                            .put("sessionId", run.sessionId)
                            .put("sessionTranscriptPath", run.sessionTranscriptPath)
                            .put("sessionMode", run.sessionMode)
                            .put("sessionScopeKey", run.sessionScopeKey)
                            .put("model", run.model)
                            .put("notificationPolicy", run.notificationPolicy)
                            .put("notificationDelivered", run.notificationDelivered)
                            .put("manual", run.manual),
                    )
                }
            },
            )
            .toString()
        return JSONObject()
            .put("version", 2)
            .put("payload", payload)
            .put("sha256", sha256(payload))
            .toString(2)
    }

    private fun decode(text: String): List<CronRunRecord> {
        val envelope = JSONObject(text)
        require(envelope.getInt("version") == 2) { "unsupported cron history format" }
        val payload = envelope.getString("payload")
        require(envelope.getString("sha256") == sha256(payload)) { "cron history checksum mismatch" }
        val root = JSONObject(payload)
        require(root.getInt("version") == 1)
        val array = root.getJSONArray("runs")
        return (0 until array.length()).map { index ->
            val run = array.getJSONObject(index)
            CronRunRecord(
                runId = run.getString("runId"),
                taskId = run.getString("taskId"),
                scopeId = run.getString("scopeId"),
                projectId = run.nullableString("projectId"),
                projectName = run.getString("projectName"),
                prompt = run.getString("prompt"),
                scheduledAtMs = run.getLong("scheduledAtMs"),
                triggeredAtMs = run.getLong("triggeredAtMs"),
                startedAtMs = run.nullableLong("startedAtMs"),
                finishedAtMs = run.nullableLong("finishedAtMs"),
                status = CronRunStatus.valueOf(run.getString("status")),
                attempt = run.getInt("attempt"),
                resultText = run.nullableString("resultText"),
                errorMessage = run.nullableString("errorMessage"),
                manual = run.getBoolean("manual"),
                sessionId = run.nullableString("sessionId"),
                sessionTranscriptPath = run.nullableString("sessionTranscriptPath"),
                sessionMode = run.nullableString("sessionMode"),
                sessionScopeKey = run.nullableString("sessionScopeKey"),
                model = run.nullableString("model"),
                notificationPolicy = run.getString("notificationPolicy").also { require(it in setOf("all", "failed", "none")) },
                notificationDelivered = run.getBoolean("notificationDelivered"),
            )
        }.distinctBy(CronRunRecord::runId)
    }
}

private fun CronRunRecord.sessionIdentityKey() =
    listOf(scopeId, sessionId, sessionTranscriptPath, sessionMode, sessionScopeKey)

private fun sha256(value: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { byte ->
            val valueByte = byte.toInt() and 0xff
            "${HEX_DIGITS[valueByte ushr 4]}${HEX_DIGITS[valueByte and 0x0f]}"
        }

private const val HEX_DIGITS = "0123456789abcdef"

internal fun retainCronHistory(
    records: List<CronRunRecord>,
    perTaskLimit: Int = MAX_CRON_RUNS_PER_TASK,
    totalLimit: Int = MAX_CRON_RUNS_TOTAL,
): List<CronRunRecord> {
    require(perTaskLimit > 0 && totalLimit > 0)
    val active = records
        .filterNot { it.status.isTerminal }
        .distinctBy(CronRunRecord::runId)
        .sortedByDescending(CronRunRecord::triggeredAtMs)
    val perTask = mutableMapOf<Pair<String, String>, Int>()
    active.forEach { record ->
        val key = record.scopeId to record.taskId
        perTask[key] = (perTask[key] ?: 0) + 1
    }
    val terminalLimit = maxOf(0, totalLimit - active.size)
    val retainedTerminal = ArrayList<CronRunRecord>(minOf(records.size, terminalLimit))
    for (record in records.asSequence()
        .filter { it.status.isTerminal }
        .distinctBy(CronRunRecord::runId)
        .sortedByDescending(CronRunRecord::triggeredAtMs)
    ) {
        if (retainedTerminal.size >= terminalLimit) break
        val key = record.scopeId to record.taskId
        val count = perTask[key] ?: 0
        if (count >= perTaskLimit) continue
        retainedTerminal += record
        perTask[key] = count + 1
    }
    return (active + retainedTerminal).sortedByDescending(CronRunRecord::triggeredAtMs)
}

internal fun truncateUtf8(value: String, maxBytes: Int): String {
    require(maxBytes >= 0)
    if (value.toByteArray(Charsets.UTF_8).size <= maxBytes) return value
    var low = 0
    var high = value.length
    while (low < high) {
        val middle = (low + high + 1) ushr 1
        val candidate = value.substring(0, middle)
        if (candidate.toByteArray(Charsets.UTF_8).size <= maxBytes) {
            low = middle
        } else {
            high = middle - 1
        }
    }
    var end = low
    if (end > 0 && end < value.length &&
        Character.isHighSurrogate(value[end - 1]) &&
        Character.isLowSurrogate(value[end])
    ) {
        end -= 1
    }
    return value.substring(0, end)
}

private fun JSONObject.nullableString(name: String): String? =
    if (!has(name) || isNull(name)) null else getString(name)

private fun JSONObject.nullableLong(name: String): Long? =
    if (!has(name) || isNull(name)) null else getLong(name)
