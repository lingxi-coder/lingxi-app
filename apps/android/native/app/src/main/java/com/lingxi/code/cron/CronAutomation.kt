package com.lingxi.code.cron

import com.lingxi.code.bindings.runtime.CronTaskDto
import com.lingxi.code.bindings.client.ReasoningSelectionDto
import org.json.JSONObject
import com.lingxi.code.model.canonicalSessionId

/** Versioned engine metadata. Preserve unknown fields when editing known settings. */
data class CronAutomation(val json: String) {
    /** Parsed once. Every property below used to re-parse the whole blob, and
     * the task list reads several of them per row inside a filter that re-runs
     * on each keystroke. `change` still takes a fresh copy, because `put`
     * mutates the object it is called on. */
    private val parsed: JSONObject by lazy { JSONObject(json) }
    private fun value() = JSONObject(json)
    val status: String get() = parsed.getString("status")
    val statusReason: String? get() = parsed.optString("statusReason").takeIf { it.isNotBlank() && it != "null" }
    val name: String get() = parsed.optString("name", "").let { if (it == "null") "" else it }
    val model: String get() = parsed.optString("model", "")
    val runMode: String get() = parsed.getString("runMode")
    val targetSessionId: String get() = parsed.optString("targetSessionId", "").let { if (it == "null") "" else it }
    val targetSessionTranscriptPath: String get() = parsed.optString("targetSessionTranscriptPath", "").let { if (it == "null") "" else it }
    val targetSessionMode: String get() = parsed.optString("targetSessionMode", "").let { if (it == "null") "" else it }
    val targetSessionScopeKey: String get() = parsed.optString("targetSessionScopeKey", "").let { if (it == "null") "" else it }
    val sessionMode: String get() = parsed.optString("sessionMode", "").let { if (it == "null") "" else it }
    val sessionScopeKey: String get() = parsed.optString("sessionScopeKey", "").let { if (it == "null") "" else it }
    val notificationPolicy: String get() = parsed.getString("notificationPolicy")
    val reasoningJson: String get() {
        val source = parsed.getJSONObject("reasoning")
        val canonical = JSONObject().put("type", source.getString("type"))
        when (source.optString("type")) {
            "level" -> canonical.put("id", source.optString("id"))
            "token_budget" -> canonical.put("tokens", source.optLong("tokens"))
        }
        return canonical.toString()
    }
    val reasoningLabel: String get() {
        val selection = JSONObject(reasoningJson)
        return when (selection.optString("type")) {
            "disabled" -> "Off"
            "enabled" -> "On"
            "level" -> selection.optString("id").replaceFirstChar { it.uppercase() }
            "token_budget" -> "${selection.optLong("tokens")} tokens"
            else -> "Automatic"
        }
    }
    fun change(key: String, newValue: Any?): CronAutomation =
        CronAutomation(value().put(key, newValue).toString())
    fun withReasoning(selection: ReasoningSelectionDto): CronAutomation = change("reasoning", reasoningJson(selection))
    internal fun withPauseState(paused: Boolean, reason: String? = null): CronAutomation? {
        if (status != (if (paused) "active" else "paused") || parsed.optInt("version") != 2) return null
        return change("status", if (paused) "paused" else "active")
            .change("statusReason", reason.takeIf { paused })
    }
    internal fun usesSession(sessionId: String): Boolean {
        val linked = when (runMode) {
            "selected_session" -> targetSessionId
            "task_session" -> parsed.optString("ownedSessionId")
            else -> return false
        }
        val id = canonicalSessionId(linked)
        return id.isNotBlank() && id == canonicalSessionId(sessionId)
    }
    internal fun selectingModel(
        reference: String,
        supported: List<ReasoningSelectionDto>,
        providerDefault: ReasoningSelectionDto,
    ): CronAutomation {
        if (reference == model) return this
        val updated = change("model", reference)
        val current = reasoningJson
        return if (supported.any { reasoningJson(it).toString() == current }) updated
        else updated.withReasoning(providerDefault)
    }
    fun clearOwnedSession(): CronAutomation = change("ownedSessionId", null).change("ownedSessionTranscriptPath", null)
        .change("ownedSessionMode", null).change("ownedSessionScopeKey", null)
    fun copied(): CronAutomation = change("status", "active").change("statusReason", null)
        .clearOwnedSession().clearTarget().change("runMode", "new_session")
        .change("runs", org.json.JSONArray())
    companion object {
        fun from(task: CronTaskDto): CronAutomation {
            val config = CronAutomation(requireNotNull(task.automationJson) { "Missing scheduled task configuration" })
            require(config.parsed.getInt("version") == 2) { "Unsupported scheduled task configuration" }
            require(config.parsed.getJSONObject("reasoning").getString("type").isNotBlank())
            return config
        }
        fun defaults(model: String): CronAutomation = CronAutomation(
            JSONObject().put("version", 2).put("model", model)
                .put("status", "active").put("runMode", "new_session")
                .put("notificationPolicy", "all").put("reasoning", reasoningJson(ReasoningSelectionDto.Automatic))
                .put("runs", org.json.JSONArray()).toString(),
        )
    }
}

internal fun reasoningJson(selection: ReasoningSelectionDto): JSONObject = JSONObject().apply {
    when (selection) {
        is ReasoningSelectionDto.Automatic -> put("type", "automatic")
        is ReasoningSelectionDto.Disabled -> put("type", "disabled")
        is ReasoningSelectionDto.Enabled -> put("type", "enabled")
        is ReasoningSelectionDto.Level -> { put("type", "level"); put("id", selection.id) }
        is ReasoningSelectionDto.TokenBudget -> { put("type", "token_budget"); put("tokens", selection.tokens.toLong()) }
    }
}

internal fun CronTaskDto.isExpired(nowMs: Long = System.currentTimeMillis()): Boolean =
    expiresAtMs?.let { it <= nowMs.toULong() } == true

internal fun CronTaskDto.isActive(): Boolean = !isExpired() && CronAutomation.from(this).status == "active"

internal data class NativeCronTerminal(
    val status: CronRunStatus,
    val model: String?,
    val sessionId: String?,
    val sessionTranscriptPath: String?,
    val sessionMode: String?,
    val sessionScopeKey: String?,
    val summary: String?,
    val error: String?,
    val finishedAtMs: Long?,
)

/** A finished one-shot no longer appears in the due list; inspect its durable run journal. */
internal fun CronAutomation.terminalFor(record: CronRunRecord): NativeCronTerminal? {
    val runs = JSONObject(json).getJSONArray("runs")
    return (runs.length() - 1 downTo 0).firstNotNullOfOrNull { index ->
        val run = runs.getJSONObject(index)
        val scheduledAt = run.optLong("scheduledAt", -1)
        val hasManualOccurrence = run.has("manualOccurrenceAt") && !run.isNull("manualOccurrenceAt")
        val matches = if (record.manual) {
            hasManualOccurrence && run.optLong("manualOccurrenceAt", -1) == record.scheduledAtMs
        } else {
            !hasManualOccurrence && !run.optString("id").startsWith("${record.taskId}-manual-") &&
                scheduledAt == record.scheduledAtMs
        }
        if (!matches) return@firstNotNullOfOrNull null
        val status = when (run.optString("status")) {
            "succeeded" -> CronRunStatus.Succeeded
            "failed" -> CronRunStatus.Failed
            "cancelled" -> CronRunStatus.Cancelled
            "interrupted" -> CronRunStatus.Interrupted
            "outcome_unknown" -> CronRunStatus.OutcomeUnknown
            else -> return@firstNotNullOfOrNull null
        }
        fun optional(key: String): String? = run.optString(key).takeIf { it.isNotBlank() && it != "null" }
        NativeCronTerminal(status, optional("model"), optional("sessionId"), optional("sessionTranscriptPath"),
            optional("sessionMode"), optional("sessionScopeKey"), optional("summary"), optional("error"),
            run.optLong("finishedAt").takeIf { it > 0 })
    }
}
