package com.lingxi.code.teams

import org.json.JSONArray
import org.json.JSONObject

/** Desktop packages/teams/task-report.ts. Only the allowlisted summary leaves this builder. */
internal class TeamTaskReport(private val viewer: TeamMemberRef, private val generatedAt: Long) {
    private val cursors = mutableSetOf<String>()
    private val tasks = mutableMapOf<String, TeamTask>()

    fun add(page: List<TeamTask>, next: String?) {
        if (next != null && (next.isBlank() || !cursors.add(next))) throw TeamMessageFailure("TASK_REPORT_CURSOR_LOOP")
        for (task in page) if (task.requester == viewer) tasks[task.taskId] = task
    }

    private fun cell(value: Any?): String {
        val text = value?.toString().orEmpty()
        val prefix = if (text.trimStart().firstOrNull()?.let { it in "=+@-" } == true) "'" else ""
        return "\"" + prefix + text.replace("\"", "\"\"") + "\""
    }

    fun bytes(csv: Boolean): ByteArray {
        val rows = JSONArray()
        val table = StringBuilder("\uFEFF")
        if (csv) table.append(listOf("taskId", "state", "createdAt", "deadline", "activeSpentMs", "hasReply", "hasArtifact",
            "usageStatus", "inputTokens", "outputTokens", "costMicros", "currency").joinToString(",") { cell(it) })
        var missing = 0
        var partial = 0
        var complete = 0
        var unpriced = 0
        val costs = sortedMapOf<String, Double>()
        for (task in tasks.values.sortedWith(compareByDescending<TeamTask> { it.createdAt }.thenBy { it.taskId })) {
            val usage = task.usage?.takeIf { it.status == "complete" || it.status == "partial" }
            val status = usage?.status ?: "missing"
            val currency = usage?.currency?.takeIf { it.isNotBlank() }
            val cost = usage?.costMicros?.takeIf { it.isFinite() }
            val hasReply = !task.replyId.isNullOrEmpty()
            val hasArtifact = !task.artifactId.isNullOrEmpty()
            if (csv) {
                val cells = listOf(task.taskId, task.state, task.createdAt, task.deadline, task.activeSpentMs, hasReply, hasArtifact,
                    status, usage?.inputTokens, usage?.outputTokens, cost, currency)
                table.append("\r\n").append(cells.joinToString(",") { cell(it) })
                continue
            }
            when (status) { "complete" -> complete++; "partial" -> partial++; else -> missing++ }
            if (cost == null || currency == null) unpriced++
            else if (status == "complete") costs[currency] = (costs[currency] ?: 0.0) + cost
            val usageJSON = JSONObject().put("status", status)
            if (usage != null) usageJSON.put("inputTokens", usage.inputTokens).put("outputTokens", usage.outputTokens)
                .put("costMicros", cost).put("currency", currency)
            rows.put(JSONObject().put("taskId", task.taskId).put("state", task.state).put("createdAt", task.createdAt)
                .put("deadline", task.deadline).put("activeSpentMs", task.activeSpentMs).put("hasReply", hasReply)
                .put("hasArtifact", hasArtifact).put("usage", usageJSON))
        }
        if (csv) return table.toString().toByteArray()
        val totals = JSONObject().put("tasks", rows.length()).put("missingUsage", missing).put("partialUsage", partial)
            .put("completeUsage", complete).put("unpricedUsage", unpriced).put("completeCostMicrosByCurrency", JSONObject(costs))
        return JSONObject().put("schemaVersion", 1).put("scope", "own-current-membership").put("generatedAt", generatedAt)
            .put("tasks", rows).put("totals", totals).toString(2).toByteArray()
    }
}
