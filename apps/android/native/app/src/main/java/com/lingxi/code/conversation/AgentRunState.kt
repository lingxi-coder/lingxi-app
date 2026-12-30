package com.lingxi.code.conversation

enum class AgentToolStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
    /** Historical invocation with no recorded result or authoritative live execution. */
    Unknown,
}

enum class AgentRunOutcome {
    Running,
    Completed,
    Failed,
    Cancelled,
    /** Restored terminal turn whose exact live outcome was not persisted. */
    Finished;

    val tone: AgentRunTone
        get() = when (this) {
            Running -> AgentRunTone.Running
            Completed -> AgentRunTone.Completed
            Failed -> AgentRunTone.Failed
            Cancelled -> AgentRunTone.Cancelled
            Finished -> AgentRunTone.Finished
        }
}

/** Unit-testable semantic color role for each terminal/live run outcome. */
enum class AgentRunTone {
    Running,
    Completed,
    Failed,
    Cancelled,
    Finished,
}

enum class AgentRunNoticeKind {
    Info,
    Warning,
    Error,
}

data class AgentToolRunState(
    val id: String,
    val tool: String,
    /** Command text for a locally synthesized shell row with no engine header. */
    val syntheticShellCommand: String? = null,
    val status: AgentToolStatus = AgentToolStatus.Running,
    val elapsedMs: Long? = null,
    /** Engine-derived start header; null when a result/heartbeat arrives without its start. */
    val header: ToolHeaderUi? = null,
    /** Engine-derived `⎿` block (`ToolUseResult.display`). Null until the call returns. */
    val display: ToolResultDisplayUi? = null,
    val planMarkdown: String? = null,
    val questionAnswers: List<AnsweredQuestion>? = null,
    val localApp: PublishedLocalApp? = null,
    val spawnedAgentId: String? = null,
    val images: List<ToolImage> = emptyList(),
) {
    /** This row as the shared [ToolCallUi] both render surfaces consume. */
    fun toToolCall(): ToolCallUi = ToolCallUi(
        id = id,
        tool = tool,
        header = header,
        display = display,
        status = status,
        syntheticShellCommand = syntheticShellCommand,
        planMarkdown = planMarkdown,
        questionAnswers = questionAnswers,
        localApp = localApp,
        images = images,
        spawnedAgentId = spawnedAgentId,
    )
}

data class AgentRunNotice(
    val text: String,
    val kind: AgentRunNoticeKind = AgentRunNoticeKind.Info,
)

data class AgentRetryState(val message: String, val attempt: Int, val maxRetries: Int)

data class AgentRunUsage(
    val inputTokens: Long,
    val outputTokens: Long,
    val cacheReadTokens: Long,
    val cacheCreationTokens: Long,
)

/**
 * The latest turn's live execution trace.
 *
 * This is deliberately UI-only state: the engine JSONL remains authoritative
 * for the conversation transcript, while transient reasoning, heartbeats and
 * retries stay visible until the next turn without being written back as fake
 * chat messages.
 *
 * [tools] is the one part that does NOT stay here. A live turn's tool calls
 * exist nowhere else — the engine keeps `ToolUse` out of the assistant message
 * it sends back — so `ChatState.settleTurn` moves them into the transcript
 * message when the turn settles, which is exactly what a resumed transcript
 * shows. What is left here afterwards is the shell rows, which have their own
 * persistent terminal cards.
 */
data class AgentRunState(
    val turnId: Long,
    val active: Boolean = true,
    val outcome: AgentRunOutcome = AgentRunOutcome.Running,
    val reasoning: String = "",
    val reasoningActive: Boolean = false,
    val reasoningTruncated: Boolean = false,
    val tools: List<AgentToolRunState> = emptyList(),
    val notices: List<AgentRunNotice> = emptyList(),
    val retry: AgentRetryState? = null,
    val usage: AgentRunUsage? = null,
    val formattedCost: String? = null,
    val activeWorkers: Int = 0,
    val teamName: String? = null,
    val revision: Int = 0,
)

internal fun AgentRunState.appendReasoning(delta: String): AgentRunState {
    if (delta.isEmpty()) {
        return if (reasoningActive) {
            this
        } else {
            copy(active = true, reasoningActive = true, revision = revision + 1)
        }
    }
    val combined = reasoning + delta
    val truncated = combined.length > MAX_REASONING_CHARS
    val shouldFollowOutput =
        reasoning.isEmpty() ||
            reasoning.length / AUTO_SCROLL_REASONING_CHARS !=
            combined.length / AUTO_SCROLL_REASONING_CHARS
    return copy(
        active = true,
        outcome = AgentRunOutcome.Running,
        reasoning = if (truncated) combined.takeLast(MAX_REASONING_CHARS) else combined,
        reasoningActive = true,
        reasoningTruncated = reasoningTruncated || truncated,
        revision = revision + if (shouldFollowOutput) 1 else 0,
    )
}

internal fun AgentRunState.markGenerating(): AgentRunState =
    if (active && outcome == AgentRunOutcome.Running && !reasoningActive) {
        this
    } else {
        copy(
            active = true,
            outcome = AgentRunOutcome.Running,
            reasoningActive = false,
            revision = revision + 1,
        )
    }

/** A heartbeat can advance an existing clock only. Keep the first exact
 * duration per second without reopening a result or interrupting reasoning. */
internal fun AgentRunState.advanceToolClock(id: String, elapsedMs: Long): AgentRunState {
    val indexed = IndexedToolRows.from(tools)
    val index = indexed.indexOfId(id)
    val tool = indexed.getOrNull(index) ?: return this
    if (tool.status != AgentToolStatus.Running || elapsedMs < 0 ||
        tool.elapsedMs?.let { it / 1000 >= elapsedMs / 1000 } == true) return this
    return copy(tools = indexed.put(index, tool.copy(elapsedMs = elapsedMs)))
}

internal fun AgentRunState.reduceTool(event: ReplyEvent.ToolActivity): AgentRunState {
    val id = event.id
    val tool = event.tool
    val status = event.status
    if (id == null || tool == null || status == null) {
        return addNotice(AgentRunNotice(event.label))
    }
    val indexed = IndexedToolRows.from(tools)
    val existingIndex = indexed.indexOfId(id)
    val existing = indexed.getOrNull(existingIndex)
    val replacement = AgentToolRunState(
        id = id,
        tool = tool,
        syntheticShellCommand = event.syntheticShellCommand ?: existing?.syntheticShellCommand,
        planMarkdown = event.planMarkdown ?: existing?.planMarkdown,
        questionAnswers = event.questionAnswers ?: existing?.questionAnswers,
        localApp = event.localApp ?: existing?.localApp,
        images = if (event.status == AgentToolStatus.Completed) event.images else emptyList(),
        spawnedAgentId = event.spawnedAgentId ?: existing?.spawnedAgentId,
        status = status,
        elapsedMs = event.elapsedMs ?: existing?.elapsedMs,
        // The header rides the CALL, the display rides the RESULT — two separate
        // wire events for one row. Each must survive the other's arrival, so
        // neither is ever overwritten with the null the other event carries.
        header = event.header ?: existing?.header,
        display = event.display ?: existing?.display,
    )
    // NOTHING is dropped here. `tools` is the ONLY record of this turn's tool
    // calls — `ChatState.settleTurn` moves it into the transcript message — so a
    // cap applied at this layer would DELETE transcript content, permanently and
    // unrecoverably (the engine keeps `ToolUse` out of the assistant message,
    // which is why `settleTurn` exists at all). The 50-row budget that used to
    // live here is a RENDER window now; see [toolDisplayWindow].
    return copy(
        active = true,
        outcome = AgentRunOutcome.Running,
        reasoningActive = false,
        tools = indexed.put(existingIndex, replacement),
        revision = revision + 1,
    )
}

/**
 * The newest [MAX_TOOL_ROWS] rows — the LIVE card's display budget, and ONLY
 * that.
 *
 * The live trace is drawn into a plain `Column`, not a lazy list, so every row
 * it holds is composed; a 300-call turn would compose 300 rows on every
 * revision. Windowing here is safe precisely because it is not storage:
 * [AgentRunState.tools] still holds every call, `settleTurn` still absorbs
 * every call into the transcript, and a late `ToolUseResult` for a row that has
 * scrolled out of the window still finds it via the full turn index.
 */
internal fun AgentRunState.toolDisplayWindow(): List<AgentToolRunState> =
    if (tools.size <= MAX_TOOL_ROWS) tools else tools.takeLast(MAX_TOOL_ROWS)

/** How many rows [toolDisplayWindow] left out. They are in the transcript. */
internal fun AgentRunState.hiddenToolCount(): Int =
    (tools.size - MAX_TOOL_ROWS).coerceAtLeast(0)

internal fun AgentRunState.addNotice(notice: AgentRunNotice): AgentRunState = copy(
    notices = (notices + notice).takeLast(MAX_NOTICE_ROWS),
    revision = revision + 1,
)

internal fun AgentRunState.updateUsage(usage: AgentRunUsage): AgentRunState = copy(
    usage = usage,
    revision = revision + 1,
)

internal fun AgentRunState.updateCost(formatted: String): AgentRunState = copy(
    formattedCost = formatted,
    revision = revision + 1,
)

internal fun AgentRunState.updateWorkers(count: Int, team: String?): AgentRunState = copy(
    activeWorkers = count.coerceAtLeast(0),
    teamName = team,
    revision = revision + 1,
)

internal fun AgentRunState.finish(outcome: AgentRunOutcome): AgentRunState {
    val terminalToolStatus = when (outcome) {
        AgentRunOutcome.Failed -> AgentToolStatus.Failed
        AgentRunOutcome.Cancelled -> AgentToolStatus.Cancelled
        AgentRunOutcome.Completed -> AgentToolStatus.Completed
        AgentRunOutcome.Finished -> AgentToolStatus.Completed
        AgentRunOutcome.Running -> AgentToolStatus.Running
    }
    return copy(
        active = outcome == AgentRunOutcome.Running,
        outcome = outcome,
        retry = if (outcome == AgentRunOutcome.Running) retry else null,
        reasoningActive = false,
        // Coordinator workers can outlive the reply stream. Keep the last
        // reported count until a later Coordinator(0) arrives so Android does
        // not release its foreground-service lease while they are still busy.
        tools = tools.map {
            if (it.status == AgentToolStatus.Running) it.copy(status = terminalToolStatus) else it
        },
        revision = revision + 1,
    )
}

private const val MAX_REASONING_CHARS = 64 * 1024

/**
 * How many tool rows the live run card DRAWS. Never how many it KEEPS — see
 * [toolDisplayWindow].
 */
internal const val MAX_TOOL_ROWS = 50
private const val MAX_NOTICE_ROWS = 20
private const val AUTO_SCROLL_REASONING_CHARS = 256
