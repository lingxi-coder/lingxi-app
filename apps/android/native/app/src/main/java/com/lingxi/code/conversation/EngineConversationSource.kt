package com.lingxi.code.conversation

import com.lingxi.code.safety.SharingConsent

import android.content.Context
import android.os.Build
import com.lingxi.code.R
import com.lingxi.code.bindings.client.ClientCommand
import com.lingxi.code.bindings.client.ClientEvent
import com.lingxi.code.bindings.client.ClientTextDto
import com.lingxi.code.bindings.client.ErrorKindDto
import com.lingxi.code.bindings.client.ImageRefDto
import com.lingxi.code.bindings.client.ListingKindDto
import com.lingxi.code.bindings.client.PromptModeDto
import com.lingxi.code.bindings.runtime.MobileEngineHandle
import com.lingxi.code.bindings.runtime.VisualizationHost
import com.lingxi.code.bindings.android.AndroidNativeMediaHost
import com.lingxi.code.bindings.client.PermissionResponseDto
import com.lingxi.code.bindings.client.TurnRecoveryStateDto
import com.lingxi.code.bots.BotMcpChanges
import com.lingxi.code.model.EngineModelState
import com.lingxi.code.model.EngineSessionState
import com.lingxi.code.model.MCPServer
import com.lingxi.code.model.Message
import com.lingxi.code.model.ReasoningControl
import com.lingxi.code.model.SessionMode
import com.lingxi.code.model.canonicalSessionId
import com.lingxi.code.model.toDto
import com.lingxi.code.model.toUi
import com.lingxi.code.model.sessionCatalogStrings
import com.lingxi.code.project.ProjectWorkspace
import com.lingxi.code.runtimeintegration.NativeEngineCallbacks
import com.lingxi.code.runtimeintegration.NativeEngineFactory
import com.lingxi.code.runtimeintegration.NativeEngineScenario
import com.lingxi.code.runtimeintegration.resolveEngineEnvironmentOverrides
import com.lingxi.code.settings.LinuxRuntimeMode
import com.lingxi.code.settings.ProviderSettingsRepository
import com.lingxi.code.voice.audio.AndroidNativeMediaHostProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.async
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * The real conversation source: an in-process engine reached over UniFFI.
 *
 * Owns the single [MobileEngineHandle] (built once via [NativeEngineFactory], which
 * wires every device-capability adapter through the FFI seam) and the single
 * registered `AndroidEventListener`. The listener pushes every inbound
 * [ClientEvent] into [events]; [submit] fires the `SendPrompt` command and
 * returns a [Flow] that maps the shared stream through [clientEventToReply],
 * completing on [ReplyEvent.End] / [ReplyEvent.Error].
 *
 * The handle is built eagerly by the factory below, which returns an unavailable
 * source if construction fails, so this type is only
 * ever instantiated when the engine is actually available. The listener is
 * passed INTO [NativeEngineFactory] so the source is the sole owner of the
 * handle+listener — no second build, no dropped events. Ordinary prompts use
 * `SendPrompt`; main slash commands use `RunSlashCommand` so display results
 * and prompt-expanding commands retain the host's command lifecycle.
 *
 * JVM tests exercise this adapter with typed native-handle doubles. Actual JNI,
 * Android service and device integration still require the Android build.
 */
internal fun ConversationSource.bindAudioOwner(owner: com.lingxi.code.voice.audio.AudioOwnerKey) {
    when (this) {
        is EngineConversationSource -> bindAudioOwner(owner)
        is RecoveringConversationSource -> bindAudioOwner(owner)
    }
}

internal fun ConversationSource.verifiedAuthoringSource(): com.lingxi.code.project.AuthoringSourceIdentity? =
    if (!turnAdmissionReady) null else when (this) {
        is EngineConversationSource -> authoringSourceIdentity
        is RecoveringConversationSource -> verifiedAuthoringSource()
        else -> null
    }

internal fun ConversationSource.pendingAuthoringSourceIdentity(): com.lingxi.code.project.AuthoringSourceIdentity? = when (this) {
    is EngineConversationSource -> authoringSourceIdentity
    is RecoveringConversationSource -> pendingAuthoringSourceIdentity()
    else -> null
}

internal fun ConversationSource.reserveAuthoringSelection(): Boolean = when (this) {
    is EngineConversationSource -> reserveAuthoringSelection()
    is RecoveringConversationSource -> reserveAuthoringSelection()
    else -> false
}

internal suspend fun ConversationSource.authoritativeAuthoringWorkspace(): com.lingxi.code.project.SessionWorkspaceState = when (this) {
    is EngineConversationSource -> authoritativeAuthoringWorkspace()
    is RecoveringConversationSource -> authoritativeAuthoringWorkspace()
    else -> error("Authoring source is unavailable")
}

internal fun ConversationSource.releaseAuthoringSelection() {
    when (this) {
        is EngineConversationSource -> releaseAuthoringSelection()
        is RecoveringConversationSource -> releaseAuthoringSelection()
        else -> Unit
    }
}

internal suspend fun queryQueuedAdmissions(handle: MobileEngineHandle, session: String, ids: List<Long>): List<QueuedTurnAdmission> =
    handle.queryTurnAdmissions(session, ids.map(Long::toULong)).map {
        QueuedTurnAdmission(it.turnId.toLong(), it.admitted, it.queued, it.settled, it.executorActive, it.recovery)
    }

internal class HeadlessSnapshotCapture(val sessionId: String) {
    val replies = kotlinx.coroutines.flow.MutableSharedFlow<ClientEvent>(replay = 1)
    fun accept(event: ClientEvent) {
        if (event is ClientEvent.SessionAgentTranscript && event.agentId == "main" &&
            canonicalSessionId(event.sessionId) == sessionId) replies.tryEmit(event)
    }
}

class EngineConversationSource internal constructor(
    private val handle: MobileEngineHandle,
    private val mediaHost: AndroidNativeMediaHost,
    private val mediaContextBindings: MediaAudioSessionContextBindings<MobileEngineHandle>,
    private val events: SharedFlow<ClientEvent>,
    private val eventRelay: LosslessEventRelay<ClientEvent>,
    private val eventScope: CoroutineScope,
    private val permissions: MutableStateFlow<PermissionPromptState?>,
    private val permissionIngress: PermissionIngress,
    private val models: MutableStateFlow<EngineModelState>,
    private val sessions: MutableStateFlow<EngineSessionState>,
    private val workspace: MutableStateFlow<com.lingxi.code.project.SessionWorkspaceState?>,
    private val activeSession: MutableStateFlow<ActivatedSession?>,
    private val mcp: MutableStateFlow<List<MCPServer>>,
    private val strings: ConversationStrings,
    private val durableTurns: DurableConversationTurnClientStore,
    private val durableReplayGate: DurableTurnReplayGate,
    private val autoAttachDurableTurns: Boolean,
    @Volatile private var resumeOnUiAttach: Boolean,
    private val initialRecoverySpec: ConversationRecoverySpec,
    private val userHomePath: String,
    private val userHomeGuestPath: String,
    private val pendingAuthoringAdmission: com.lingxi.code.project.PendingAuthoringAdmission? = null,
    internal val authoringSourceIdentity: com.lingxi.code.project.AuthoringSourceIdentity? = null,
    private val authoringSessionBoundary: AuthoringSessionBoundary? = null,
    private val queuedTurns: QueuedConversationTurns = QueuedConversationTurns(durableTurns,
        { activeSession.value?.sessionId }, { session, ids -> queryQueuedAdmissions(handle, session, ids) }),
    private val providerLaunch: com.lingxi.code.settings.ProviderEngineLaunchConfig? = null,
    private val pendingPriority: () -> String = { "later" },
    private val refreshAccountMedia: suspend () -> Unit = {},
    private val snapshotCapture: java.util.concurrent.atomic.AtomicReference<HeadlessSnapshotCapture?> = java.util.concurrent.atomic.AtomicReference(null),
    private val admittedBotId: String? = null,
) : ConversationSource, SlashCommandConversationSource, BackgroundRetainableConversationSource, DurableTranscriptSource, NativePromptReceiptSource {
    private val closed = java.util.concurrent.atomic.AtomicBoolean(false)
    private val coldAuthoringRecovery = MutableStateFlow(ColdAuthoringRecoveryState.NotNeeded)
    private val coldAuthoringRecoveryMutex = Mutex()
    private val authoringSelectionFence = AuthoringSelectionFence()
    private var coldAuthoringIntent: Pair<Context, com.lingxi.code.apps.AuthoringIntent>? = null
    override val coldAuthoringRecoveryState: StateFlow<ColdAuthoringRecoveryState> = coldAuthoringRecovery.asStateFlow()
    override val turnAdmissionReady: Boolean get() = !BotMcpChanges.blocksNewTurns(admittedBotId) &&
        authoringSelectionFence.ready && pendingAuthoringAdmission?.ready != false &&
        (authoringSessionBoundary?.permits(activeSession.value?.sessionId) != false)

    private fun ownsTurnFiles(sessionId: String): Boolean = !closed.get() && turnAdmissionReady &&
        activeSession.value?.sessionId?.let(::canonicalSessionId) == sessionId

    override suspend fun turnFileSnapshots(sessionId: String): List<TurnFileEntry> =
        kotlinx.coroutines.withContext(Dispatchers.IO) {
            if (!ownsTurnFiles(sessionId)) return@withContext emptyList()
            handle.turnFileSnapshots(sessionId).map { TurnFileEntry(it.token, it.files, it.action) }
        }

    override suspend fun applyTurnFileAction(sessionId: String, token: String, undo: Boolean): String =
        kotlinx.coroutines.withContext(Dispatchers.IO) {
            if (!ownsTurnFiles(sessionId)) return@withContext "unavailable"
            handle.applyTurnFileAction(sessionId, token, undo)
        }

    internal fun reserveAuthoringSelection(): Boolean = !closed.get() && authoringSourceIdentity != null && authoringSelectionFence.reserve()
    internal fun releaseAuthoringSelection() = authoringSelectionFence.release()
    internal suspend fun authoritativeAuthoringWorkspace(): com.lingxi.code.project.SessionWorkspaceState =
        kotlinx.coroutines.withContext(Dispatchers.IO) {
            val state = handle.workspaceState()
            com.lingxi.code.project.SessionWorkspaceState(state.sessionId, state.cwd, state.projectRoot,
                state.additionalDirectories, state.transcriptPath)
        }

    internal fun acknowledgeAuthoringBinding(
        identity: com.lingxi.code.project.AuthoringSourceIdentity,
        sessionId: String,
    ): Boolean {
        val active = activeSession.value?.sessionId?.let(::canonicalSessionId) ?: return false
        if (initialRecoverySpec.sessionMode != SessionMode.Code || authoringSessionBoundary?.permits(active) != true) return false
        return pendingAuthoringAdmission?.acknowledge(identity, active, canonicalSessionId(sessionId)) ?: false
    }

    /** A provisional cold owner is not authorized until its real resumed transcript has been checked. */
    private fun recoverAuthoringAfterNativeResume(context: Context, intent: com.lingxi.code.apps.AuthoringIntent) {
        coldAuthoringIntent = context to intent
        coldAuthoringRecovery.value = ColdAuthoringRecoveryState.Preparing
        eventScope.launch {
            try {
                retryColdAuthoringRecovery()
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // The owner-local retry remains available without destroying this source.
            }
        }
    }

    override suspend fun retryColdAuthoringRecovery() = coldAuthoringRecoveryMutex.withLock {
        com.lingxi.code.distribution.requireLocalApps()
        val (context, intent) = checkNotNull(coldAuthoringIntent)
        if (coldAuthoringRecovery.value == ColdAuthoringRecoveryState.Ready) return@withLock
        coldAuthoringRecovery.value = ColdAuthoringRecoveryState.Preparing
        try {
            kotlinx.coroutines.withTimeout(20_000L) {
                combine(activeSession, workspace) { active, current -> active to current }
                    .first { (active, current) -> active != null && current != null }
            }
            val identity = checkNotNull(authoringSourceIdentity)
            fun matches(): Boolean {
                val current = activeSession.value
                return !closed.get() && com.lingxi.code.apps.coldAuthoringResumeMatches(intent, current?.sessionId,
                    current?.mode, current?.kind == SessionActivationKind.Resumed, workspace.value)
            }
            com.lingxi.code.apps.completeColdAuthoringRecovery(
                matches = ::matches,
                register = {
                    com.lingxi.code.apps.UnifiedLocalApps.get(context).getOrRecoverAuthoringGrant(
                        intent.sourceDirectory, intent.projectId, checkNotNull(intent.sessionId), SessionMode.Code)
                },
                persist = {
                    val store = com.lingxi.code.apps.AuthoringIntentStore(context)
                    store.markBindingConfirmed(intent.selectionId, checkNotNull(intent.sessionId))
                    val request = store.readRequest(intent.selectionId)
                    if (request != null && request.operation != "bind") store.markRequestCompleted(intent.selectionId)
                },
                admit = { acknowledgeAuthoringBinding(identity, checkNotNull(intent.sessionId)) },
            )
            coldAuthoringRecovery.value = ColdAuthoringRecoveryState.Ready
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            if (!closed.get()) coldAuthoringRecovery.value = ColdAuthoringRecoveryState.Failed
            throw cancelled
        } catch (failure: Exception) {
            coldAuthoringRecovery.value = ColdAuthoringRecoveryState.Failed
            android.util.Log.w("EngineConversationSource", "Authoring recovery remains unavailable", failure)
            throw failure
        }
    }

    override val recoverySpec: ConversationRecoverySpec
        get() {
            val current = workspace.value?.takeIf { workspace ->
                activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(workspace.sessionId)
            }
            val spec = initialRecoverySpec.copy(transcriptPath =
                current?.transcriptPath?.takeIf(String::isNotBlank) ?: initialRecoverySpec.transcriptPath)
            val directory = current?.cwd ?: return spec
            val home = userHomeGuestPath
            if (directory != home && !directory.startsWith("$home/")) return spec
            val relative = directory.removePrefix(home).removePrefix("/")
            return spec.copy(hostPath = java.io.File(userHomePath, relative).absolutePath, guestPath = directory, additionalDirectories = current.additionalDirectories)
        }

    override val workspaceState = workspace.asStateFlow()

    internal fun newSideChatSource(): SideChatSource {
        requireSideChatParentAdmission(turnAdmissionReady)
        val parentSessionId = checkNotNull(activeSession.value?.sessionId) { "Conversation session is not ready" }
        return SideChatSource(handle, parentSessionId, { activeSession.value?.sessionId }) { turnAdmissionReady }
    }

    private val durableAttachMutex = Mutex()
    private val durableAttachCoordinator = DurableAttachCoordinator()
    private val retainedUiTranscript = RetainedConversationTranscriptStore()
    @Volatile private var headlessUiSnapshotRequested = false
    private val headlessSnapshotMutex = Mutex()

    internal fun requestHeadlessUiSnapshot() {
        // A retained UI projection can belong to A while headless execution has
        // already completed A and B. It cannot suppress this display refresh.
        headlessUiSnapshotRequested = true
    }

    override suspend fun prepareHeadlessUiActivation(activation: ActivatedSession, onOwner: (Long, Boolean) -> Unit): ActivatedSession =
        run {
            if (!headlessUiSnapshotRequested) return@run activation
            val selection = queuedTurns.recover(activation.sessionId)
            selection.record?.let { onOwner(it.turnId, selection.executorActive || (!it.queuedOwner && !resumeOnUiAttach)) }
            val fresh = captureUiSnapshot(activation)
            check(activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(activation.sessionId)) { "Conversation changed during headless UI refresh" }
            fresh.copy(transcriptComplete = selection.record == null)
        }

    override fun confirmHeadlessUiActivation(activation: ActivatedSession) {
        if (activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(activation.sessionId)) {
            headlessUiSnapshotRequested = false
        }
    }

    override suspend fun snapshotForQueuedHandoff(): List<Message>? =
        activeSession.value?.let { captureUiSnapshot(it).transcript }

    private suspend fun captureUiSnapshot(activation: ActivatedSession): ActivatedSession = eventRelay.awaitSnapshot(eventScope.async {
        headlessSnapshotMutex.withLock {
            val capture = HeadlessSnapshotCapture(canonicalSessionId(activation.sessionId))
            check(snapshotCapture.compareAndSet(null, capture))
            try {
                refreshHeadlessConversationSnapshot(activation.copy(kind = SessionActivationKind.Resumed, retainedProjection = null),
                    capture.replies, { command -> withContext(NonCancellable) { handle.submit(command) } }, strings)
            } finally { snapshotCapture.compareAndSet(capture, null) }
        }
    })

    internal fun ownsDurableTurn(sessionId: String, turnId: Long, generation: String): Boolean {
        val record = durableTurns.load() ?: return false
        return recoverySpec.runtimeGeneration == generation &&
            canonicalSessionId(record.sessionId) == canonicalSessionId(sessionId) &&
            record.turnId == turnId &&
            activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(sessionId)
    }

    override fun retainUiTranscript(snapshot: RetainedConversationTranscript) {
        retainedUiTranscript.save(snapshot)
    }

    override fun retainedUiActivation(activation: ActivatedSession): ActivatedSession =
        retainedUiTranscript.activation(activation)

    private var headlessRecoveryJob: kotlinx.coroutines.Job? = null
    private val headlessRecoveryWake = MutableStateFlow(0L)

    init {
        com.lingxi.code.voice.audio.AndroidAudioSessionContext.bind(
            com.lingxi.code.voice.audio.AudioOwnerKey.computerUse(initialRecoverySpec.ownerKey), handle,
        )
        if (autoAttachDurableTurns) startHeadlessRecovery()
    }

    /** Called after the service monitor has subscribed to recovery events. */
    @Synchronized internal fun startHeadlessRecovery() {
        if (headlessRecoveryJob?.isActive != true) {
            headlessRecoveryJob = eventScope.launch {
                combine(activeSession, headlessRecoveryWake) { activated, _ -> activated }.collect { activated ->
                    if (activated == null) return@collect
                    try {
                        val selection = queuedTurns.recover(activated.sessionId)
                        selection.record?.takeIf { it.queuedOwner }?.let { ConversationServiceOwners.adoptQueuedExecutor(
                            recoverySpec, it.sessionId, it.turnId, selection.executorActive) }
                        queuedTurns.rejectionNotice(selection)?.let { eventRelay.send(it) }
                        val record = selection.record ?: run {
                            selection.repairPendingId?.takeIf { SharingConsent.admit(prompt = false, launch = providerLaunch) }?.let { handle.submit(ClientCommand.ResumeTurn(it.toULong())) }
                            return@collect
                        }
                        if (canonicalSessionId(activated.sessionId) == canonicalSessionId(record.sessionId)) {
                            attachAndResume(record, forceAttach = false, knownLiveExecutor = selection.executorActive)
                        }
                    } catch (cancelled: kotlinx.coroutines.CancellationException) {
                        throw cancelled
                    } catch (failure: Exception) {
                        android.util.Log.w("ConversationRecovery", "Headless attach failed; it can be retried", failure)
                    }
                }
            }
        } else {
            headlessRecoveryWake.value++
        }
    }

    /** UI takes over attachment, while the service remains a passive observer. */
    internal fun claimDurableTurnForUi() {
        durableAttachCoordinator.claimForUi()
    }

    /**
     * Update whether a UI Attach must also Resume. This is changed by the
     * process coordinator when ownership moves between a retained headless
     * executor and a fresh UI source; the immutable construction path alone
     * cannot distinguish those lifecycles.
     */
    internal fun setUiAttachResumeRequired(required: Boolean) {
        resumeOnUiAttach = required
    }

    /** Allow service redelivery to resume ownership after the UI is destroyed. */
    internal fun releaseDurableTurnToHeadless() {
        durableAttachCoordinator.releaseToHeadless()
    }

    override val clientEvents: Flow<ClientEvent> = events

    override fun queuedExecutorFor(event: ClientEvent): Long? = queuedTurns.executorFor(event)
    internal fun queuedOwnerFor(event: ClientEvent): Long? = queuedTurns.ownerFor(event)
    override fun queuedRecoveryOwnerFor(event: ClientEvent): Long? = queuedTurns.ownerFor(event)
    override fun queuedProjectionSessionFor(event: ClientEvent): String? = queuedTurns.sessionFor(event)
    override fun rawProjectionOwnerFor(event: ClientEvent): Long? = queuedTurns.rawOwnerFor(event)
    override fun isDurableAttachSnapshot(event: ClientEvent): Boolean = queuedTurns.isAttachSnapshot(event)
    override fun requiresQueuedTranscriptRepair(event: ClientEvent): Boolean = queuedTurns.requiresTranscriptRepair(event)
    internal fun isQueuedRejection(event: ClientEvent): Boolean = queuedTurns.isRejection(event)
    override fun hasQueuedTurnRecovery(): Boolean = queuedTurns.blocksNewTurn()

    override val canWithdrawQueuedPrompt: Boolean get() = true
    override suspend fun withdrawQueuedPrompt(expectedSessionId: String, turnId: Long): Boolean =
        kotlinx.coroutines.withContext(Dispatchers.IO) {
            queuedTurns.withdraw(expectedSessionId, turnId) {
                handle.withdrawQueuedPrompt(expectedSessionId, turnId.toULong())
            }
        }

    override suspend fun submitQueuedPrompt(command: ClientCommand.SendPrompt, ownerTurnId: Long,
                                           tryBeginNative: () -> Boolean, onNotAdmitted: () -> Unit) {
        if (!SharingConsent.admit(launch = providerLaunch)) { onNotAdmitted(); return }
        check(turnAdmissionReady) { "Authoring binding is not ready" }
        try {
            val priority = pendingPriority()
            queuedTurns.submit(command, ownerTurnId, tryBeginNative, onNotAdmitted) {
                if (command.promptMode == null) handle.submitFollowUp(command, ownerTurnId.toULong(), priority)
                else handle.submit(command)
            }
        } finally {
            eventScope.launch { repairQueuedDelivery() }
        }
    }

    private val queuedRepairMutex = Mutex()
    private suspend fun repairQueuedDelivery() = queuedRepairMutex.withLock {
        val session = activeSession.value?.sessionId ?: return@withLock
        if (!queuedTurns.blocksNewTurn()) return@withLock
        repeat(3) { attempt ->
            try {
                val selection = queuedTurns.recover(session)
                queuedTurns.rejectionNotice(selection)?.let { eventRelay.send(it) }
                val pending = selection.repairPendingId ?: return@withLock
                if (SharingConsent.admit(prompt = false, launch = providerLaunch)) handle.submit(ClientCommand.ResumeTurn(pending.toULong()))
                return@withLock
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (attempt < 2) kotlinx.coroutines.delay(100)
                else eventRelay.send(ClientEvent.SystemNotice("The queued prompt delivery remains unconfirmed. Reopen the conversation to retry recovery.".toClientTextDto(), true))
            }
        }
    }

    internal suspend fun observeForegroundSurface(expectedSession: String, expectedMode: SessionMode) {
        val active = activeSession.value ?: return
        if (closed.get() || !turnAdmissionReady || !active.transcriptComplete || active.mode != expectedMode ||
            canonicalSessionId(active.sessionId) != canonicalSessionId(expectedSession)) return
        observeMobileSurface(::submitClientCommand)
    }

    internal suspend fun branchAtReply(id: String, uuid: String, mode: SessionMode): String {
        val active = checkNotNull(activeSession.value)
        check(!closed.get() && authoringSessionBoundary == null && turnAdmissionReady &&
            active.transcriptComplete && canonicalSessionId(active.sessionId) == id && active.mode == mode)
        return handle.branchAtReply(id, uuid, mode.toDto())
    }

    override suspend fun submitClientCommand(command: ClientCommand) {
        if ((command is ClientCommand.UpdatePromptSuggestionContext || command is ClientCommand.RecordPromptSuggestionSubmission)
            && !SharingConsent.admit(prompt = false, launch = providerLaunch)) return
        if (requiresAiSharing(command)) {
            check(SharingConsent.admit(launch = providerLaunch)) { "Review AI sharing before sending." }
        }
        check(authoringSessionBoundary == null || (command !is ClientCommand.NewSession && command !is ClientCommand.ResumeSession &&
            command !is ClientCommand.ForkSession && command !== ClientCommand.ClearSession)) {
            "An authoring source cannot change its session"
        }
        check(turnAdmissionReady || maySubmitWhileAuthoringPending(command)) {
            "Authoring binding is not ready"
        }
        if (command is ClientCommand.LoadSessionAgentTranscript && command.agentId == "main") {
            eventScope.async { headlessSnapshotMutex.withLock { withContext(NonCancellable) { handle.submit(command) } } }.await()
        } else handle.submit(command)
    }

    override suspend fun readAccountLimits(scope: String, id: String, generation: Long): String =
        com.lingxi.code.bindings.android.providerAccountLimits(handle, scope, id, generation.toULong())

    override suspend fun providerAccountsSnapshot(): String = handle.providerAccountsSnapshot()

    override suspend fun providerAccountCommand(requestJson: String, credential: String?): String =
        handle.providerAccountCommand(requestJson, credential)

    override suspend fun refreshExecutionStatus(requestId: String) {
        handle.submit(ClientCommand.TaskList(statusFilter = null, requestId = requestId))
        handle.submit(ClientCommand.ListSessionAgents)
    }

    override suspend fun attachDurableTurnForUi(afterSequence: Long) {
        val activeId = activeSession.value?.sessionId ?: return
        val selection = queuedTurns.recover(activeId)
        selection.record?.takeIf { it.queuedOwner }?.let { ConversationServiceOwners.adoptQueuedExecutor(
            recoverySpec, it.sessionId, it.turnId, selection.executorActive) }
        queuedTurns.rejectionNotice(selection)?.let { eventRelay.send(it) }
        val record = selection.record?.takeIf { canonicalSessionId(it.sessionId) == canonicalSessionId(activeId) }
            ?: retainedUiTranscript.turnRecord(recoverySpec.scopeKey, activeId)
            ?: run { selection.repairPendingId?.takeIf { SharingConsent.admit(prompt = false, launch = providerLaunch) }?.let { handle.submit(ClientCommand.ResumeTurn(it.toULong())) }; return }
        if (
            activeSession.value?.let { canonicalSessionId(it.sessionId) } ==
                canonicalSessionId(record.sessionId)
        ) {
            attachAndResume(record, forceAttach = true, afterSequence = afterSequence, knownLiveExecutor = selection.executorActive)
        }
    }

    private suspend fun attachAndResume(
        record: DurableConversationTurnRecord,
        forceAttach: Boolean,
        afterSequence: Long = 0L,
        knownLiveExecutor: Boolean = false,
    ) {
        pendingAuthoringAdmission?.awaitReady()
        durableAttachMutex.withLock {
            val latest = durableTurns.load()?.takeIf {
                it.turnId == record.turnId && canonicalSessionId(it.sessionId) == canonicalSessionId(record.sessionId)
            } ?: record
            // A second Activity can claim the shared source while AttachTurn is
            // suspended. Snapshot the first claim's disposition before yielding;
            // that claim must still consume its required Resume exactly once.
            val resumeForThisAttach = resumeOnUiAttach
            val owner = if (forceAttach) DurableAttachOwner.Ui else DurableAttachOwner.Headless
            val request = DurableAttachRequest(
                sessionId = canonicalSessionId(latest.sessionId),
                turnId = latest.turnId,
                afterSequence = afterSequence.coerceAtLeast(0L),
            )
            if (!durableAttachCoordinator.reserve(request, owner)) return@withLock
            durableReplayGate.noteAttachRequested(
                turnId = latest.turnId,
                activation = activeSession.value?.takeIf { canonicalSessionId(it.sessionId) == canonicalSessionId(latest.sessionId) }
                    ?.let(retainedUiTranscript::activation),
                afterSequence = request.afterSequence,
            )
            try {
                queuedTurns.beginAttach(latest.turnId)
                handle.submit(
                    ClientCommand.AttachTurn(
                        turnId = latest.turnId.toULong(),
                        afterSequence = request.afterSequence.toULong(),
                    ),
                )
            } catch (error: Throwable) {
                durableReplayGate.cancelAttach(latest.turnId)
                durableAttachCoordinator.rollback(request, owner)
                ConversationHeadlessRecovery.markDurableAttachFailed(recoverySpec.ownerKey, this)
                throw DurableAttachFailure(latest.turnId, "attach", error)
            } finally {
                queuedTurns.endAttach(latest.turnId)
            }
            if (latest.queuedOwner) {
                val current = queryQueuedAdmissions(handle, latest.sessionId, listOf(latest.turnId)).single()
                if (current.settled && current.recovery != null) {
                    // No Resume of a historical owner while its successor runs.
                    eventRelay.send(ClientEvent.TurnRecoveryState(current.recovery))
                    return@withLock
                }
                if (current.executorActive) {
                    ConversationHeadlessRecovery.markDurableExecutorActive(recoverySpec.ownerKey, this)
                    return@withLock
                }
            }
            // Cold-process recovery needs ResumeTurn. A UI takeover resumes only
            // when the process coordinator reports that no headless/UI executor is
            // already attached to this source; retained-live sources only Attach.
            val needsResume = if (latest.queuedOwner) true else !knownLiveExecutor &&
                if (forceAttach) shouldResumeDurableTurn(true, resumeForThisAttach)
                else !ConversationHeadlessRecovery.hasLiveExecutor(recoverySpec.ownerKey, this)
            if (needsResume && SharingConsent.admit(prompt = false, launch = providerLaunch)) {
                try {
                    handle.submit(ClientCommand.ResumeTurn(latest.turnId.toULong()))
                } catch (error: Throwable) {
                    // The watcher can acquire this exact queued owner after
                    // the read-only proof but before Resume reaches native.
                    if (latest.queuedOwner && runCatching { queuedTurns.recover(latest.sessionId) }.getOrNull()
                            ?.let { it.executorActive && it.record?.turnId == latest.turnId } == true) {
                        ConversationHeadlessRecovery.markDurableExecutorActive(recoverySpec.ownerKey, this)
                        return@withLock
                    }
                    durableReplayGate.cancelAttach(latest.turnId)
                    durableAttachCoordinator.rollback(request, owner)
                    ConversationHeadlessRecovery.markDurableAttachFailed(recoverySpec.ownerKey, this)
                    throw DurableAttachFailure(latest.turnId, "resume", error)
                }
                ConversationHeadlessRecovery.markDurableExecutorActive(recoverySpec.ownerKey, this)
            }
        }
    }

    override suspend fun setPermissionMode(mode: String) {
        require(mode in com.lingxi.code.settings.PermissionModeOptions.values)
        handle.submit(ClientCommand.SetPermissionMode(mode))
    }

    /** A fresh engine session starts empty (the engine streams the transcript). */
    override fun initialMessages(): List<Message> = emptyList()

    /**
     * The engine's REAL model catalog + active id, driven OUT-OF-BAND by the
     * listener folding `ModelList` / `ModelChanged` through [reduceModelEvent]
     * (see [create]). The picker observes this; [setModel] confirms a pick.
     */
    override val modelState: StateFlow<EngineModelState> = models.asStateFlow()

    /**
     * The engine's REAL resumable-session catalog, driven OUT-OF-BAND by the
     * listener folding `SessionList` through [reduceSessionEvent] (see [create]).
     * The drawer observes this to render real history; [resumeSession] /
     * [newSession] act on a pick.
     */
    override val sessionState: StateFlow<EngineSessionState> = sessions.asStateFlow()

    /**
     * The engine's most recent active-session transition, driven OUT-OF-BAND by
     * the listener folding New/Resume events through [sessionActivationFrom]
     * (see [create]). The ViewModel observes this to
     * adopt the real session id and, on resume, replace the transcript with the
     * rehydrated conversation. Sibling of [sessionState] (the catalog); both
     * ride the same listener, neither the per-turn stream.
     */
    override val activeSessionState: StateFlow<ActivatedSession?> = activeSession.asStateFlow()

    override val mcpServers: StateFlow<List<MCPServer>> = mcp.asStateFlow()

    override suspend fun refreshMcpServers() {
        try {
            handle.submit(ClientCommand.RefreshListings(which = listOf(ListingKindDto.MCP)))
        } catch (_: Throwable) {
            // A RefreshListings that can't be delivered leaves the MCP list as-is;
            // the settings page keeps whatever it last rendered (mock if empty).
        }
    }

    override suspend fun assistantActivityPreview(sessionId: String, through: ULong): String =
        handle.assistantActivityPreview(sessionId, through)

    override suspend fun refreshSessions() {
        try {
            handle.submit(completeSessionListCommand())
        } catch (t: Throwable) {
            sessions.value = EngineSessionState.error(
                strings.resolve(
                    R.string.chat_error_session_list_failed,
                    "会话列表加载失败：%1\$s",
                    "${t.message ?: t::class.simpleName}",
                ),
            )
        }
    }

    suspend fun prepareSessionMetadata(sessionId: String, transcriptPath: String, mode: SessionMode): suspend (String?) -> Unit {
        check(!closed.get() && turnAdmissionReady)
        val receipt = handle.captureWorkspaceMetadata(sessionId, transcriptPath, mode.toDto())
        return { title ->
            check(!closed.get() && turnAdmissionReady)
            if (title == null) handle.touchWorkspaceSession(receipt)
            else handle.renameWorkspaceSession(receipt, title)
        }
    }

    override suspend fun changeWorkspace(path: String, expectedSessionId: String) {
        if (authoringSourceIdentity == null) handle.changeWorkspace(path, expectedSessionId)
        else {
            check(turnAdmissionReady) { "The authoring workspace is unavailable" }
            authoringSelectionFence.mutateWorkspace { handle.changeWorkspace(path, expectedSessionId) }
        }
        refreshSessions()
    }

    override suspend fun addWorkspaceDirectory(path: String, expectedSessionId: String) {
        if (authoringSourceIdentity == null) handle.addWorkspaceDirectory(path, expectedSessionId)
        else {
            check(turnAdmissionReady) { "The authoring workspace is unavailable" }
            authoringSelectionFence.mutateWorkspace { handle.addWorkspaceDirectory(path, expectedSessionId) }
        }
        refreshSessions()
    }

    override suspend fun resumeSession(uuid: String) {
        if (uuid.isBlank()) return
        check(authoringSessionBoundary == null || authoringSessionBoundary.permits(uuid)) { "Authoring source belongs to another session" }
        if (activeSession.value?.sessionId?.let(::canonicalSessionId) != canonicalSessionId(uuid)) {
            retainedUiTranscript.clear()
            headlessUiSnapshotRequested = false
        }
        val record = durableTurns.load()
        if (record != null && canonicalSessionId(uuid) != canonicalSessionId(record.sessionId)) {
            durableTurns.clear()
        }
        // Propagate command failures: the ViewModel must keep the composer gated
        // and surface an explicit session error instead of pretending the locally
        // selected transcript was resumed.
        val activePath = recoverySpec.transcriptPath.takeIf {
            activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(uuid)
        }
        val catalogPath = sessions.value.rows.firstOrNull {
            canonicalSessionId(it.uuid) == canonicalSessionId(uuid) && it.mode == initialRecoverySpec.sessionMode
        }?.transcriptPath
        val path = (activePath ?: catalogPath)?.takeIf(String::isNotBlank)
            ?: throw IllegalStateException("The selected conversation transcript is unavailable")
        handle.resumeWorkspaceSession(canonicalSessionId(uuid), path)
    }

    override suspend fun newSession() {
        check(authoringSessionBoundary == null) { "A new authoring session needs its own source" }
        retainedUiTranscript.clear()
        headlessUiSnapshotRequested = false
        durableTurns.clear()
        handle.submit(ClientCommand.NewSession(cwd = null, model = null, mode = initialRecoverySpec.sessionMode.toDto()))
    }

    override suspend fun newSession(cwd: String) {
        check(authoringSessionBoundary == null) { "A new authoring session needs its own source" }
        retainedUiTranscript.clear()
        headlessUiSnapshotRequested = false
        durableTurns.clear()
        handle.submit(ClientCommand.NewSession(cwd = cwd, model = null, mode = initialRecoverySpec.sessionMode.toDto()))
    }

    internal suspend fun sessionAccount(sessionId: String) = handle.sessionAccount(sessionId)

    internal suspend fun setSessionAccount(sessionId: String, request: String) {
        check(turnAdmissionReady && !closed.get())
        handle.setSessionAccount(sessionId, request)
        // A pin on the current model does not produce a ModelChanged event.
        if (!closed.get() && activeSession.value?.sessionId?.let(::canonicalSessionId) == sessionId) {
            refreshAccountMedia()
        }
    }

    override suspend fun setModel(id: String) {
        if (id.isBlank()) return
        // Let the caller surface delivery/rejection errors; only ModelChanged
        // advances modelState, so a failed switch retains the confirmed model.
        handle.submit(ClientCommand.SetModel(model = id.toClientTextDto()))
    }

    override suspend fun setReasoningSelection(id: String) {
        // Like setModel: only the engine's controls snapshot moves the selection.
        handle.submit(ClientCommand.SetReasoningSelection(selection = ReasoningControl.selection(id)))
    }

    /**
     * The head parked permission request, driven by the engine's outbound
     * `AndroidPermissionSink.onRequest` (registered in [create]). The UI observes
     * this and resolves it via [approvePermission] / [denyPermission].
     */
    override val pendingPermission: StateFlow<PermissionPromptState?> =
        permissions.asStateFlow()

    override suspend fun approvePermission(
        requestId: ULong,
        response: PermissionResponseDto,
    ) {
        if (!SharingConsent.admit(launch = providerLaunch)) return
        submitPermissionResolution {
            handle.submit(ClientCommand.ApprovePermission(requestId = requestId, response = response))
        }
    }

    override suspend fun denyPermission(requestId: ULong) {
        submitPermissionResolution {
            handle.submit(ClientCommand.DenyPermission(requestId = requestId))
        }
    }

    /**
     * Submit the user's decision without speculatively mutating the queue. The
     * engine emits `PermissionRequestResolved` for approved, denied, cancelled,
     * and expired gates; that correlated event is the sole dequeue authority.
     * A delivery failure deliberately leaves the prompt available for retry.
     */
    private inline fun submitPermissionResolution(
        submit: () -> Unit,
    ) {
        try {
            submit()
        } catch (_: Throwable) {
            // Keep the request visible. The engine may still resolve it later,
            // otherwise the user can retry after reconnecting.
        }
    }

    override fun submit(text: String, images: List<ImageRefDto>): Flow<ReplyEvent> =
        submit(text, images, nextFallbackTurnId())

    override fun submit(text: String, images: List<ImageRefDto>, turnId: Long): Flow<ReplyEvent> =
        submit(text, images, turnId, null, null)

    override suspend fun awaitTurnTranscriptPath(): String {
        val id = activeSession.value?.sessionId ?: error("Conversation session is not ready")
        val value = kotlinx.coroutines.withTimeoutOrNull(20_000L) {
            workspace.first { state -> state != null && canonicalSessionId(state.sessionId) == canonicalSessionId(id) &&
                state.transcriptPath.isNotBlank() }
        } ?: error("The conversation transcript is unavailable")
        check(activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(id)) {
            "Conversation session changed before submission"
        }
        return checkNotNull(value).transcriptPath
    }

    override val visualizationHost: VisualizationHost? by lazy {
        runCatching { handle.visualizationHost(VISUALIZATION_ORIGIN) }.getOrNull()
    }

    override fun submit(
        text: String,
        images: List<ImageRefDto>,
        turnId: Long,
        visualizationContext: VisualizationRef?,
        promptMode: PromptModeDto?,
    ): Flow<ReplyEvent> = submitForComposer(text, images, turnId, visualizationContext, promptMode, onNotAdmitted = {})

    internal suspend fun nativeVoiceReply(binding: Pair<String, String>, target: NativeReplyTarget, wave: ByteArray): ByteArray {
        suspend fun current() = recordingBinding() == binding && (target.question == null ||
            (target.profile == binding.second && modelState.value.active.substringAfterLast('/') == target.model))
        check(current())
        return collectVoiceReply(handle, binding.first, target, wave) { current() }.also { check(current()) }
    }

    internal suspend fun recordingBinding(): Pair<String, String>? {
        val target = org.json.JSONObject(handle.audioSessionContext())
        val session = target.optString("sessionId")
        val profile = target.optString("profileId")
        if (target.isNull("profileId") || profile.isBlank() || session.isBlank() ||
            canonicalSessionId(session) != activeSession.value?.sessionId?.let(::canonicalSessionId)) return null
        return session to profile
    }

    override fun submitForComposer(
        text: String, images: List<ImageRefDto>, turnId: Long,
        visualizationContext: VisualizationRef?, promptMode: PromptModeDto?, onNotAdmitted: () -> Unit,
        tryBeginNative: () -> Boolean,
        bindNativeIdentity: (NativePromptIdentity) -> Boolean,
        onNativeResult: (Result<Unit>) -> Unit,
    ): Flow<ReplyEvent> =
        submitWithRecording(text, images, turnId, visualizationContext, promptMode, onNotAdmitted,
            tryBeginNative, bindNativeIdentity, onNativeResult, null)

    internal fun submitWithRecording(
        text: String, images: List<ImageRefDto>, turnId: Long,
        visualizationContext: VisualizationRef?, promptMode: PromptModeDto?, onNotAdmitted: () -> Unit,
        tryBeginNative: () -> Boolean,
        bindNativeIdentity: (NativePromptIdentity) -> Boolean,
        onNativeResult: (Result<Unit>) -> Unit,
        recording: RecordedPrompt?,
    ): Flow<ReplyEvent> =
        // Subscribe-before-submit: the returned reply stream maps the shared
        // engine flow through `mapReplyStream`, but the `SendPrompt` is fired
        // from `events.onSubscription { … }` — which runs ONLY AFTER this
        // collector is registered as a subscriber of the SharedFlow. That ordering
        // closes the race the prior `flow { submit(); emitAll(events…) }` had: a
        // `TextDelta` emitted by the engine's listener thread in the window between
        // `submit` returning and the collector subscribing is no longer dropped,
        // because the collector is already subscribed before the turn is spawned.
        mapReplyStream(
            events.onSubscription {
                var nativeAttempted = false
                var preparedSessionId: String? = null
                try {
                    submitDurableTurn(
                        prepare = {
                            check(SharingConsent.admit(launch = providerLaunch)) { "Review AI sharing and apply provider changes before sending." }
                            check(turnAdmissionReady) { "Authoring binding is not ready" }
                            awaitTurnTranscriptPath()
                            permissionIngress.beginTurn()
                            val sessionId = checkNotNull(activeSession.value?.sessionId) { "Conversation session is not ready" }
                            durableTurns.begin(sessionId, turnId)
                            preparedSessionId = sessionId
                        },
                        submit = {
                            val sessionId = checkNotNull(preparedSessionId)
                            if (activeSession.value?.sessionId?.let(::canonicalSessionId) != canonicalSessionId(sessionId) ||
                                !bindNativeIdentity(NativePromptIdentity(sessionId))) {
                                onNotAdmitted()
                                error("Conversation session changed before submission")
                            }
                            if (!tryBeginNative()) throw kotlinx.coroutines.CancellationException("Turn cancelled before submission")
                            nativeAttempted = true
                            submitWithReceipt(
                                submit = {
                                    if (recording != null) {
                                        check(recordingBinding() == recording.binding)
                                        handle.submit(ClientCommand.SendAudioPrompt(
                                            recording.binding.first, recording.binding.second, recording.model,
                                            turnId.toULong(), recording.question,
                                            android.util.Base64.encodeToString(recording.wav, android.util.Base64.NO_WRAP),
                                        ))
                                    } else handle.submit(ClientCommand.SendPrompt(
                                        text = text.toClientTextDto(), promptMode = promptMode, images = images,
                                        turnId = turnId.toULong(), visualizationContext = visualizationContext?.toDto(),
                                    ))
                                },
                                record = onNativeResult,
                            )
                        },
                        onNotAdmitted = onNotAdmitted,
                    )
                } catch (t: Throwable) {
                    if (t is kotlinx.coroutines.CancellationException) {
                        if (!nativeAttempted) { permissionIngress.endTurn(); runCatching { durableTurns.clear(turnId) } }
                        throw t
                    }
                    permissionIngress.endTurn()
                    if (!nativeAttempted) runCatching { durableTurns.clear(turnId) }
                    // Inject the build/submit failure into the same stream the
                    // collector is already reading, so the mapper terminates it.
                    emit(
                        ClientEvent.Error(
                            kind = ErrorKindDto.TRANSPORT,
                            message = strings.resolve(
                                R.string.chat_error_engine_submit_failed,
                                "引擎错误：%1\$s",
                                "${t.message ?: t::class.simpleName}",
                            ).toClientTextDto(),
                        ),
                    )
                }
            },
            strings,
            expectedTurnId = turnId,
            expectedSessionId = activeSession.value?.sessionId,
        )

    override suspend fun currentNativePromptIdentity(): NativePromptIdentity? =
        activeSession.value?.sessionId?.let { NativePromptIdentity(it).canonical() }

    override suspend fun clearNotAdmitted(identity: NativePromptIdentity, turnId: Long): Boolean =
        identity.sideId == null && currentNativePromptIdentity() == identity.canonical() &&
            durableTurns.clearNotAdmitted(identity.sessionId, turnId)

    override fun submitSlashCommand(
        raw: ClientTextDto,
        images: List<ImageRefDto>,
        turnId: Long,
        onNotAdmitted: () -> Unit,
        tryBeginNative: () -> Boolean,
    ): Flow<ReplyEvent> =
        mapReplyStream(
            events.onSubscription {
                var nativeAttempted = false
                try {
                    submitDurableTurn(
                        prepare = {
                            check(SharingConsent.admit(launch = providerLaunch)) { "Review AI sharing and apply provider changes before sending." }
                            check(turnAdmissionReady) { "Authoring binding is not ready" }
                            awaitTurnTranscriptPath()
                            permissionIngress.beginTurn()
                            activeSession.value?.sessionId?.let { sessionId -> durableTurns.begin(sessionId, turnId) }
                        },
                        submit = {
                            if (!tryBeginNative()) throw kotlinx.coroutines.CancellationException("Turn cancelled before submission")
                            nativeAttempted = true
                            handle.submit(runSlashCommandClientCommand(raw, images, turnId))
                        },
                        onNotAdmitted = onNotAdmitted,
                    )
                } catch (t: Throwable) {
                    if (t is kotlinx.coroutines.CancellationException) {
                        if (!nativeAttempted) { permissionIngress.endTurn(); runCatching { durableTurns.clear(turnId) } }
                        throw t
                    }
                    permissionIngress.endTurn()
                    if (!nativeAttempted) runCatching { durableTurns.clear(turnId) }
                    emit(
                        ClientEvent.Error(
                            kind = ErrorKindDto.TRANSPORT,
                            message = strings.resolve(
                                R.string.chat_error_engine_submit_failed,
                                "引擎错误：%1\$s",
                                "${t.message ?: t::class.simpleName}",
                            ).toClientTextDto(),
                        ),
                    )
                }
            }.filter { event -> slashCommandEventBelongsToTurn(event, turnId) },
            strings,
            acceptSlashCommandResults = true,
            expectedTurnId = turnId,
        )

    override suspend fun cancel() {
        cancel(null)
    }

    override suspend fun cancel(turnId: Long?) {
        // Narrow `Cancel(turnId = null)` cancels the current turn (bindings doc:
        // "None cancels the current one"). The engine emits `TurnEnded`, which
        // flows back through the active `submit` stream as `ReplyEvent.End`.
        // Do not clear permission UI speculatively here: a background agent can own the prompt while the main turn is being cancelled. The
        // correlated PermissionRequestResolved event is the only authority that
        // removes a parked request.
        // The host intentionally returns Ok for a stale id or when no turn is
        // active.  A successful command submission therefore is not evidence
        // that this durable checkpoint was cancelled.  Keep the client record
        // until its correlated terminal TurnRecoveryState arrives.
        submitTurnCancellation(permissionIngress) {
            handle.submit(ClientCommand.Cancel(turnId = turnId?.toULong()))
        }
    }

    override suspend fun discardDurableTurn(turnId: Long) {
        cancel(turnId)
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        // A native command may retain the engine after destroy() returns. Close
        // this exact attachment now so a replacement can wait for its drain.
        runCatching { mediaHost.beginEngineAttachmentDrain(handle) }.onFailure {
            android.util.Log.w("EngineConversationSource", "Could not start media attachment drain", it)
        }
        com.lingxi.code.voice.audio.AndroidAudioSessionContext.releaseIfBound(
            com.lingxi.code.voice.audio.AudioOwnerKey.computerUse(initialRecoverySpec.ownerKey), handle,
        )
        com.lingxi.code.voice.audio.AndroidAudioSessionContext.detach(handle)
        mediaContextBindings.close()
        ConversationHeadlessRecovery.unregister(recoverySpec.ownerKey, this)
        eventRelay.close()
        eventScope.cancel()
        runCatching { handle.destroy() }
    }

    internal suspend fun runLocalBotTurn(model: String, role: String, prompt: String): String {
        check(!closed.get() && providerLaunch != null && SharingConsent.admit(launch = providerLaunch))
        val result = runHostedBot(model, role, prompt, "[]")
        return org.json.JSONObject(result).getString("text")
    }

    // Borrow the provider transport only. No shared prompt enters the active conversation.
    internal suspend fun runHostedBot(model: String, instructions: String, prompt: String, offersJson: String): String {
        fun admitted() = !closed.get() && providerLaunch != null &&
            SharingConsent.admit(prompt = false, launch = providerLaunch)
        check(admitted())
        val result = com.lingxi.code.bindings.android.runHostedBotTurn(handle, model, instructions, prompt, offersJson)
        check(admitted())
        return result
    }

    fun activateAudioContext() { com.lingxi.code.voice.audio.AndroidAudioSessionContext.attach(handle) }

    internal fun bindAudioOwner(owner: com.lingxi.code.voice.audio.AudioOwnerKey) {
        com.lingxi.code.voice.audio.AndroidAudioSessionContext.bind(owner, handle)
    }

    override fun engineSourceForBackgroundRetention(): EngineConversationSource = this

    companion object {
        private val fallbackTurnIds = java.util.concurrent.atomic.AtomicLong(
            (System.currentTimeMillis() * 1_000L).coerceAtLeast(1L),
        )

        private fun nextFallbackTurnId(): Long = fallbackTurnIds.incrementAndGet()

        /** Claim reusable sources on the UI lane; only a new native engine is
         * constructed in IO. Cancellation owns and closes only that new handle.
         */
        internal suspend fun createInBackground(
            context: Context,
            projectWorkspace: ProjectWorkspace? = null,
            workspaceKey: String? = null,
            sessionMode: SessionMode,
            linuxRuntimeMode: LinuxRuntimeMode = LinuxRuntimeMode.MobileLinux,
            reuseProcessSource: Boolean = true,
            currentSource: ConversationSource? = null,
            expectedSessionId: String? = null,
            initialSessionTranscriptPath: String? = null,
            runtimeGeneration: String = java.util.UUID.randomUUID().toString(),
            strictRuntimeGeneration: Boolean = false,
            pendingAuthoringAdmission: com.lingxi.code.project.PendingAuthoringAdmission? = null,
        ): ConversationSource {
            if (expectedSessionId != null && initialSessionTranscriptPath.isNullOrBlank()) {
                return UnavailableConversationSource("The selected conversation transcript is unavailable")
            }
            if (reuseProcessSource && expectedSessionId != null) {
                ConversationServiceOwners.initialize(context.applicationContext)
                ConversationServiceOwners.persisted(context.applicationContext).firstOrNull { snapshot ->
                    val saved = snapshot.recoverySpec
                    saved != null && matchesRetainedConversationOwner(saved, snapshot.sessionId,
                        ConversationRecoverySpec(
                            projectId = if (workspaceKey == "global" || workspaceKey == "scheduled") null else projectWorkspace?.projectId,
                            hostPath = projectWorkspace?.hostPath, sessionMode = sessionMode, linuxRuntimeMode = linuxRuntimeMode,
                            workspaceKey = workspaceKey ?: projectWorkspace?.projectId?.let { "project.$it" } ?: "global",
                            transcriptPath = initialSessionTranscriptPath,
                        ), expectedSessionId)
                }?.let { ConversationHeadlessRecovery.recover(context.applicationContext, it) }
            }
            val spec = ConversationRecoverySpec(
                projectId = if (workspaceKey == "global" || workspaceKey == "scheduled") null else projectWorkspace?.projectId,
                hostPath = projectWorkspace?.hostPath,
                sessionMode = sessionMode,
                linuxRuntimeMode = linuxRuntimeMode,
                workspaceKey = workspaceKey ?: projectWorkspace?.projectId?.let { "project.$it" } ?: "global",
                guestPath = projectWorkspace?.guestPath,
                additionalDirectories = projectWorkspace?.additionalDirectories.orEmpty(),
                transcriptPath = initialSessionTranscriptPath,
                runtimeGeneration = runtimeGeneration,
            )
            if (reuseProcessSource) {
                if (currentSource?.recoverySpec == spec) return currentSource
                when (val claim = ConversationHeadlessRecovery.acquireForUi(spec, conversationStrings(context), expectedSessionId, strictRuntimeGeneration)) {
                    is ConversationHeadlessRecovery.UiSourceClaim.Existing -> return claim.source
                    is ConversationHeadlessRecovery.UiSourceClaim.Pending -> return claim.source
                    ConversationHeadlessRecovery.UiSourceClaim.Build -> Unit
                    ConversationHeadlessRecovery.UiSourceClaim.WrongGeneration -> return UnavailableConversationSource("Conversation owner has changed")
                }
            }
            return prepareConversationSource {
                create(context, projectWorkspace, workspaceKey, sessionMode, linuxRuntimeMode,
                    reuseProcessSource = reuseProcessSource, replaceProcessSource = true,
                    expectedSessionId = expectedSessionId, initialSessionTranscriptPath = initialSessionTranscriptPath,
                    runtimeGeneration = runtimeGeneration, pendingAuthoringAdmission = pendingAuthoringAdmission)
            }
        }

        /**
         * Build the engine + register the event-bridging listener, or return an
         * explicit unavailable source when the engine is not usable.
         */
        internal fun create(
            context: Context,
            projectWorkspace: ProjectWorkspace? = null,
            workspaceKey: String? = null,
            sessionMode: SessionMode,
            linuxRuntimeMode: LinuxRuntimeMode = LinuxRuntimeMode.MobileLinux,
            reuseProcessSource: Boolean = true,
            /**
             * A reconnect: build a fresh engine although the UI already holds
             * this scope's source. [ConversationHeadlessRecovery.register] then
             * moves the scope to the new source, so closing the old one is safe.
             */
            replaceProcessSource: Boolean = false,
            expectedSessionId: String? = null,
            initialSessionTranscriptPath: String? = null,
            runtimeGeneration: String = java.util.UUID.randomUUID().toString(),
            autoAttachDurableTurns: Boolean = !reuseProcessSource,
            registerOnCreate: Boolean = true,
            pendingAuthoringAdmission: com.lingxi.code.project.PendingAuthoringAdmission? = null,
        ): ConversationSource {
            val recoverySpec = ConversationRecoverySpec(
                projectId = if (workspaceKey == "global" || workspaceKey == "scheduled") null else projectWorkspace?.projectId,
                hostPath = projectWorkspace?.hostPath,
                sessionMode = sessionMode,
                linuxRuntimeMode = linuxRuntimeMode,
                workspaceKey = workspaceKey ?: projectWorkspace?.projectId?.let { "project.$it" } ?: "global",
                guestPath = projectWorkspace?.guestPath,
                additionalDirectories = projectWorkspace?.additionalDirectories.orEmpty(),
                transcriptPath = initialSessionTranscriptPath,
                runtimeGeneration = runtimeGeneration,
            )
            if (reuseProcessSource && !replaceProcessSource) {
                when (
                    val claim = ConversationHeadlessRecovery.acquireForUi(
                        recoverySpec = recoverySpec,
                        strings = conversationStrings(context),
                        sessionId = expectedSessionId,
                    )
                ) {
                    is ConversationHeadlessRecovery.UiSourceClaim.Existing -> return claim.source
                    is ConversationHeadlessRecovery.UiSourceClaim.Pending -> return claim.source
                    ConversationHeadlessRecovery.UiSourceClaim.Build -> Unit
                    ConversationHeadlessRecovery.UiSourceClaim.WrongGeneration -> return UnavailableConversationSource("Conversation owner has changed")
                }
            }
            if (expectedSessionId != null && initialSessionTranscriptPath.isNullOrBlank()) {
                if (reuseProcessSource && !replaceProcessSource) {
                    ConversationHeadlessRecovery.releaseUiReservation(recoverySpec.ownerKey)
                }
                return UnavailableConversationSource("The selected conversation transcript is unavailable")
            }
            val projectAdmission = try {
                val scopeKey = checkNotNull(recoverySpec.workspaceKey)
                if (scopeKey.startsWith("project.")) {
                    kotlinx.coroutines.runBlocking {
                        com.lingxi.code.project.admitProjectSource(context.applicationContext, scopeKey,
                            checkNotNull(projectWorkspace), sessionMode, expectedSessionId, pendingAuthoringAdmission,
                            initialSessionTranscriptPath)
                    }
                } else {
                    check(pendingAuthoringAdmission == null) { "Authoring owner is not a Project" }
                    com.lingxi.code.project.AdmittedProjectSource(null, null)
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                if (reuseProcessSource) ConversationHeadlessRecovery.releaseUiReservation(recoverySpec.ownerKey)
                throw cancelled
            } catch (failure: Exception) {
                if (reuseProcessSource) ConversationHeadlessRecovery.releaseUiReservation(recoverySpec.ownerKey)
                android.util.Log.w("EngineConversationSource", "Project source admission failed", failure)
                val message = if (com.lingxi.code.apps.isAppDevelopmentCodeRequired(failure))
                    context.getString(R.string.local_app_development_requires_code)
                else context.getString(R.string.chat_engine_build_failed)
                return UnavailableConversationSource(message)
            }
            val authoringIdentity = projectAdmission.identity
            val effectiveAuthoringAdmission = pendingAuthoringAdmission ?: projectAdmission.recovery?.let {
                com.lingxi.code.project.PendingAuthoringAdmission(checkNotNull(authoringIdentity))
            }
            val authoringBoundary = authoringIdentity?.let { AuthoringSessionBoundary(expectedSessionId) }
            // Callback ingress is non-blocking and lossless. A dedicated pump may
            // suspend behind a slow collector without ever stalling Rust's event
            // callback or dropping assistant text / terminal events.
            val eventScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            // Resolves user-facing copy in the app's actual selected language
            // (via Context.getString, so it honors AppLanguageStore's locale
            // wrap) for every non-Composable emission site below.
            val strings = conversationStrings(context)
            val durableTurns = DurableConversationTurnClientStore(
                context = context,
                scope = recoverySpec.scopeKey,
                initialSessionId = expectedSessionId,
            )
            val durableReplayGate = DurableTurnReplayGate()
            // The head parked permission request. The engine's outbound
            // `AndroidPermissionSink.onRequest` pushes each request here (mapped
            // to the UI render model); PermissionIngress retains all concurrent
            // child requests FIFO and advances this StateFlow when the
            // engine emits the correlated resolved event.
            val permissions = MutableStateFlow<PermissionPromptState?>(null)
            val permissionIngress = PermissionIngress(permissions, strings)
            // The engine's REAL model catalog + active id (SHIP-BLOCKER #2). The
            // listener below folds every inbound `ModelList` / `ModelChanged`
            // into this StateFlow via the pure `reduceModelEvent`, so the picker
            // is driven by real wire ids out-of-band from the per-turn stream.
            val models = MutableStateFlow(EngineModelState())
            // The engine's REAL resumable-session catalog (sibling of `models`).
            // The listener below folds every inbound `SessionList` into this
            // StateFlow via the pure `reduceSessionEvent`, so the drawer is driven
            // by real history out-of-band from the per-turn stream.
            val sessions = MutableStateFlow(EngineSessionState.loading())
            val workspace = MutableStateFlow<com.lingxi.code.project.SessionWorkspaceState?>(null)
            val workspaceRevision = java.util.concurrent.atomic.AtomicLong()
            // The lifecycle event emitted by the engine confirms both the UUID
            // and immutable mode, together with the restored transcript.
            val activeSession = MutableStateFlow<ActivatedSession?>(null)
            val engineReady = kotlinx.coroutines.CompletableDeferred<MobileEngineHandle>()
            val planControls = PlanControlsRefresh(eventScope, { activeSession.value?.sessionId }) {
                engineReady.await().submit(it)
            }
            val sourceReady = kotlinx.coroutines.CompletableDeferred<EngineConversationSource>()
            val snapshotCapture = java.util.concurrent.atomic.AtomicReference<HeadlessSnapshotCapture?>(null)
            val queuedTurns = QueuedConversationTurns(durableTurns, { activeSession.value?.sessionId }) { session, ids ->
                queryQueuedAdmissions(engineReady.await(), session, ids)
            }
            val eventRelay = LosslessEventRelay<ClientEvent>(
                eventScope,
                maxEvents = 256,
                overflow = ClientEventOverflow(context.cacheDir, queuedTurns),
                onFailure = {
                    ClientEvent.SystemNotice(
                        "The queued conversation ownership could not be verified. Reopen the conversation to retry recovery.".toClientTextDto(), true)
                },
            ) { event ->
                val forward = queuedTurns.beforeEvent(event)
                queuedTurns.ownerFor(event)?.let { id -> activeSession.value?.sessionId?.let { session ->
                    ConversationServiceOwners.adoptQueuedExecutor(recoverySpec, session, id, queuedTurns.executorFor(event) != null)
                } }
                if (event is ClientEvent.TurnStarted) permissionIngress.confirmTurnStarted()
                if (event is ClientEvent.SlashCommandResult) clearDurableSlashCommandCheckpoint(durableTurns, event)
                forward
            }
            // The engine's REAL MCP listing (sibling of `models`). The listener
            // folds every inbound `McpServers` into this StateFlow; empty until a
            // `RefreshListings(Mcp)` reply lands (settings shows the mock list).
            val mcp = MutableStateFlow(emptyList<MCPServer>())
            // Persisted secrets are resolved from the Rust shared secure store;
            // these scalar values remain only as explicit development overrides.
            val environment = resolveEngineEnvironmentOverrides(System.getenv())
            val providerLaunch = ProviderSettingsRepository(context).engineLaunchConfig()
            val mediaHost = AndroidNativeMediaHostProvider.get(context.applicationContext)
            val mediaContextBindings = MediaAudioSessionContextBindings<MobileEngineHandle> { _, binding ->
                mediaHost.removeAudioSessionContext(binding)
            }
            val mediaContextEngine = java.util.concurrent.atomic.AtomicReference<MobileEngineHandle?>(null)
            val mediaContextUpdate = Mutex()
            suspend fun refreshMediaContext(engine: MobileEngineHandle) = mediaContextUpdate.withLock {
                try {
                    val binding = mediaHost.updateAudioSessionContext(engine)
                    mediaContextBindings.register(engine, binding)
                } catch (error: Exception) {
                    if (error is kotlinx.coroutines.CancellationException) throw error
                    mediaContextBindings.removeEngine(engine)
                    eventRelay.send(ClientEvent.SystemNotice(
                        message = "Media provider routes are unavailable: ${error.message ?: error.javaClass.simpleName}".toClientTextDto(),
                        isError = true,
                    ))
                }
            }
            val handle = NativeEngineFactory.build(
                context = context,
                apiBase = environment.apiBase,
                // Empty environment model → use the current provider setting,
                // which is a real wire id rather than a branded `lx-*` mock id.
                // The shared engine restores the last confirmed model for an
                // interactive launch; this is the provider fallback for new installs.
                model = environment.model.ifBlank { providerLaunch.defaultModel },
                providerProfilesJson = providerLaunch.providerProfilesJson,
                routingJson = providerLaunch.routingJson,
                visionDelegationEnabled = providerLaunch.visionDelegationEnabled,
                projectWorkspace = projectWorkspace,
                personalBotProjectId = projectAdmission.personalBotProjectId,
                sessionMode = sessionMode,
                initialSessionId = expectedSessionId?.let(::canonicalSessionId),
                initialSessionTranscriptPath = initialSessionTranscriptPath,
                linuxRuntimeMode = linuxRuntimeMode,
                computerUseOwnerKey = recoverySpec.ownerKey,
                mediaHost = mediaHost,
                scenario = NativeEngineScenario.Interactive(
                    NativeEngineCallbacks(
                        onEvent = { event ->
                            snapshotCapture.get()?.accept(event)
                            queuedTurns.noteIncoming(event)
                            // The OUT-OF-BAND state paths: fold model catalog + session
                            // catalog + live-resume events into the StateFlows the picker /
                            // drawer / conversation observe, BEFORE forwarding to the
                            // per-turn stream. Every reducer is a no-op for unrelated
                            // events. Lifecycle events such as SessionStarted ride
                            // the per-turn stream; the ViewModel acts on them there.
                            models.value = reduceModelEvent(models.value, event)
                            planControls.onEvent(event)
                            sessions.value = reduceSessionEvent(sessions.value, event, strings = sessionCatalogStrings(context))
                            val previousActiveSessionId = activeSession.value?.sessionId
                            activeSession.update { current ->
                                val activation = sessionActivationFrom(event, strings)
                                if (activation != null) authoringBoundary?.observe(activation.sessionId)
                                activation ?: current
                            }
                            if (event is ClientEvent.SessionStarted || event is ClientEvent.SessionResumed) {
                                activeSession.value?.sessionId?.let(durableTurns::selectSession)
                            }
                            when (event) {
                                is ClientEvent.SessionStarted,
                                is ClientEvent.SessionResumed,
                                is ClientEvent.ModelChanged -> mediaContextEngine.get()?.let { refreshMediaContext(it) }
                                ClientEvent.SessionEnded -> previousActiveSessionId?.let { sessionId ->
                                    mediaContextEngine.get()?.let { engine -> mediaContextBindings.remove(engine, sessionId) }
                                }
                                else -> Unit
                            }
                            if (event is ClientEvent.WorkspaceChanged) {
                                // An event can be delivered after a newer /cd.
                                // Read the same engine's committed writer state
                                // and publish it only if no newer query won.
                                val expected = event.state.sessionId
                                val revision = workspaceRevision.incrementAndGet()
                                mediaContextEngine.get()?.let { engine ->
                                    eventScope.launch {
                                        runCatching { engine.workspaceState() }.getOrNull()?.let { value ->
                                            if (canonicalSessionId(value.sessionId) == canonicalSessionId(expected) &&
                                                activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(expected) &&
                                                workspaceRevision.compareAndSet(revision, revision + 1)) {
                                                workspace.value = com.lingxi.code.project.SessionWorkspaceState(value.sessionId,
                                                    value.cwd, value.projectRoot, value.additionalDirectories, value.transcriptPath)
                                            }
                                        }
                                    }
                                }
                            }
                            if (event is ClientEvent.SessionStarted || event is ClientEvent.SessionResumed) {
                                val expected = sessionActivationFrom(event, strings)?.sessionId
                                val engine = mediaContextEngine.get()
                                if (expected != null && engine != null) {
                                    val revision = workspaceRevision.get()
                                    eventScope.launch {
                                        runCatching { engine.workspaceState() }.getOrNull()?.let { value ->
                                            if (canonicalSessionId(value.sessionId) == canonicalSessionId(expected) &&
                                                activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(expected) &&
                                                workspaceRevision.compareAndSet(revision, revision + 1)) {
                                                workspace.value = com.lingxi.code.project.SessionWorkspaceState(value.sessionId,
                                                    value.cwd, value.projectRoot, value.additionalDirectories, value.transcriptPath)
                                            }
                                        }
                                    }
                                }
                            }
                            // Out-of-band MCP listing: fold `McpServers` into its StateFlow.
                            if (event is ClientEvent.McpServers) mcp.value = event.servers.map { it.toMcpServer() }
                            if (event is ClientEvent.SettingsSnapshot) {
                                runCatching {
                                    val repository = ProviderSettingsRepository(context)
                                    repository.recordAudioProviderRegion(event.effectiveJson)
                                }
                            }
                            if (event is ClientEvent.PermissionRequestResolved) {
                                permissionIngress.resolve(event.requestId)
                            }
                            if (event is ClientEvent.SlashCommandResult) {
                                permissionIngress.endTurn()
                            }
                            if (event is ClientEvent.TurnEnded ||
                                (event is ClientEvent.Error && !isCompactTurnRejection(event.message.displayText()))) {
                                permissionIngress.endTurn()
                            }
                            eventRelay.send(event) { durableReplayGate.shouldForward(event) }
                            if (event is ClientEvent.TurnRecoveryState && event.snapshot.state in setOf(
                                TurnRecoveryStateDto.COMPLETED, TurnRecoveryStateDto.FAILED, TurnRecoveryStateDto.CANCELLED)) {
                                eventScope.launch { sourceReady.await().repairQueuedDelivery() }
                            }
                        },
                        onPermission = { request ->
                            permissionIngress.publish(request)
                        },
                    ),
                ),
            ) ?: run {
                if (reuseProcessSource) {
                    ConversationHeadlessRecovery.releaseUiReservation(recoverySpec.ownerKey)
                }
                eventRelay.close()
                eventScope.cancel()
                return UnavailableConversationSource(
                    context.getString(R.string.chat_engine_build_failed),
                )
            }
            engineReady.complete(handle)
            mediaContextEngine.set(handle)
            // Account management must remain available before an inference/audio route exists.
            kotlinx.coroutines.runBlocking { refreshMediaContext(handle) }
            val workspaceRestore = runCatching { kotlinx.coroutines.runBlocking {
                val owner = handle.workspaceState().sessionId
                val userDirectories = com.lingxi.code.project.MobileUserStorage.directories(context)
                val home = userDirectories.guestHome
                val userHome = userDirectories.home
                projectWorkspace?.additionalDirectories.orEmpty().forEach { directory ->
                    if ((directory == home || directory.startsWith("$home/")) && java.io.File(userHome, directory.removePrefix(home).removePrefix("/")).isDirectory) {
                        handle.addWorkspaceDirectory(directory, owner)
                    }
                }
            } }
            workspaceRestore.exceptionOrNull()?.let { failure ->
                runCatching { mediaHost.beginEngineAttachmentDrain(handle) }.onFailure {
                    android.util.Log.w("EngineConversationSource", "Could not start media attachment drain", it)
                }
                mediaContextBindings.close()
                runCatching { handle.destroy() }
                if (reuseProcessSource) ConversationHeadlessRecovery.releaseUiReservation(recoverySpec.ownerKey)
                eventRelay.close()
                eventScope.cancel()
                return UnavailableConversationSource(failure.message ?: context.getString(R.string.chat_engine_build_failed))
            }
            // Ask the engine for its REAL catalog now that the handle exists; the
            // reply (`ModelList`) flows back through the listener above into the
            // `models` StateFlow, populating the picker with real wire ids.
            // `handle.submit` is suspend, so fire it off the calling thread — a
            // failed ListModels leaves the catalog explicitly empty; it never
            // blocks building the source.
            CoroutineScope(Dispatchers.Default).launch {
                // Session/model events retry media routing once account setup supplies a route.
                try {
                    handle.submit(ClientCommand.ListSessionAgents)
                    val revision = workspaceRevision.get()
                    val value = handle.workspaceState()
                    if (activeSession.value?.sessionId?.let(::canonicalSessionId) == canonicalSessionId(value.sessionId) &&
                        workspaceRevision.compareAndSet(revision, revision + 1)) {
                        workspace.value = com.lingxi.code.project.SessionWorkspaceState(value.sessionId, value.cwd, value.projectRoot, value.additionalDirectories, value.transcriptPath)
                    }
                } catch (_: Throwable) {
                    // A later foreground execution refresh retries this query.
                }
                try {
                    handle.submit(ClientCommand.ListModels)
                    handle.submit(ClientCommand.GetConversationControls)
                } catch (_: Throwable) {
                    // benign: the picker keeps its current selection until a
                    // later catalog refresh succeeds.
                }
                // Same out-of-band priming for the session catalog: the reply
                // (`SessionList`) flows back through the listener into `sessions`,
                // populating the drawer with real history.
                try {
                    handle.submit(completeSessionListCommand())
                } catch (t: Throwable) {
                    sessions.value = EngineSessionState.error(
                        strings.resolve(
                            R.string.chat_error_session_list_failed,
                            "会话列表加载失败：%1\$s",
                            "${t.message ?: t::class.simpleName}",
                        ),
                    )
                }
            }
            val appContext = context.applicationContext
            val source = EngineConversationSource(
                providerLaunch = providerLaunch,
                handle = handle,
                mediaHost = mediaHost,
                mediaContextBindings = mediaContextBindings,
                refreshAccountMedia = { refreshMediaContext(handle) },
                events = eventRelay.events,
                eventRelay = eventRelay,
                eventScope = eventScope,
                permissions = permissions,
                permissionIngress = permissionIngress,
                models = models,
                sessions = sessions,
                workspace = workspace,
                activeSession = activeSession,
                mcp = mcp,
                strings = strings,
                durableTurns = durableTurns,
                durableReplayGate = durableReplayGate,
                autoAttachDurableTurns = autoAttachDurableTurns,
                resumeOnUiAttach = reuseProcessSource,
                initialRecoverySpec = recoverySpec,
                userHomePath = com.lingxi.code.project.MobileUserStorage.directories(context).home,
                userHomeGuestPath = com.lingxi.code.project.MobileUserStorage.directories(context).guestHome,
                pendingAuthoringAdmission = effectiveAuthoringAdmission,
                authoringSourceIdentity = authoringIdentity,
                authoringSessionBoundary = authoringBoundary,
                queuedTurns = queuedTurns,
                pendingPriority = { com.lingxi.code.settings.PendingMessages.read(appContext) },
                snapshotCapture = snapshotCapture,
                admittedBotId = projectAdmission.personalBotProjectId,
            )
            sourceReady.complete(source)
            projectAdmission.recovery?.let { source.recoverAuthoringAfterNativeResume(context.applicationContext, it) }
            if (registerOnCreate) ConversationHeadlessRecovery.register(recoverySpec.ownerKey, source)
            return source
        }
    }
}

/** Keep the protocol command construction independently testable on the JVM. */
internal fun runSlashCommandClientCommand(
    raw: ClientTextDto,
    images: List<ImageRefDto>,
    turnId: Long,
): ClientCommand.RunSlashCommand =
    ClientCommand.RunSlashCommand(raw = raw, images = images, turnId = turnId.toULong())

internal fun slashCommandEventBelongsToTurn(event: ClientEvent, turnId: Long): Boolean =
    event !is ClientEvent.SlashCommandResult || event.turnId == turnId.toULong()

internal fun clearDurableSlashCommandCheckpoint(
    durableTurns: DurableConversationTurnClientStore,
    event: ClientEvent,
) {
    if (event is ClientEvent.SlashCommandResult) {
        event.turnId?.let { durableTurns.clear(it.toLong()) }
    }
}
