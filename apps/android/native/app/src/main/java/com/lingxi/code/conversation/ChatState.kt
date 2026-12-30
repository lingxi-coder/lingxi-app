package com.lingxi.code.conversation

import com.lingxi.code.bindings.client.AskUserQuestionRequestDto
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.SessionAgentMessageRowDto
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.computeruse.ComputerUseTier
import com.lingxi.code.model.Message
import com.lingxi.code.model.ModelOption
import com.lingxi.code.model.SessionRef
import com.lingxi.code.model.SessionMode

/** Host row UUIDs are independent of a tool's ID and the inner MessageDto.
 * Tombstones survive delayed live events and replacement snapshots. */
data class SessionAgentTranscriptState(
    val rows: Map<ULong, SessionAgentMessageRowDto> = emptyMap(),
    val tombstones: Set<String> = emptySet(),
    val revision: ULong? = null,
    val nextMessageIndex: ULong = 0uL,
    val loading: Boolean = false,
    val failed: Boolean = false,
) {
    fun append(row: SessionAgentMessageRowDto): SessionAgentTranscriptState {
        if (row.messageUuid.isBlank() || row.messageIndex == ULong.MAX_VALUE ||
            row.messageUuid in tombstones || row.messageIndex in rows ||
            (revision != null && row.messageIndex < nextMessageIndex) ||
            rows.values.any { it.messageUuid == row.messageUuid }) return this
        return copy(rows = rows + (row.messageIndex to row), nextMessageIndex = maxOf(nextMessageIndex, row.messageIndex + 1uL))
    }

    fun snapshot(event: ClientEvent.SessionAgentTranscript): SessionAgentTranscriptState {
        if (revision != null && (event.revision < revision || event.nextMessageIndex < nextMessageIndex)) return this
        val incoming = mutableMapOf<ULong, SessionAgentMessageRowDto>()
        val seen = mutableSetOf<String>()
        for (row in event.messages) {
            if (row.messageUuid.isBlank() || row.messageIndex >= event.nextMessageIndex ||
                !seen.add(row.messageUuid) || incoming.put(row.messageIndex, row) != null) {
                return copy(loading = false, failed = true)
            }
        }
        incoming.values.removeAll { it.messageUuid in tombstones }
        rows.forEach { (index, row) ->
            if (index >= event.nextMessageIndex && seen.add(row.messageUuid)) incoming[index] = row
        }
        val next = maxOf(event.nextMessageIndex, incoming.keys.maxOrNull()?.let { it + 1uL } ?: 0uL)
        return copy(rows = incoming, nextMessageIndex = next, revision = event.revision, loading = false, failed = false)
    }

    fun retract(uuid: String) = copy(rows = rows.filterValues { it.messageUuid != uuid }, tombstones = tombstones + uuid)
}

/**
 * Immutable UI state for the conversation surface. Hoisted out of the
 * composables and driven entirely by [ChatViewModel] / [ConversationSource].
 */
data class ChatState(
    val session: SessionRef,
    /** Completed/user transcript rows. The in-flight assistant row is separate. */
    val messages: List<Message>,
    /**
     * Assistant row currently receiving text deltas.
     *
     * Keeping it outside [messages] avoids copying the entire transcript for
     * every streamed token when a conversation has a large history.
     */
    val streamingMessage: Message? = null,
    /** A brand-new (empty) chat shows the empty-state hero instead of a list. */
    val isNew: Boolean = false,
    /** True while the assistant reply streams — keeps the run trace live. */
    val streaming: Boolean = false,
    /** Only locally owned, acknowledged prompts still awaiting delivery. */
    val editableQueuedPrompts: Map<Long, String> = emptyMap(),
    val withdrawingQueuedPrompt: Long? = null,
    /** Keep the source code units until the user accepts/edits the suggestion. */
    val promptSuggestion: ClientTextDto? = null,
    val promptSuggestionUuid: String? = null,
    val promptSuggestionEnabled: Boolean = true,
    val promptSuggestionNotice: String? = null,
    val suggestionTurn: Long = 0,
    /** True while ResumeSession/NewSession is awaiting engine confirmation. */
    val sessionTransitioning: Boolean = false,
    /** Cancel has stopped UI streaming but the engine has not acknowledged it yet. */
    val cancellationInFlight: Boolean = false,
    /**
     * False when the visible session has not been confirmed by the engine.
     * Sending is rejected in that state so a cached transcript can never be
     * presented as context that the engine does not actually hold.
     */
    val sessionReady: Boolean = true,
    /** The model selected in the composer chip (a real engine id once loaded). */
    val model: ModelOption,
    /**
     * The catalog the picker shows. Driven by the engine's REAL `ModelList`
     * (out-of-band, via [ConversationSource.modelState]). It remains empty until
     * the engine reports a catalog. The active row is [model].
     */
    val availableModels: List<ModelOption> = emptyList(),
    /** The active model's effort control; null until the engine reports it. */
    val reasoning: com.lingxi.code.model.ReasoningControl? = null,
    /** Only the runtime's acknowledgement changes the selected value. */
    val fastMode: Boolean? = null,
    val pendingFastMode: Boolean? = null,
    /** Session storage remains paused until the runtime confirms recovery. */
    val storagePaused: Boolean = false,
    val creditsExhausted: Boolean = false,
    /** Keep the newest delta out of speech until it is known not to be a provider diagnostic. */
    val confirmedSpeechPrefix: String = "",
    val pluginStatuses: Map<String, String> = emptyMap(),
    val pluginToast: String? = null,
    /** Engine-owned slash metadata, including argument hints for the draft. */
    val slashCommands: List<ConversationSlashCommand> = emptyList(),
    /** Utility output belongs to the composer, never the persisted transcript. */
    val commandResult: ConversationCommandOutput? = null,
    /**
     * A transient, user-visible status line (tool activity). `null` hides the
     * row. Mirrors the iOS `ConversationModel.statusLine`. Errors no longer ride
     * this dim line — they surface in [error] as a persistent banner.
     */
    val statusLine: String? = null,
    /** Latest manual `/compact` lifecycle; terminal state remains until the next action. */
    val compaction: CompactionProgressUi? = null,
    val compactRejectionId: String? = null,
    /** Live/completed shell calls for the current session, keyed by task id. */
    val shellTools: List<ShellToolCardState> = emptyList(),
    /** Latest android_use invocation, used to reopen setup guidance after dismissal. */
    val computerUseRequestKey: String? = null,
    val computerUseTargets: Map<String, ComputerUseTier> = emptyMap(),
    /** The latest turn's live trace; terminal copies are anchored in the transcript. */
    val agentRun: AgentRunState? = null,
    /** The latest cumulative account breakdown for this session. */
    val accountUsage: List<com.lingxi.code.bindings.client.AccountUsageRowDto> = emptyList(),
    /** Latest API input footprint, retained between turns and cleared on session switches. */
    val contextUsage: AgentRunUsage? = null,
    /** Terminal Agent results, anchored after the assistant message they produced. */
    val agentRunsByMessageId: Map<String, AgentRunState> = emptyMap(),
    /** Out-of-band tasks that remain alive after their initiating turn ended. */
    val activeBackgroundTaskIds: Set<String> = emptySet(),
    /** Full task rows retained for the unified execution card. */
    val backgroundTasks: Map<String, BackgroundTaskUi> = emptyMap(),
    /** Session agent roster shown alongside tasks. */
    val sessionAgents: List<SessionAgentUi> = emptyList(),
    val agentTranscripts: Map<String, SessionAgentTranscriptState> = emptyMap(),
    val coordinatorWorkers: Map<String, com.lingxi.code.bindings.client.CoordinatorWorkerDto> = emptyMap(),
    /** Engine-reported display paths only. These do not grant file access. */
    val workspaceAttachments: Set<String> = emptySet(),
    /**
     * A persistent, dismissible turn error. Unlike [statusLine] (which the next
     * tool-activity event overwrites and a turn clears), this survives until the
     * user dismisses it ([ChatViewModel.dismissError]) or starts a new turn —
     * so a failed reply is never lost to a transient flash. `null` hides the
     * banner.
     */
    val error: ChatError? = null,
    /**
     * Interactive `AskUserQuestion` requests awaiting the user, oldest first.
     * The FIRST one renders as a card at the transcript tail
     * ([buildChatRenderItems]); entries leave only on answer/cancel, on the
     * engine's `AskUserQuestionResolved`, on `SessionEnded`, or when the
     * engine connection itself is replaced — a question can outlive its
     * turn's stream, so `TurnEnded` deliberately does NOT clear it.
     */
    val pendingQuestions: List<AskUserQuestionRequestDto> = emptyList(),
    /**
     * The model-managed working plan, pinned above the composer. Driven by
     * `ClientEvent.PlanUpdated`, a FULL-LIST REPLACE emitted on the TodoWrite
     * CALL — an empty list is a real payload meaning "clear the panel".
     */
    val planTasks: List<PlanTaskUi> = emptyList(),
    /** Whether the plan panel shows every row instead of the capped window. */
    val planExpanded: Boolean = false,
    /**
     * A recovered durable turn is parked at WaitingForUser without a local
     * executor. The composer exposes Stop/Discard while this is true, but it
     * must not count as active work for the foreground-service lease.
     */
    val durableRecoveryBlocked: Boolean = false,
    /** A live local executor is parked at WaitingForUser; Stop still cancels it. */
    val liveTurnWaitingForUser: Boolean = false,
    /**
     * Tool-use ids whose result body/diff the user expanded.
     *
     * This lives in the MODEL layer on purpose. Both surfaces that render a tool
     * call — the transcript `LazyColumn` and the run timeline's row list —
     * RECYCLE their rows, so `rememberSaveable` inside the row would drop the
     * expansion the moment it scrolled out of view. Holding it here also makes
     * it assertable from a plain JVM reducer test.
     */
    val expandedToolCalls: Set<String> = emptySet(),
    /** The widget the next prompt follows up on, shown above the composer. */
    val visualizationChip: VisualizationContextChip? = null,
    /** A widget's drafted follow-up, waiting for the composer to take it. */
    val visualizationFollowup: VisualizationFollowup? = null,
    val sessionMode: SessionMode? = null,
) {
    /** True while a turn is in flight or a live executor is waiting for input. */
    val isStreaming: Boolean get() = streaming || liveTurnWaitingForUser

    /** Every engine workload that needs the Android foreground-service lease. */
    val requiresBackgroundExecution: Boolean
        get() = streaming ||
            liveTurnWaitingForUser ||
            compaction?.status == CompactionProgressStatus.Running ||
            activeBackgroundTaskIds.isNotEmpty() ||
            shellTools.any { it.status == ShellToolStatus.Running } ||
            agentRun?.activeWorkers?.let { it > 0 } == true ||
            agentRunsByMessageId.values.any { it.activeWorkers > 0 } ||
            agentRun?.tools?.any { it.status == AgentToolStatus.Running } == true
}


/**
 * A user-facing turn error rendered as the dismissible banner. [message] is the
 * engine's failure reason; [kind] selects the banner's label/glyph so an auth
 * failure reads differently from a transport blip (kind-aware, per spec item 4).
 */
data class ChatError(
    val message: String,
    val kind: ChatErrorKind = ChatErrorKind.GENERIC,
)

/**
 * Coarse error classification for the banner. Derived from the engine error
 * MESSAGE (the reply stream carries a flat string, not the wire `ErrorKindDto`),
 * so the UI can lead with a kind-appropriate headline.
 */
enum class ChatErrorKind {
    /** Missing / rejected credentials (401 / "api key" / "unauthorized"). */
    AUTH,

    /** Network / transport blip (timeout, connection reset). */
    NETWORK,

    /** No route from the selected model to an image-capable model. */
    IMAGE_INPUT,

    /** Anything else. */
    GENERIC,
}

enum class ConversationTurnOrigin {
    Ordinary,
    Flow,
}

private val providerCreditDiagnostic = Regex(
    """^(?:\d{3} )?(?:You have no credits remaining\b|Credit balance is too low\b|You exceeded your current quota\b)|\b(?:insufficient_quota|quota_exhausted|insufficient_balance|billing_hard_limit_reached)\b|余额不足|可用额度不足|额度已(?:用尽|耗尽|用完)""",
    RegexOption.IGNORE_CASE,
)

/** Inspect provider text only after TerminalApiError has identified the row as a diagnostic. */
internal fun isCreditExhaustion(status: Int?, diagnostic: String): Boolean =
    status == 402 || providerCreditDiagnostic.containsMatchIn(diagnostic.trim().take(2048))

enum class ConversationTurnOutcome {
    Completed,
    Failed,
    Cancelled,
}

data class ConversationTurnCompletion(
    val token: Long,
    val origin: ConversationTurnOrigin,
    val outcome: ConversationTurnOutcome,
    val finalAssistantText: String,
)

/** Classify a raw engine error message into a [ChatErrorKind] for the banner. */
internal fun classifyError(message: String): ChatErrorKind {
    val m = message.lowercase()
    return when {
        "media delegation unavailable" in m &&
            ("cannot accept images" in m || "vision delegation is disabled" in m) -> ChatErrorKind.IMAGE_INPUT
        "401" in m || "api key" in m || "apikey" in m || "unauthorized" in m ||
            "authentication" in m || "未授权" in m || "密钥" in m -> ChatErrorKind.AUTH
        "timeout" in m || "timed out" in m || "connection" in m || "network" in m ||
            "transport" in m || "超时" in m || "网络" in m || "连接" in m -> ChatErrorKind.NETWORK
        else -> ChatErrorKind.GENERIC
    }
}
