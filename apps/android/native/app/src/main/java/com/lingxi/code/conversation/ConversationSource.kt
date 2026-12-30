package com.lingxi.code.conversation

import com.lingxi.code.R
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.bindings.client.PromptModeDto
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.bindings.client.PermissionRequest
import com.lingxi.code.bindings.client.PermissionResponseDto
import com.lingxi.code.model.EngineModelState
import com.lingxi.code.model.EngineSessionState
import com.lingxi.code.model.MCPServer
import com.lingxi.code.model.Message
import com.lingxi.code.runtimeintegration.NativeEngineFactory
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.onSubscription

/** Supplies the exact transcript that must be checkpointed before a durable turn. */
interface DurableTranscriptSource {
    suspend fun awaitTurnTranscriptPath(): String
}

/** Supplies the exact source session and direct native result of a prompt submission. */
interface NativePromptReceiptSource {
    fun submitForComposer(
        text: String, images: List<ImageRefDto>, turnId: Long,
        visualizationContext: VisualizationRef?, promptMode: PromptModeDto?, onNotAdmitted: () -> Unit,
        tryBeginNative: () -> Boolean = { true },
        bindNativeIdentity: (NativePromptIdentity) -> Boolean = { true },
        onNativeResult: (Result<Unit>) -> Unit = {},
    ): Flow<ReplyEvent>

    suspend fun currentNativePromptIdentity(): NativePromptIdentity?
    suspend fun clearNotAdmitted(identity: NativePromptIdentity, turnId: Long): Boolean
}

enum class ColdAuthoringRecoveryState { NotNeeded, Preparing, Failed, Ready }

/**
 * The seam between the [ChatViewModel] and whatever produces turns. The
 * ViewModel talks ONLY to a [ConversationSource] — it never reaches into mock
 * data, a network, or the engine handle directly. Two implementations back it:
 *
 *  - [UnavailableConversationSource] — explicit empty/error state when the
 *    engine cannot be built.
 *  - [EngineConversationSource] — the real in-process engine over UniFFI: owns
 *    a [MobileEngineHandle] built via [NativeEngineFactory], registers an
 *    `AndroidEventListener` whose `onEvent` pushes each inbound [ClientEvent]
 *    into an internal flow, and drives ordinary turns via
 *    `ClientCommand.SendPrompt` plus main slash commands via
 *    `ClientCommand.RunSlashCommand`.
 *
 * This mirrors the iOS `ConversationSource` seam (apps/ios/native → ConversationSource.swift):
 * one protocol (`client-protocol`), one transport (UniFFI), one renderer, with a
 * fail-closed unavailable state when the engine can't build.
 */
interface ConversationSource {
    /** False while a newly created Local App owner is awaiting its durable binding. */
    val turnAdmissionReady: Boolean get() = true
    val coldAuthoringRecoveryState: StateFlow<ColdAuthoringRecoveryState>? get() = null
    suspend fun retryColdAuthoringRecovery() { error("No pending authoring recovery") }
    /** Process-redelivery context for the engine this source owns. */
    val recoverySpec: ConversationRecoverySpec?
        get() = null

    /**
     * Out-of-band engine events consumed by profile-global feature stores.
     *
     * Conversation rendering still observes its purpose-built state flows; this
     * generic stream exists so profile-global features can share the exact same
     * engine connection instead of constructing a second [MobileEngineHandle].
     */
    val clientEvents: Flow<ClientEvent>
        get() = emptyFlow()

    /** Signal only once a shared event stream has registered its subscriber. */
    suspend fun collectClientEvents(onSubscribed: () -> Unit, onEvent: suspend (ClientEvent) -> Unit) {
        when (val stream = clientEvents) {
            is SharedFlow<ClientEvent> -> stream.onSubscription { onSubscribed() }.collect { onEvent(it) }
            else -> {
                onSubscribed()
                stream.collect { onEvent(it) }
            }
        }
    }

    /** Only a local live engine may restore committed writes. */
    suspend fun turnFileSnapshots(sessionId: String): List<TurnFileEntry> = emptyList()
    suspend fun applyTurnFileAction(sessionId: String, token: String, undo: Boolean): String = "unavailable"

    /** Submit a non-conversation protocol command through this source. */
    suspend fun submitClientCommand(command: ClientCommand) {}

    /** Busy input retains its correlator without replacing the current owner. */
    suspend fun submitQueuedPrompt(command: ClientCommand.SendPrompt, ownerTurnId: Long,
                                  tryBeginNative: () -> Boolean, onNotAdmitted: () -> Unit) {
        if (tryBeginNative()) submitClientCommand(command) else onNotAdmitted()
    }

    /** A late edit must never fall back to cancelling the active executor. */
    val canWithdrawQueuedPrompt: Boolean get() = false
    suspend fun withdrawQueuedPrompt(expectedSessionId: String, turnId: Long): Boolean = false

    /** Local host proof for a specific buffered executor event, never a raw ID guess. */
    fun queuedExecutorFor(event: ClientEvent): Long? = null
    fun queuedRecoveryOwnerFor(event: ClientEvent): Long? = null
    fun queuedProjectionSessionFor(event: ClientEvent): String? = null
    fun rawProjectionOwnerFor(event: ClientEvent): Long? = null
    fun isDurableAttachSnapshot(event: ClientEvent): Boolean = false
    fun requiresQueuedTranscriptRepair(event: ClientEvent): Boolean = false
    suspend fun prepareHeadlessUiActivation(activation: ActivatedSession, onOwner: (Long, Boolean) -> Unit): ActivatedSession = activation
    fun confirmHeadlessUiActivation(activation: ActivatedSession) = Unit
    suspend fun snapshotForQueuedHandoff(): List<Message>? = null
    fun hasQueuedTurnRecovery(): Boolean = false

    /** Account metadata and commands share the engine that owns inference credentials. */
    val supportsProviderAccountOAuth: Boolean get() = true
    suspend fun readAccountLimits(scope: String, id: String, generation: Long): String? = null
    suspend fun providerAccountsSnapshot(): String = error("engine unavailable")
    suspend fun providerAccountCommand(requestJson: String, credential: String?): String = error("engine unavailable")

    /** Refresh task rows and the current session agent roster after a resume. */
    suspend fun refreshExecutionStatus(requestId: String) {}

    /** Attach the durable active turn when a new UI owner binds this source. */
    suspend fun attachDurableTurnForUi(afterSequence: Long = 0L) {}

    /** Preserve the current UI's history when the process source outlives it. */
    fun retainUiTranscript(snapshot: RetainedConversationTranscript) {}

    /** Apply the persisted permission-mode preference to the live engine. */
    suspend fun setPermissionMode(mode: String) {
        submitClientCommand(ClientCommand.SetPermissionMode(mode))
    }

    /** The conversation a freshly-opened session starts with. */
    fun initialMessages(): List<Message> = emptyList()

    /**
     * Submit a user turn and observe the assistant's reply as a stream of
     * [ReplyEvent]s. The mock emits a single [ReplyEvent.Thinking] then a
     * [ReplyEvent.Completed]; the engine emits incremental [ReplyEvent.Delta]s
     * (plus [ReplyEvent.Thinking] / [ReplyEvent.ToolActivity]) and terminates on
     * [ReplyEvent.End] or [ReplyEvent.Error].
     */
    fun submit(text: String): Flow<ReplyEvent> = submit(text, emptyList())

    /** Submit a prompt with the same ordered inline images used by the CLI. */
    fun submit(text: String, images: List<ImageRefDto>): Flow<ReplyEvent> = submit(text)

    /** Submit with the stable durable id used by background attach/resume. */
    fun submit(text: String, images: List<ImageRefDto>, turnId: Long): Flow<ReplyEvent> =
        submit(text, images)

    /** Submit a prompt that follows up on an inline visualization. */
    fun submit(
        text: String,
        images: List<ImageRefDto>,
        turnId: Long,
        visualizationContext: VisualizationRef?,
    ): Flow<ReplyEvent> = submit(text, images, turnId)

    /** Submit one prompt with its current Native input mode. */
    fun submit(
        text: String,
        images: List<ImageRefDto>,
        turnId: Long,
        visualizationContext: VisualizationRef?,
        promptMode: PromptModeDto?,
    ): Flow<ReplyEvent> = submit(text, images, turnId, visualizationContext)

    /** Serves the dedicated visualization WebView; null without an engine. */
    val visualizationHost: com.lingxi.code.bindings.runtime.VisualizationHost? get() = null

    /** The app library the `LocalApp` tool publishes to; null without an engine. */

    /**
     * Cancel the in-flight turn (the composer's Stop affordance). Fires the
     * engine's `Cancel` command so the streaming turn terminates promptly; the
     * resulting `TurnEnded` flows back through [submit]'s stream as a normal
     * [ReplyEvent.End]. A no-op for sources with no cancellable turn (the mock).
     */
    suspend fun cancel() {}

    /** Cancel exactly one durable turn, including from a notification route. */
    suspend fun cancel(turnId: Long?) = cancel()

    /**
     * Discard a recovered checkpoint by correlated turn id. Implementations
     * must not treat command acceptance as terminal; the host emits the
     * matching terminal [ClientEvent.TurnRecoveryState] asynchronously.
     */
    suspend fun discardDurableTurn(turnId: Long) {
        cancel(turnId)
    }

    /**
     * The head parked permission request awaiting the user's allow/deny, or
     * `null` when none is pending. The engine emits a [PermissionRequest]
     * OUTBOUND whenever a tool needs approval; the UI renders this and resolves
     * it via [approvePermission] / [denyPermission]. Sources with no engine (the
     * mock) never emit one, so this stays `null`.
     */
    val pendingPermission: StateFlow<PermissionPromptState?>
        get() = MutableStateFlow<PermissionPromptState?>(null).asStateFlow()

    /**
     * Approve the parked request `requestId` with `response` (once / always),
     * submitting `ClientCommand.ApprovePermission` so the engine's parked turn
     * resumes. A no-op for sources with no engine (the mock).
     */
    suspend fun approvePermission(requestId: ULong, response: PermissionResponseDto) {}

    /**
     * Deny the parked request `requestId`, submitting
     * `ClientCommand.DenyPermission` so the engine's parked turn unwinds. A no-op
     * for sources with no engine (the mock).
     */
    suspend fun denyPermission(requestId: ULong) {}

    /**
     * The engine's REAL model catalog + active id — the SEPARATE, out-of-band
     * model-state path (SHIP-BLOCKER #2). `ModelList` / `ModelChanged` are NOT
     * part of a text turn, so they flow here (a [StateFlow]) instead of through
     * [submit]'s per-turn [ReplyEvent] stream. Empty means the engine hasn't
     * reported its catalog yet.
     */
    val modelState: StateFlow<EngineModelState>
        get() = MutableStateFlow(EngineModelState()).asStateFlow()

    /**
     * Switch the engine's active model to the REAL wire `id`, submitting
     * `ClientCommand.SetModel`. The engine confirms with `ModelChanged`, which
     * updates [modelState]'s active id. A no-op for sources with no engine (the
     * mock keeps its local selection).
     */
    suspend fun setModel(id: String) {}

    /**
     * Ask the engine for effort [id] (see [com.lingxi.code.model.ReasoningControl]),
     * submitting `ClientCommand.SetReasoningSelection`. The engine confirms with
     * `ConversationControlsChanged`, which updates [modelState]. A no-op for
     * sources with no engine.
     */
    suspend fun setReasoningSelection(id: String) {}

    /**
     * The engine's REAL resumable-session catalog — the SEPARATE, out-of-band
     * session-state path, the exact sibling of [modelState]. `SessionList` (the
     * reply to `ListSessions`) is NOT part of a text turn, so it flows here (a
     * [StateFlow]) instead of through [submit]'s per-turn [ReplyEvent] stream.
     * The UI observes [EngineSessionState.phase] to distinguish loading / empty /
     * error without a mock fallback.
     */
    val workspaceState: StateFlow<com.lingxi.code.project.SessionWorkspaceState?>
        get() = MutableStateFlow<com.lingxi.code.project.SessionWorkspaceState?>(null).asStateFlow()

    val sessionState: StateFlow<EngineSessionState>
        get() = MutableStateFlow(EngineSessionState.loading()).asStateFlow()

    /**
     * Ask the engine to (re)report its resumable-session catalog, submitting
     * `ClientCommand.ListSessions`. The reply (`SessionList`) updates
     * [sessionState] out-of-band. Called when the drawer opens so the list is
     * fresh.
     */
    suspend fun changeWorkspace(path: String, expectedSessionId: String) { throw UnsupportedOperationException("Workspace navigation is unavailable") }
    suspend fun addWorkspaceDirectory(path: String, expectedSessionId: String) { throw UnsupportedOperationException("Workspace navigation is unavailable") }

    suspend fun refreshSessions() {}

    suspend fun assistantActivityPreview(sessionId: String, through: ULong): String? = null

    /**
     * Resume the engine session named by the REAL wire [uuid], submitting
     * `ClientCommand.ResumeSession`. The engine confirms with `SessionResumed`,
     * which carries the full restored transcript — surfaced OUT-OF-BAND through
     * [activeSessionState] so the ViewModel rehydrates the prior conversation.
     */
    suspend fun resumeSession(uuid: String) {}

    /** Attach an in-process UI projection to an already confirmed owner. */
    fun retainedUiActivation(activation: ActivatedSession): ActivatedSession = activation

    /**
     * The engine's REAL MCP server listing (out-of-band, sibling of [modelState]).
     * The listener folds `McpServers` into this StateFlow; the settings layer
     * mirrors it into the store when populated. Empty default ⇒ mock list.
     */
    val mcpServers: StateFlow<List<MCPServer>>
        get() = MutableStateFlow(emptyList<MCPServer>()).asStateFlow()

    /** Pull the real MCP listing (`RefreshListings(Mcp)` → `McpServers`). No-op on mock. */
    suspend fun refreshMcpServers() {}

    /**
     * The engine's most recent active-session transition — the SEPARATE,
     * out-of-band session-activation path, the sibling of [sessionState].
     * `SessionStarted` and `SessionResumed` are NOT part of a text turn, so the
     * active session id and any restored transcript flow here instead of through
     * [submit]'s per-turn [ReplyEvent] stream.
     */
    val activeSessionState: StateFlow<ActivatedSession?>
        get() = MutableStateFlow<ActivatedSession?>(null).asStateFlow()

    /**
     * Start a fresh engine session, submitting `ClientCommand.NewSession`. The
     * engine confirms with `SessionStarted`; the UI adopts the returned session id
     * from [activeSessionState].
     */
    suspend fun newSession() {}
    suspend fun newSession(cwd: String) {
        error("This conversation source cannot create a session in a directory")
    }

    /** Release native handles and event pumps owned by this source. Idempotent. */
    fun close() {}
}

/**
 * Sources whose host requires slash commands as an explicit protocol command.
 * Side-chat sources intentionally do not implement this: their host recognizes
 * slash text on the existing SendPrompt path.
 */
interface SlashCommandConversationSource {
    /** Check ownership at native dispatch and report failures before admission to the draft owner. */
    fun submitSlashCommand(
        raw: ClientTextDto,
        images: List<ImageRefDto>,
        turnId: Long,
        onNotAdmitted: () -> Unit,
        tryBeginNative: () -> Boolean,
    ): Flow<ReplyEvent>
}

/** Match the host parser's ECMAScript trim-before-slash rule without decoding UTF-16. */
internal fun isSlashCommandLine(raw: String): Boolean {
    var index = 0
    while (index < raw.length && raw[index].isJavascriptWhitespace()) index++
    return raw.getOrNull(index) == '/'
}

internal fun isGoalClearCommand(raw: String): Boolean {
    val text = raw.trim { it.isJavascriptWhitespace() }
    val boundary = text.indexOfFirst { it.isJavascriptWhitespace() }
    if (boundary < 0 || text.substring(0, boundary) != "/goal") return false
    return when (text.substring(boundary).trim { it.isJavascriptWhitespace() }.lowercase()) {
        "clear", "stop", "off", "reset", "none", "cancel" -> true
        else -> false
    }
}

private fun Char.isJavascriptWhitespace(): Boolean =
    this == '\u0009' || this == '\u000A' || this == '\u000B' || this == '\u000C' ||
        this == '\u000D' || this == '\u0020' || this == '\u00A0' || this == '\uFEFF' ||
        this == '\u2028' || this == '\u2029' || Character.getType(this) == Character.SPACE_SEPARATOR.toInt()

internal interface BackgroundRetainableConversationSource {
    fun engineSourceForBackgroundRetention(): EngineConversationSource?
}

/**
 * Explicit no-engine source. Production uses this when the engine cannot be
 * built instead of falling back to branded mock sessions/messages.
 */
/** Loading an ordinary engine never blocks the native app library or navigation. */
internal class ConnectingConversationSource(private val strings: ConversationStrings) : ConversationSource {
    override val sessionState: StateFlow<EngineSessionState> = MutableStateFlow(EngineSessionState.loading()).asStateFlow()
    override fun submit(text: String): Flow<ReplyEvent> = flow {
        emit(ReplyEvent.Error(strings.resolve(R.string.chat_status_reconnecting, "正在重新连接…")))
        emit(ReplyEvent.End)
    }
}

class UnavailableConversationSource(
    explicitReason: String? = null,
    strings: ConversationStrings = DefaultConversationStrings,
) : ConversationSource {
    internal val reason: String = explicitReason
        ?: strings.resolve(R.string.chat_engine_unavailable, "移动端引擎当前不可用")
    override fun submit(text: String): Flow<ReplyEvent> = flow {
        emit(ReplyEvent.Error(reason))
        emit(ReplyEvent.End)
    }

    override val sessionState: StateFlow<EngineSessionState> =
        MutableStateFlow(EngineSessionState.error(reason)).asStateFlow()

    override suspend fun resumeSession(uuid: String): Nothing =
        throw IllegalStateException(reason)

    override suspend fun newSession(): Nothing =
        throw IllegalStateException(reason)
}
