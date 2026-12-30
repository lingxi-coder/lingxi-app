package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.SessionAgentSummaryDto
import com.lingxi.code.bindings.client.CoordinatorWorkerDto
import com.lingxi.code.bindings.client.TaskRowDto
import com.lingxi.code.bindings.client.TaskStatusDto
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R

data class BackgroundTaskUi(
    val taskId: String,
    val taskType: String,
    val description: String,
    val status: TaskStatusDto,
    val startedAtMs: ULong?,
    /**
     * Terminal failure reason reported by the engine (`TaskRowDto.error` /
     * `TaskStatusChanged.error`). Only a FAILED row carries one. This is the
     * only surface a user who has moved to another session can still learn the
     * reason from: the transient status line is suppressed for a non-visible
     * origin session, while the refreshed row list still carries `error`.
     */
    val error: String? = null,
)

data class SessionAgentUi(
    val agentId: String,
    val name: String,
    val agentType: String,
    val model: String?,
    val status: String,
    val latestActivity: String?,
    val reportDelivery: String? = null,
)

/** The coordinator owns the worker lifecycle. Roster snapshots supply the
 * model, activity and report delivery, which the worker event does not carry. */
private fun CoordinatorWorkerDto.overlay(summary: SessionAgentUi?) = SessionAgentUi(
    agentId = agentId,
    name = name,
    agentType = agentType,
    status = if (status == "working") "running" else status,
    model = summary?.model,
    latestActivity = summary?.latestActivity,
    reportDelivery = summary?.reportDelivery,
)

internal fun ChatState.withCoordinatorWorker(worker: CoordinatorWorkerDto): ChatState {
    if (worker.agentId.isBlank() || worker.agentId == "main" || sessionTransitioning) return this
    val next = sessionAgents.associateByTo(linkedMapOf()) { it.agentId }
    next[worker.agentId] = worker.overlay(next[worker.agentId])
    return copy(coordinatorWorkers = coordinatorWorkers + (worker.agentId to worker), sessionAgents = next.values.toList())
}

private val terminalWorkers = setOf("completed", "failed", "killed", "cancelled")

internal fun ChatState.withSessionAgents(incoming: List<SessionAgentSummaryDto>, replace: Boolean): ChatState {
    if (sessionTransitioning) return this
    val previous = sessionAgents.associateBy { it.agentId }
    val next = if (replace) linkedMapOf<String, SessionAgentUi>() else previous.toMutableMap()
    for (agent in incoming) {
        val summary = agent.toSessionAgentUi()
        next[agent.agentId] = coordinatorWorkers[agent.agentId]?.overlay(summary) ?: summary
    }
    if (replace) {
        sessionAgents.filter { it.agentType == "side_question" }.forEach { next[it.agentId] = it }
        for ((id, worker) in coordinatorWorkers) {
            if (id !in next && worker.status !in terminalWorkers) next[id] = worker.overlay(previous[id])
        }
    }
    return copy(sessionAgents = next.values.toList())
}

fun TaskRowDto.toBackgroundTaskUi(): BackgroundTaskUi = BackgroundTaskUi(
    taskId = taskId,
    taskType = taskType,
    description = description.displayText(),
    status = status,
    startedAtMs = startedAtMs,
    error = error,
)

fun SessionAgentSummaryDto.toSessionAgentUi(): SessionAgentUi = SessionAgentUi(
    agentId = agentId,
    name = name.displayText(),
    agentType = agentType,
    model = model,
    status = status,
    latestActivity = latestActivity?.displayText(),
    reportDelivery = reportDelivery,
)

internal fun TaskStatusDto.isAttentionStatus(): Boolean =
    this == TaskStatusDto.PAUSED || this == TaskStatusDto.FAILED

/** Execution and report receipt are separate facts. */
@Composable
fun SessionAgentUi.reportStatusText(): String? = when (reportDelivery) {
    "withheld" -> stringResource(R.string.chat_agent_report_withheld)
    "flagged" -> stringResource(R.string.chat_agent_report_flagged)
    "pending" -> stringResource(R.string.chat_agent_report_pending)
    "delivered" -> stringResource(R.string.chat_agent_report_delivered)
    else -> if (status == "completed") stringResource(R.string.chat_agent_execution_ended) else null
}

/** Execution outcome and delivery are separate, matching Desktop's transcript. */
@Composable
internal fun SessionAgentUi.transcriptStatusText(): String = when {
    status in listOf("running", "working") -> stringResource(R.string.chat_agent_started_working)
    reportDelivery in listOf("withheld", "flagged", "pending") -> reportStatusText() ?: status
    status == "completed" && reportDelivery == "delivered" -> stringResource(R.string.chat_agent_finished)
    status == "completed" && reportDelivery == null -> stringResource(R.string.chat_agent_execution_ended)
    status in listOf("failed", "error") -> stringResource(R.string.chat_status_failed)
    status == "cancelled" -> stringResource(R.string.chat_status_cancelled)
    else -> status
}

internal val BackgroundTaskUi.canStop: Boolean
    get() = status == TaskStatusDto.RUNNING || status == TaskStatusDto.PENDING

internal val BackgroundTaskUi.canMessage: Boolean
    get() = taskType == "local_agent"

/** SDK mutation receipts are independent of the main turn and may be partial. */
internal data class TaskLifecycleReceipt(
    val id: String,
    val status: TaskStatusDto,
    val type: String?,
    val description: String?,
)

internal fun taskLifecycleReceipt(json: String): TaskLifecycleReceipt? {
    val receipt = try { org.json.JSONObject(json) } catch (_: org.json.JSONException) { return null }
    val id = (receipt.opt("task_id") as? String)?.takeIf { it.isNotBlank() } ?: return null
    val type = receipt.opt("task_type") as? String
    if (receipt.opt("type") != "system" || type == "local_fusion") return null
    val wire = when (receipt.opt("subtype")) {
        "task_started" -> "running"
        "task_notification" -> receipt.opt("status")
        "task_updated" -> receipt.optJSONObject("patch")?.opt("status")
        else -> return null
    }
    val status = when (wire) {
        "pending" -> TaskStatusDto.PENDING
        "running" -> TaskStatusDto.RUNNING
        "paused" -> TaskStatusDto.PAUSED
        "completed" -> TaskStatusDto.COMPLETED
        "failed" -> TaskStatusDto.FAILED
        "killed", "cancelled", "stopped" -> TaskStatusDto.CANCELLED
        else -> return null
    }
    return TaskLifecycleReceipt(id, status, type, receipt.opt("description") as? String)
}

/** Only a matching, complete full list may retire rows missing after a reconnect. */
internal class TaskListRefresh(val sessionId: String) {
    val requestId = java.util.UUID.randomUUID().toString()
    val listed = mutableMapOf<String, TaskStatusDto>()
    val changed = mutableSetOf<String>()
    fun complete(activeCount: ULong): Boolean = listed.values.count {
        it == TaskStatusDto.PENDING || it == TaskStatusDto.RUNNING || it == TaskStatusDto.PAUSED
    }.toULong() == activeCount
}

internal data class TaskOutputSnapshot(
    val content: String, val totalLines: ULong, val truncated: Boolean, val nextOffset: ULong,
)

// Offsets count lines. Overlap the final (possibly unfinished) line on each poll.
// A rotated file or a missing page must not be concatenated to the old log.
internal fun mergeTaskOutput(
    previous: TaskOutputSnapshot?,
    chunk: com.lingxi.code.bindings.client.ClientEvent.TaskOutputChunk,
): TaskOutputSnapshot {
    var content = chunk.content
    var truncated = chunk.truncated
    val last = if (chunk.totalLines == 0uL) 0uL else chunk.totalLines - 1uL
    var next = if (truncated) 0uL else last.coerceAtMost(10_000_000uL)
    if (!truncated && last > 0uL) {
        val delimiters = content.count { it == '\n' }.toULong()
        if (last > delimiters) {
            val start = last - delimiters
            if (previous != null && start == previous.nextOffset && previous.totalLines == start + 1uL) {
                content = previous.content.substring(0, previous.content.lastIndexOf('\n') + 1) + content
                truncated = previous.truncated
            } else {
                truncated = true
                next = 0uL
            }
        }
    }
    val cut = content.length - 256 * 1024
    if (cut > 0) {
        content = content.substring(if (content[cut].isLowSurrogate()) cut + 1 else cut)
        truncated = true
    }
    return TaskOutputSnapshot(content, chunk.totalLines, truncated, next)
}
