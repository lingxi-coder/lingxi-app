import Combine
import CoreFoundation
import Foundation
import OSLog
import SwiftUI

#if canImport(harness_runtimeFFI)
import UIKit
import harness_runtimeFFI
#endif

#if canImport(harness_runtimeFFI)
/// One foreground renderer owns a serialized pair of lifecycle commands.
/// No engine handle or UI owner is kept alive by the pending command chain.
@MainActor
final class MobileUISurface {
    typealias Submit = @MainActor (ClientCommand) async throws -> Void
    private let clientID = UUID().uuidString
    private var submit: Submit?
    private(set) var tail: Task<Void, Never>?

    func attach(_ operation: @escaping Submit) {
        guard submit == nil else { return }
        submit = operation
        let previous = tail
        let id = clientID
        tail = Task { @MainActor [weak self] in
            await previous?.value
            guard self?.submit != nil else { return }
            try? await operation(.uiAttach(surface: .mobile, clientId: id))
        }
    }

    func detach() {
        guard let operation = submit else { return }
        submit = nil
        let previous = tail
        let id = clientID
        tail = Task { @MainActor in
            await previous?.value
            try? await operation(.uiDetach(clientId: id))
        }
    }
}

private final class EngineNativeDispatchEvidence: @unchecked Sendable {
    private let lock = NSLock()
    private var dispatched = false
    func markDispatched() { lock.withLock { dispatched = true } }
    var didDispatch: Bool { lock.withLock { dispatched } }
}

/// The real conversation source: an in-process engine reached over UniFFI.
///
/// Lifecycle: lazily build the `MobileEngineHandle` on first `send`; register
/// `EngineListener` (an `IosEventListener`) whose `onEvent(_:)` maps each
/// `ClientEvent` onto the `ConversationModel`. Turns are submitted via
/// `handle.submit(.sendPrompt(...))`; the engine streams `TextDelta` /
/// `ToolUse*` / `TurnEnded` back through the listener.
@MainActor
final class EngineConversationSource: ConversationSource {
    private struct HandleBootstrapFailure: Error {
        let underlying: Error
        let sessionID: String
        let handle: MobileEngineHandle
    }
    private static let turnLog = Logger(
        subsystem: "com.lingxi.code",
        category: "conversation-turn"
    )
    /// Project persistence replaces its cached index from SessionList, so
    /// iOS must override the host's five-row default with the full u32 range.
    private static let completeSessionListLimit = UInt32.max

    typealias HandleBuilder = NativeEngineFactory.HandleBuilder

    let model: ConversationModel
    var sessionMode: SessionMode { model.sessionMode }

    private let isRemoteProjection: Bool
    private var config: EngineConfig
    private let handleBuilder: HandleBuilder?
    private let mediaHostComposition: IOSNativeMediaHostComposition?
    #if DEBUG
    private var mediaDrainForTesting: (begin: (MobileEngineHandle) throws -> Void, wait: (UInt32) async -> Bool)?

    func setMediaDrainForTesting(begin: @escaping (MobileEngineHandle) throws -> Void,
                                 wait: @escaping (UInt32) async -> Bool) {
        precondition(!nativeConstructionStarted)
        mediaDrainForTesting = (begin, wait)
    }
    #endif
    private let permissionModeRepository: PermissionModeConfigurationRepository
    private var handle: MobileEngineHandle?
    private(set) var isRetiredForReconnect = false
    private var sessionOwnerAdmission: ((String) -> Bool)?
    private var sessionStartupAdmission: (() -> Bool)?
    private var sessionStartupLease: (() -> Bool)?
    private var sessionStartupFinished: (() -> Void)?
    private var sessionOwnerRejected = false
    private var authoringOwner: LocalAppAuthoringOwner?
    private var provisionalAuthoringOwner: LocalAppProvisionalAuthoringOwner?
    private(set) var recoveredAuthoringIntent: LocalAppAuthoringIntent?
    private var authoringMountAuthorizationPending = false
    private let audioContextOwnerID = UUID().uuidString
    private var audioContextGeneration: UInt64 = 0
    private var audioContextTask: Task<Void, Never>?
    private var audioSourceActive = false
    private var mediaHostSessionBinding: MediaAudioSessionBindingFfi?
    private var mediaHostSessionEngine: MobileEngineHandle?
    /// One shared bootstrap attempt for every entry point that needs the
    /// engine. Access to this property remains main-actor-confined, which
    /// prevents interleaving callers from constructing competing handles;
    /// the task itself runs off-main because engine construction may install
    /// and boot the bundled Linux runtime.
    private var handleBuildTask: Task<MobileEngineHandle, Error>?
    private var retirementTask: Task<Void, Error>?
    private var handleBuildAttemptID: UInt64 = 0
    private var nativeDispatchEvidence = EngineNativeDispatchEvidence()
    var nativeConstructionStarted: Bool { nativeDispatchEvidence.didDispatch }
    private var failedNativeSessionID: String?
    private var failedNativeHandle: MobileEngineHandle?
    private var listener: EngineListener?
    /// The permission sink registered with the engine (SHIP-BLOCKER #3). Held so
    /// it outlives `ensureHandle`; Rust calls `onRequest` on it when a tool needs
    /// approval.
    private var permissionSink: EnginePermissionSink?
    private var externalEventHandler: ((ClientEvent) -> Void)?
    private var mentionListeners = [UUID: (ClientEvent) -> Void]()
    private static weak var settingsOwner: EngineConversationSource?
    private var settingsGeneration: UInt64 = 0
    private var providerCatalogEntries: [ProviderCatalogEntry] = []
    private var providerCatalogLoaded = false
    private var providerCatalogWaiters: [CheckedContinuation<[ProviderCatalogEntry], Error>] = []
    /// Index into `model.messages` of the assistant message currently being
    /// streamed (deltas append into it). `nil` between turns.
    private var streamingIndex: Int? {
        didSet { if streamingIndex == nil { streamingTextBuffer = nil } }
    }
    private var streamingTextBuffer: (row: UUID, text: ClientTextBuffer)?
    /// The matching render-list slot for the in-flight assistant message.
    private var streamingItemIndex: Int?
    /// Narrative rows opened during the current assistant API response. A
    /// tool/reasoning event can split one response into multiple timeline
    /// rows; MessageComplete reconciles its structured payload back onto
    /// these stable identities instead of replacing only the last fragment.
    private var currentResponseMessageIDs: [UUID] = []
    private var currentResponseReasoningIDs: Set<String> = []
    private var pendingAssistantIdentity: String?
    private var pendingUserRowsByToken: [String: UUID] = [:]
    private struct OriginalPrompt {
        let item: ConversationUnsentPrompt
        let engineIdentity: ObjectIdentifier?
        let sideID: String?
    }
    private var originalPrompts: [ConversationTurnToken: OriginalPrompt] = [:]
    private var cancelledBeforeAdmission: Set<ConversationTurnToken> = []
    private var acceptedSidePrompts: Set<ConversationTurnToken> = []
    private struct QueuedTurnAdmission {
        let sessionID: String
        let epoch: UInt64
        let engineIdentity: ObjectIdentifier?
        let turnID: UInt64
        let originalPrompt: ConversationUnsentPrompt?
    }
    /// Busy sends keep their own correlator until the engine either appends
    /// them inside the current turn or claims them as a later executor.
    private var acceptedQueuedTurns: [UInt64: QueuedTurnAdmission] = [:]
    private var queuedTurnClaimPending = false
    private var unownedExecutorObserved = false
    private struct QueuedAdmissionKey: Hashable {
        let sessionID: String
        let turnID: UInt64
    }
    private var queuedAdmissionRetirements: [QueuedAdmissionKey: Task<Void, Never>] = [:]
    private var queuedAdmissionRetirementFailures: Set<QueuedAdmissionKey> = []
    private var unconfirmedQueuedTurnIDs: Set<UInt64> = []
    private var queuedSubmissionsInFlight: Set<UInt64> = []
    private struct NativeSubmissionKey: Hashable { let turnID: UInt64; let epoch: UInt64 }
    private var nativeSubmissionsInFlight: Set<NativeSubmissionKey> = []
    private var nativeSubmissionWaiters: [NativeSubmissionKey: [CheckedContinuation<Void, Never>]] = [:]
    private var queuedAdmissionRestoreTask: Task<Void, Never>?
    private var queuedRecoveryTask: Task<Void, Never>?
    private var testTurnAdmissionQuery: ((String, [UInt64]) async throws -> [MobileTurnAdmissionDto])?
    private var testQueuedWithdrawal: ((String, UInt64) async throws -> Bool)?
    private var rejectedPromptRestorers: [ConversationTurnToken: (ConversationUnsentPrompt) -> Bool] = [:]
    private var currentAssistantBlockKey: UInt64?
    private var pendingContinuationText: String?
    private var pluginToastTask: Task<Void, Never>?

    private func showPluginToast(_ message: String, timeout: UInt64) {
        pluginToastTask?.cancel()
        model.pluginToast = message
        pluginToastTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(min(timeout, UInt64(Int32.max)))))
            guard !Task.isCancelled else { return }
            self?.model.pluginToast = nil
        }
    }
    private var serverFallbackModel: String?
    private var failedAPITurn: ConversationTurnToken?
    private var assistantRowsByBlock: [UInt64: Set<UUID>] = [:]
    private var assistantOrderedRowsByIdentity: [String: [UUID]] = [:]
    private var assistantRowsByIdentity: [String: Set<UUID>] = [:]
    private var assistantReasoningByIdentity: [String: Set<String>] = [:]
    /// Process-unique monotonic correlator, also passed as the engine
    /// `turnId` so durable checkpoints cannot collide after a cold launch.
    /// `nil` between turns.
    private var currentTurnId: UInt64?
    private var nextTurnId: UInt64 = UInt64.random(in: 1..<UInt64.max)
    /// Session-scoped event guard. Increment whenever the visible session
    /// changes so late events from an abandoned session/turn are ignored.
    private var sessionEpoch: UInt64 = 1
    private struct PlanModeRequest {
        let id = UUID()
        let epoch: UInt64
        let enabled: Bool
    }
    private var pendingPlanMode: PlanModeRequest? {
        didSet { model.planModePending = pendingPlanMode != nil }
    }
    private var activeTurnEpoch: UInt64?
    /// The executor that owns the visible turn while it is live. A
    /// `WaitingForUser` snapshot can therefore mean either an ordinary
    /// in-foreground question (the executor is still attached) or an
    /// executor-less durable recovery after reattach. Keep those states
    /// distinct so only the latter gets the inactive Discard affordance.
    private var executorOwnedTurnID: UInt64?
    private var turnSpeechSequence: UInt64 = 0
    private var activeRunItemIndex: Int?
    /// Original user spelling for a slash command awaiting dispatch.
    private var pendingSlashRaw: String?
    private var pendingGoalClears: [UInt64: String] = [:]
    private var pendingSlashPrompt: Message?
    private var testCommandSubmitter: ((ClientCommand) async throws -> Void)?
    private var testResumeSubmitter: ((String, String) async throws -> Void)?
    private var testBypassPermissionsConfirmer: (() async throws -> Void)?
    private var cancellationOperation: CancellationOperation?
    private var nextCancellationOperationID: UInt64 = 1
    private var activeSessionTransitionOperationID: UInt64?
    private var nextSessionTransitionOperationID: UInt64 = 1
    private let durableTurns: DurableConversationTurnClientStore?
    private var promptAdmissionPending = false
    private var promptAdmissionGeneration = UUID()
    #if DEBUG
    private var promptDispatchBarrierForTesting: (() async -> Void)?
    private var durableLoadWillStartForTesting: (() -> Void)?
    private var noAdmissionProofObserverForTesting: ((ConversationTurnToken) -> Void)?
    private var cancelSubmissionObserverForTesting: ((UInt64) -> Void)?
    private var promptFailureHandledForTesting: ((ConversationTurnToken) -> Void)?
    #endif
    private var durableLookupPending = false
    private var authoringWorkspaceValidation: UUID?
    private var workspaceMutationsInFlight = 0
    private var ownerCommandsInFlight = 0
    private var changingSessionAccount = false
    private var durableCheckpointOwners: [UInt64: String] = [:]
    private var durableCleanupPending: [String: Set<UInt64>] = [:]
    private var durableCleanupTasks: [UInt64: Task<Void, Never>] = [:]
    private var durableCleanupFailures: [String: String] = [:]
    private var durableUnconfirmedOwners = Set<String>()
    private(set) var sideID: String?
    private var sideParentSessionID: String?
    private var sideParentSessionEpoch: UInt64?
    private var archivedSideEpoch: UInt64?
    var sideArchiveIdentity: (parentID: String?, parentEpoch: UInt64?, sideEpoch: UInt64) {
        (sideParentSessionID, sideParentSessionEpoch, archivedSideEpoch ?? sessionEpoch)
    }
    private var sideEnded = false
    private var sideClosing = false
    private typealias SideInput = (text: String, sourceCodeUnits: [UInt16]?, images: [ImageRefDto],
                                   visualizationContext: VisualizationContextChip?)
    private var pendingSideInput: SideInput?
    private var failedSideInput: SideInput?
    private var unconfirmedSideInputs: [SideInput] = []
    var onSideSubmissionFailure: ((String, [UInt16]?, [ImageRefDto]) -> Void)? {
        didSet { deliverFailedSideSubmission() }
    }
    var isSideChat: Bool { durableTurns == nil }
    var supportsPlanMode: Bool {
        !isRemoteProjection && !sideEnded && !sideClosing && (!isSideChat || sideID != nil)
    }
    var hasActiveRealtimeAudio: Bool {
        IOSRealtimeAudioService.shared.isActive(ownerID: audioContextOwnerID)
    }
    var voiceAudioOwner: IOSAudioOwner? {
        guard let binding = mediaHostSessionBinding,
              let attachment = IOSAudioProviderService.trustedAttachmentIdentity(
                routeSessionID: binding.sessionId, ownerSessionID: model.activeSessionId,
                attachmentHostID: binding.attachmentHostId,
                attachmentGeneration: binding.attachmentGeneration) else { return nil }
        return .attached(attachment: attachment, logicalOwner: .session(sessionID: model.activeSessionId))
    }
    var isAvailableForPrompts: Bool {
        !changingSessionAccount && !isRetiredForReconnect && !sideEnded && !sessionOwnerRejected && !authoringMountAuthorizationPending
            && !model.authoringBindingPending && authoringWorkspaceValidation == nil
            && (authoringOwner.map { canonicalSessionID(model.activeSessionId) == canonicalSessionID($0.sessionID) } ?? true)
    }

    /// Installed synchronously before a source is published. A provisional
    /// source may prepare to learn its UUID, but no turn may start yet.
    func requireAuthoringBindingBeforeTurns(_ owner: LocalAppProvisionalAuthoringOwner) throws {
        guard handle == nil, handleBuildTask == nil, config.initialSessionId == nil,
              config.sessionMode == .code, UUID(uuidString: owner.projectID) != nil,
              config.projectCwd == owner.sourceDirectory,
              config.projectMountGrants.contains(owner.sourceDirectory) else {
            throw LocalAppServiceFailure("INVALID_AUTHORING", "The provisional app source does not match this engine.")
        }
        provisionalAuthoringOwner = owner
        model.authoringBindingPending = true
    }

    func requireAuthoringMountAuthorization() {
        authoringMountAuthorizationPending = true
        model.authoringBindingPending = true
    }

    var needsAuthoringMountAuthorization: Bool { authoringMountAuthorizationPending }

    /// Hold admission while verifying an existing owner's live workspace.
    /// Previously admitted turns and workspace changes are never cancelled.
    func beginAuthoringWorkspaceValidation() throws -> UUID {
        guard isAvailableForPrompts, workspaceMutationsInFlight == 0, ownerCommandsInFlight == 0,
              !promptAdmissionPending, !durableLookupPending,
              ConversationSourceReplacementPolicy.allowsReplacement(of: model, hasActiveRealtimeAudio: hasActiveRealtimeAudio)
        else { throw LocalAppServiceFailure("AUTHORING_BUSY", "Wait for this conversation to finish before opening app development.") }
        let token = UUID()
        authoringWorkspaceValidation = token
        return token
    }

    func endAuthoringWorkspaceValidation(_ token: UUID) {
        if authoringWorkspaceValidation == token { authoringWorkspaceValidation = nil }
    }

    func expectRecoveredAuthoringSession(sessionID: String, transcriptPath: String) throws {
        guard authoringMountAuthorizationPending, handle == nil, handleBuildTask == nil,
              config.initialSessionId == nil, UUID(uuidString: sessionID) != nil,
              !transcriptPath.isEmpty, (transcriptPath as NSString).isAbsolutePath else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The saved app session cannot be restored.")
        }
        config.initialSessionId = canonicalSessionID(sessionID)
        config.initialSessionTranscriptPath = transcriptPath
        pendingSessionTransition = .resume(canonicalSessionID(sessionID))
        model.sessionTransitionPending = true
    }

    var pendingRecoveredAuthoringOwner: LocalAppAuthoringOwner? {
        guard model.authoringBindingPending, !authoringMountAuthorizationPending else { return nil }
        return authoringOwner
    }

    func setVerifiedAuthoringOwner(_ owner: LocalAppAuthoringOwner, intent: LocalAppAuthoringIntent? = nil) throws {
        guard handle == nil, handleBuildTask == nil, config.sessionMode == .code,
              config.projectMountGrants.contains(owner.sourceDirectory),
              canonicalSessionID(config.initialSessionId ?? "") == canonicalSessionID(owner.sessionID) else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The authoring session changed before authorization.")
        }
        authoringOwner = owner
        recoveredAuthoringIntent = intent
        model.authoringBindingPending = true
    }

    func authorizeAuthoringMount(grants: [String], owner: LocalAppAuthoringOwner,
                                 intent: LocalAppAuthoringIntent? = nil) throws {
        guard authoringMountAuthorizationPending, handle == nil, handleBuildTask == nil,
              grants.contains(owner.sourceDirectory),
              config.sessionMode == .code,
              canonicalSessionID(config.initialSessionId ?? "") == canonicalSessionID(owner.sessionID) else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The authoring session changed before authorization.")
        }
        config.projectMountGrants = grants
        authoringOwner = owner
        recoveredAuthoringIntent = intent
        authoringMountAuthorizationPending = false
        // Preparing the exact transcript is permitted, but no turn is
        // admitted until its native owner and receipt are both confirmed.
        model.authoringBindingPending = true
    }

    func confirmRecoveredAuthoringOwner(_ owner: LocalAppAuthoringOwner, binding: LocalAppAuthoring) throws {
        guard model.authoringBindingPending, !authoringMountAuthorizationPending,
              authoringOwner == owner, owner.matches(binding), config.sessionMode == .code,
              model.sessionModeKnown, model.sessionMode == .code, !model.sessionTransitionPending,
              canonicalSessionID(model.activeSessionId) == canonicalSessionID(owner.sessionID) else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The recovered app owner does not match its native session.")
        }
        recoveredAuthoringIntent = nil
        model.authoringBindingPending = false
    }

    func authorizeProvisionalAuthoringMount(grants: [String], owner: LocalAppProvisionalAuthoringOwner) throws {
        guard authoringMountAuthorizationPending, handle == nil, handleBuildTask == nil,
              config.initialSessionId == nil, config.sessionMode == .code,
              UUID(uuidString: owner.projectID) != nil, config.projectCwd == owner.sourceDirectory,
              grants.contains(owner.sourceDirectory) else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The app source changed before recovery.")
        }
        config.projectMountGrants = grants
        provisionalAuthoringOwner = owner
        authoringMountAuthorizationPending = false
        // Turn admission remains closed until this newly minted UUID has a receipt.
        model.authoringBindingPending = true
    }

    func preparedProvisionalAuthoringWorkspace(_ owner: LocalAppProvisionalAuthoringOwner) async throws -> SessionWorkspaceState {
        guard model.authoringBindingPending, provisionalAuthoringOwner == owner, let currentHandle = handle else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The prepared app owner is unavailable.")
        }
        let state = await currentHandle.workspaceState()
        guard handle === currentHandle, model.authoringBindingPending, provisionalAuthoringOwner == owner,
              UUID(uuidString: state.sessionId) != nil, state.cwd == owner.sourceDirectory,
              !state.transcriptPath.isEmpty, (state.transcriptPath as NSString).isAbsolutePath else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The prepared app workspace does not match its source.")
        }
        return SessionWorkspaceState(sessionId: canonicalSessionID(state.sessionId), cwd: state.cwd,
            projectRoot: state.projectRoot, additionalDirectories: state.additionalDirectories,
            transcriptPath: state.transcriptPath)
    }

    /// A failed preparation may not be publishable as an owner, but its
    /// native handle still supplies the UUID needed to wait for exact release.
    func preparedSessionIDForRelease() async -> String? {
        if let failedNativeSessionID { return failedNativeSessionID }
        guard let currentHandle = handle ?? failedNativeHandle else { return nil }
        let state = await currentHandle.workspaceState()
        let identity = canonicalSessionID(state.sessionId)
        guard (handle === currentHandle || failedNativeHandle === currentHandle), UUID(uuidString: identity) != nil,
              config.initialSessionId.map({ canonicalSessionID($0) == identity }) ?? true else { return nil }
        return identity
    }

    var hasUnconfirmedAuthoringOwner: Bool {
        model.authoringBindingPending && !authoringMountAuthorizationPending
            && (authoringOwner != nil || provisionalAuthoringOwner != nil)
    }

    /// This source never admitted a turn and failed before it published a
    /// handle. Its native claim may nevertheless be draining asynchronously.
    func retireFailedPreparationForRelease() async throws {
        try await retireForReconnect(allowUnconfirmedAuthoring: hasUnconfirmedAuthoringOwner,
                                     allowIncompleteBootstrap: true)
    }

    /// The composition is the one captured when this source constructed its
    /// engine. Unknown or timed-out attachment drain never permits remount.
    func waitForMediaAttachmentDrain(timeoutMs: UInt32) async -> Bool {
        guard nativeConstructionStarted else { return true }
        #if DEBUG
        if let mediaDrainForTesting { return await mediaDrainForTesting.wait(timeoutMs) }
        #endif
        guard let mediaHost = mediaHostComposition?.nativeHost else { return false }
        return await mediaHost.waitForAttachmentDrain(timeoutMs: timeoutMs) == .ready
    }

    func confirmAuthoringBinding(_ owner: LocalAppAuthoringOwner, binding: LocalAppAuthoring) throws {
        guard model.authoringBindingPending, !authoringMountAuthorizationPending,
              provisionalAuthoringOwner?.matches(owner) == true, owner.matches(binding),
              sessionMode == .code,
              canonicalSessionID(model.activeSessionId) == canonicalSessionID(owner.sessionID),
              let workspace = model.workspaceState,
              canonicalSessionID(workspace.sessionId) == canonicalSessionID(owner.sessionID),
              workspace.cwd == owner.sourceDirectory else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The authoring session changed before its binding was confirmed.")
        }
        authoringOwner = owner
        provisionalAuthoringOwner = nil
        model.authoringBindingPending = false
    }

    func setSessionOwnerAdmission(_ admission: @escaping (String) -> Bool) {
        sessionOwnerAdmission = admission
    }

    func setSessionStartupAdmission(_ admission: @escaping () -> Bool) {
        sessionStartupAdmission = admission
    }

    func setSessionStartupLease(begin: @escaping () -> Bool, finish: @escaping () -> Void) {
        sessionStartupLease = begin
        sessionStartupFinished = finish
    }

    func validateInitialRestorePath(_ path: String) throws {
        guard handle == nil, handleBuildTask == nil, let id = config.initialSessionId, !id.isEmpty else { return }
        if let existing = config.initialSessionTranscriptPath, existing != path {
            throw ProjectRepositoryError.invalidSessionOwnership("The selected session transcript changed before it was opened.")
        }
        config.initialSessionTranscriptPath = path
    }

    var needsInitialRestoreValidation: Bool {
        handle == nil && handleBuildTask == nil && config.initialSessionId?.isEmpty == false
    }

    var hasPreparedNativeHandle: Bool { handle != nil }

    private func admitSessionStartup() -> Bool {
        guard sessionStartupAdmission?() ?? true else {
            model.error = ConversationError(kind: .host, message: SessionHost.OwnershipError.conflictingOwner.localizedDescription)
            return false
        }
        return true
    }

    private func admitSessionOwner(_ sessionID: String) -> Bool {
        guard !sessionOwnerRejected else { return false }
        guard authoringOwner.map({ canonicalSessionID($0.sessionID) == canonicalSessionID(sessionID) }) ?? true else {
            rejectSessionOwner("The app authoring session owner changed.")
            return false
        }
        guard sessionOwnerAdmission?(sessionID) ?? true else {
            rejectSessionOwner(SessionHost.OwnershipError.conflictingOwner.localizedDescription)
            return false
        }
        return true
    }

    private func rejectSessionOwner(_ message: String) {
        sessionOwnerRejected = true
        pendingTaskReads.values.forEach { $0.finish() }
        pendingTaskReads.removeAll()
        model.backgroundTasks = []
        model.proactivity = nil
        if case let .resume(requestedID) = pendingSessionTransition {
            model.sessionTransitionFailure = SessionTransitionFailure(requestedSessionID: requestedID)
        }
        setPendingSessionTransition(nil)
        model.error = ConversationError(kind: .host, message: message)
    }
    var isTemporaryConversation: Bool { isSideChat }
    lazy var sideChats = SideChatCollection(parent: self)
    var hasLiveSideChats: Bool { !sideChats.entries.isEmpty || sideChats.creating }
    private var reattachedTurnIDs = Set<UInt64>()
    /// A non-terminal durable recovery owns the single turn slot even when
    /// the UI is no longer streaming. Keep this id until ResumeTurn reports
    /// Running or a terminal state so a new prompt cannot overwrite the
    /// sole durable checkpoint.
    private var unresolvedRecoveryTurnID: UInt64?
    /// Set only when a foreground attach is required for a paused turn.
    /// WaitingForUser can also be emitted for an ordinary in-foreground
    /// question and must not trigger an unsolicited attach/resume cycle.
    private var needsDurableForegroundRecoveryTurnID: UInt64?
    /// One AttachTurn/ResumeTurn chain may be in flight at a time. The
    /// source can receive duplicate foreground callbacks while SwiftUI
    /// rebuilds its scene; the task is the idempotency barrier for those
    /// callbacks.
    private var durableRecoveryTask: Task<Void, Never>?
    private var replayingTurnID: UInt64?
    /// AttachTurn and ResumeTurn both emit recovery snapshots. A Running
    /// snapshot from Attach is not a Resume acknowledgement: the source
    /// still has to submit ResumeTurn before it can expose an active
    /// executor to the composer.
    private enum DurableRecoveryPhase {
        case attaching(turnID: UInt64)
        case resuming(turnID: UInt64)
    }
    private var durableRecoveryPhase: DurableRecoveryPhase?
    /// The recovery state received for the currently attached durable turn.
    /// A terminal SessionResumed transcript is authoritative; retained
    /// envelopes are only a projection source while recovery is nonterminal.
    private var replayProjectionState: TurnRecoveryStateDto?
    private var retainedReplayCursor: (sessionID: String, token: ConversationTurnToken, sequence: UInt64)?
    private var queuedRestoreAttempt: UUID?
    private var preparedQueuedRestore: (attempt: UUID, sessionID: String, epoch: UInt64, engine: ObjectIdentifier?)?
    private var queuedActivationTask: Task<Bool, Never>?
    private var queuedActivationTurnID: UInt64?
    private var queuedActivationEpoch: UInt64?
    private var queuedActivationAttempt: UUID?
    private var pauseAcknowledgements: [ConversationTurnToken: [CheckedContinuation<Void, Error>]] = [:]
    /// Cancel's command acknowledgement only means the host accepted the
    /// request. Keep ownership until the FIFO listener observes a terminal
    /// recovery snapshot for the same session/turn.
    private var terminalRecoveryStates: [UInt64: TurnRecoveryStateDto] = [:]

    private enum PendingSessionTransition: Equatable {
        case new
        case resume(String)
    }

    private enum SessionTransitionSubmission {
        case command(ClientCommand)
        case resumeSelected(sessionID: String, transcriptPath: String)
    }

    private var pendingSessionTransition: PendingSessionTransition?
    /// True only after this source observed the engine's authoritative
    /// SessionStarted/SessionResumed confirmation. Unlike `model.isNew`, it
    /// distinguishes a confirmed empty session from a newly recreated source
    /// that still needs transcript replay.
    private var hasConfirmedSessionState = false

    private struct TurnPrompt: Equatable {
        let sourceCodeUnits: [UInt16]
        let promptMode: PromptModeDto?
        let images: [ImageRefDto]
        let turnId: UInt64
        var visualizationContext: VisualizationContextChip? = nil
    }

    private struct CancellationOperation {
        let id: UInt64
        let turnId: UInt64
        let epoch: UInt64
        let sessionID: String
        let engineIdentity: ObjectIdentifier?
        let task: Task<Void, Error>
    }

    private enum CancellationAcknowledgement: Equatable {
        case terminal
        case notAdmitted
    }

    init(
        config: EngineConfig,
        handleBuilder: HandleBuilder? = nil,
        mediaHostComposition: IOSNativeMediaHostComposition? = nil,
        permissionModeRepository: PermissionModeConfigurationRepository? = nil,
        recoveryLedger: DurableConversationTurnLedger = .shared,
        memoryOnly: Bool = false,
        remoteProjection: Bool = false
    ) {
        self.isRemoteProjection = remoteProjection
        self.config = config
        self.mediaHostComposition = mediaHostComposition
        self.durableTurns = (memoryOnly || remoteProjection) ? nil : DurableConversationTurnClientStore(config: config, ledger: recoveryLedger)
        self.handleBuilder = handleBuilder
        self.permissionModeRepository = permissionModeRepository
            ?? PermissionModeConfigurationRepository()
        self.model = ConversationModel(persistDisclosures: !(memoryOnly || remoteProjection))
        if let sessionID = config.initialSessionId, !sessionID.isEmpty {
            pendingSessionTransition = .resume(sessionID)
            self.model.sessionTransitionPending = true
        }
        self.model.sessionMode = config.sessionMode
        self.model.sessionModeKnown = !remoteProjection
        // Out-of-band model state: the configured id (empty ⇒ engine default,
        // filled by the first `ModelList`). Never a branded mock id here.
        self.model.activeModelId = config.model
        self.model.bypassPermissionsWarningSuppressed = self.permissionModeRepository
            .bypassWarningSuppressed()
    }

    deinit {
        audioContextTask?.cancel()
        let ownerID = audioContextOwnerID
        let mediaHostComposition = mediaHostComposition
        let mediaHostSessionBinding = mediaHostSessionBinding
        let mediaHostSessionEngine = mediaHostSessionEngine
        Task { @MainActor in
            IOSAudioProviderService.shared.releaseSessionContextSelection(ownerID: ownerID)
            IOSRealtimeAudioService.shared.detach(ownerID: ownerID)
            if let mediaHostSessionBinding, let mediaHostSessionEngine {
                mediaHostComposition?.removeAudioSessionContext(
                    for: mediaHostSessionEngine, binding: mediaHostSessionBinding
                )
            }
        }
    }

    // The remote source owns transport and commands. These methods share only
    // the existing transcript reducer; they never construct a local engine.
    /// Only the unfinished turn before the first user boundary can acquire
    /// earlier tool calls, reasoning or a different run anchor on the next page.
    fileprivate struct RemoteLeadingTurn {
        let rows: [MessageDto]
        let messageCount: Int
        let itemCount: Int
    }
    private var remoteLeadingTurn: RemoteLeadingTurn?

    func replaceRemoteTranscript(_ messages: [MessageDto], sessionID: String, firstIndex: UInt64 = 0) {
        precondition(isRemoteProjection)
        resetTranscriptForSessionSwitch(isNew: true)
        let restored = Self.restoredTranscript(from: messages, sessionID: sessionID, remoteFirstIndex: firstIndex)
        remoteLeadingTurn = restored.remoteLeadingTurn
        model.messages = restored.messages
        model.items = restored.items
        model.messageDetails = restored.details
        model.transcriptUUIDToolIDs = restored.transcriptUUIDToolIDs
        model.activeSessionId = sessionID
        model.providerConfigured = true
        model.isNew = false
        model.pendingPermissions = []
    }

    /// A page boundary may bisect a tool call. Reproject just that turn with
    /// the incoming page, leaving streamed rows and their live owners intact.
    func prependRemoteTranscript(_ page: [MessageDto], firstIndex: UInt64) -> Bool {
        precondition(isRemoteProjection)
        guard let leading = remoteLeadingTurn,
              leading.messageCount <= model.messages.count, leading.itemCount <= model.items.count,
              (streamingIndex ?? Int.max) >= leading.messageCount,
              (streamingItemIndex ?? Int.max) >= leading.itemCount,
              (activeRunItemIndex ?? Int.max) >= leading.itemCount else { return false }
        let rows = leading.rows.isEmpty ? page : page + leading.rows
        var restored = Self.restoredTranscript(from: rows, sessionID: model.activeSessionId, remoteFirstIndex: firstIndex)
        let added = restored.messages.count - leading.messageCount
        let itemDelta = restored.items.count - leading.itemCount
        guard added >= 0, itemDelta >= 0,
              restored.messages.suffix(leading.messageCount).elementsEqual(model.messages.prefix(leading.messageCount),
                  by: { $0.id == $1.id }) else { return false }

        // Preserve any images hydrated since the original projection.
        if leading.messageCount > 0 {
            var index = 0
            for slot in restored.items.indices {
                guard case .message = restored.items[slot] else { continue }
                if index >= added { restored.items[slot] = .message(model.messages[index - added]) }
                index += 1
            }
        }
        remoteLeadingTurn = restored.remoteLeadingTurn
        model.messages.insert(contentsOf: restored.messages.prefix(added), at: 0)
        model.items.replaceSubrange(0..<leading.itemCount, with: restored.items)
        if !restored.details.isEmpty { model.messageDetails.merge(restored.details) { held, _ in held } }
        if !restored.transcriptUUIDToolIDs.isEmpty {
            model.transcriptUUIDToolIDs.merge(restored.transcriptUUIDToolIDs) { held, _ in held }
        }
        streamingIndex = streamingIndex.map { $0 + added }
        streamingItemIndex = streamingItemIndex.map { $0 + itemDelta }
        activeRunItemIndex = activeRunItemIndex.map { $0 + itemDelta }

        // The first held wakeup may now have a predecessor to fold.
        if let previous = restored.items.lastIndex(where: Self.isWakeup),
           let next = model.items[restored.items.count...].firstIndex(where: Self.isWakeup),
           case var .message(wakeup) = model.items[next], (wakeup.loopWakeupStreak ?? 0) > 0,
           let message = model.indexOfMessage(id: wakeup.id) {
            wakeup.loopFoldedItemIDs = Set(model.items[previous..<next].map(\.id))
            model.messages[message] = wakeup
            model.items[next] = .message(wakeup)
        }
        return true
    }

    private static func isWakeup(_ item: ConversationRenderItem) -> Bool {
        if case let .message(message) = item { return message.loopWakeupStreak != nil }
        return false
    }

    func appendRemotePrompt(turnID: UInt64, text: String, images: [MessageImage], origin: String) {
        precondition(isRemoteProjection)
        let id = Self.stableUUID("remote|\(model.activeSessionId)|prompt|\(turnID)")
        guard !model.messages.contains(where: { $0.id == id }) else { return }
        appendMessage(Message(id: id, role: .user, tag: origin, text: text, images: images))
        model.isNew = false
    }

    @discardableResult
    func confirmRemoteSessionMode(_ mode: SessionMode, sessionID: String) -> Bool {
        precondition(isRemoteProjection)
        guard canonicalSessionID(sessionID) == canonicalSessionID(model.activeSessionId),
              !model.sessionModeKnown || model.sessionMode == mode else { return false }
        model.sessionMode = mode
        model.sessionModeKnown = true
        return true
    }

    func applyRemoteEvent(_ event: ClientEvent) {
        precondition(isRemoteProjection)
        // Desktop lifecycle is already represented by the snapshot. Never let
        // its local session IDs/configuration drive the phone's engine.
        switch event {
        case let .sessionStarted(sessionId, mode), let .sessionResumed(sessionId, mode, _):
            confirmRemoteSessionMode(SessionMode(dto: mode), sessionID: sessionId)
            return
        case .sessionEnded, .turnRecoveryState:
            return
        case let .slashCommandResult(turnID, display, isError):
            // Configuration commands can finish while a different desktop turn
            // still runs. Their output must not settle that turn's run/pointers.
            let id = "remote-command-\(turnID.map(String.init) ?? Self.stableUUID(display.displayText).uuidString)"
            model.commandResult = display.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil
                : ConversationCommandOutput(id: id, command: "/", text: display.displayText, isError: isError)
            return
        default: break
        }
        apply(event)
    }

    func reconcileRemoteState(_ update: RemoteSessionUpdateFfi) {
        precondition(isRemoteProjection)
        guard canonicalSessionID(update.sessionId) == canonicalSessionID(model.activeSessionId) else { return }
        if let mode = update.sessionMode {
            guard confirmRemoteSessionMode(SessionMode(dto: mode), sessionID: update.sessionId) else { return }
        }
        model.pendingPermissions = update.pending.permissions.map { request in
            var request = request
            request.suppressAlwaysAllowRule = true
            return PendingPermission(request: request)
        }
        model.pendingQuestions = update.pending.questions.map(Self.pendingQuestion(from:))
        if let controls = update.controls {
            model.activeModelId = controls.qualifiedModel
            applyControlsSnapshot(controls)
            model.permissionOptions.removeAll { $0.id == "bypassPermissions" }
        }
        model.streaming = update.turn.running
        model.isNew = false
        if !update.turn.running {
            if activeRunItemIndex != nil { finishActiveRun(.completed) }
            clearTurnPointers()
            model.isCancelling = false
        } else if currentTurnId == nil, let id = update.turn.turnId {
            currentTurnId = id
            activeTurnEpoch = sessionEpoch
            model.activeTurnToken = ConversationTurnToken(clientTurnId: id, sessionEpoch: sessionEpoch)
        }
    }

    func hydrateRemoteImage(reference: String, mediaType: String, bytes: Data) {
        precondition(isRemoteProjection)
        let url = "data:\(mediaType);base64,\(bytes.base64EncodedString())"
        for index in model.messages.indices {
            let old = model.messages[index]
            guard old.images.contains(where: { $0.url == reference }) else { continue }
            let images = old.images.map { image in
                image.url == reference ? MessageImage(id: image.id, mediaType: mediaType, url: url) : image
            }
            var replacement = Message(id: old.id, role: old.role, tag: old.tag, text: old.text,
                                      images: images, isNotice: old.isNotice)
            replacement.transcriptUUID = old.transcriptUUID
            replacement.sentAtMs = old.sentAtMs
            replacement.loopWakeupStreak = old.loopWakeupStreak
            replacement.loopFoldedItemIDs = old.loopFoldedItemIDs
            replacement.visualizationContext = old.visualizationContext
            model.messages[index] = replacement
            if let item = model.items.firstIndex(where: { if case let .message(m) = $0 { return m.id == old.id }; return false }) {
                model.items[item] = .message(replacement)
            }
        }
    }

    // MARK: ConversationSource

    func startNewConversation() {
        guard !isSideChat, authoringOwner == nil, !model.authoringBindingPending, model.withdrawingQueuedPrompt == nil else { return }
        // A paused/waiting durable turn is still owned by the engine even
        // though `model.streaming` is false. Do not clear its checkpoint or
        // replace the session until recovery reaches Running or a terminal
        // state.
        guard unresolvedRecoveryTurnID == nil,
              pauseAcknowledgements.isEmpty
        else { return }
        let turnIdToCancel = inFlightTurnForSessionSwitch()
        model.sessionTransitionFailure = nil
        let transitionOperationID = beginSessionTransition(.new)
        let cancellation = prepareSessionTransition(cancelling: turnIdToCancel, isNew: true)
        // Tell the engine to begin a fresh session (no cwd/model override —
        // the engine keeps its configured defaults). The new id arrives back
        // out-of-band via `SessionStarted`.
        submitSessionTransition(
            cancellation: cancellation,
            submission: .command(.newSession(cwd: config.projectCwd ?? LXISHGuestPaths.conversationWorkspace(for: config.sessionMode), model: nil, mode: config.sessionMode.dto)),
            failurePrefix: String(localized: "chat_new_session_failed"),
            transitionOperationID: transitionOperationID,
            isNew: true
        )
    }

    /// Capture the old turn before a session transition. Its correlator stays
    /// live until Cancel succeeds so a delivery failure can restore the same
    /// retryable Stop state instead of discarding the old transcript.
    private func inFlightTurnForSessionSwitch() -> UInt64? {
        if let cancellationOperation { return cancellationOperation.turnId }
        guard model.streaming else { return nil }
        return currentTurnId
    }

    private func prepareSessionTransition(cancelling turnId: UInt64?, isNew: Bool) -> Task<Void, Error>? {
        guard let turnId else {
            resetTranscriptForSessionSwitch(isNew: isNew)
            return nil
        }
        let operation = operationForCancelling(turnId: turnId)
        model.isCancelling = true
        model.statusLine = String(localized: "chat_stopping")
        return operation.task
    }

    private func submitSessionTransition(
        cancellation: Task<Void, Error>?,
        submission: SessionTransitionSubmission,
        failurePrefix: String,
        transitionOperationID: UInt64,
        resumeTargetID: String? = nil,
        isNew: Bool
    ) {
        Task { [weak self] in
            guard let self else { return }
            if let cancellation {
                do {
                    try await cancellation.value
                } catch {
                    guard self.activeSessionTransitionOperationID == transitionOperationID else {
                        return
                    }
                    // `finishCancellation` has already restored the original
                    // visible turn and retryable Stop state. Abandon only the
                    // requested session transition; treating this as a turn-
                    // terminal host error would incorrectly clear ownership.
                    if let resumeTargetID {
                        self.model.sessionTransitionFailure = SessionTransitionFailure(
                            requestedSessionID: resumeTargetID
                        )
                    }
                    self.setPendingSessionTransition(nil)
                    if self.model.error == nil {
                        self.model.error = ConversationError(
                            kind: .host,
                            message: String(localized: "chat_cancel_old_session_failed \(error)")
                        )
                    }
                    return
                }
                guard self.activeSessionTransitionOperationID == transitionOperationID else {
                    return
                }
                self.resetTranscriptForSessionSwitch(isNew: isNew)
            }
            guard self.activeSessionTransitionOperationID == transitionOperationID else {
                return
            }
            do {
                try await self.submitSessionTransition(submission)
            } catch {
                guard self.activeSessionTransitionOperationID == transitionOperationID else {
                    return
                }
                if let resumeTargetID {
                    // A slower failed restore must not clobber a newer drawer
                    // selection that has already replaced the pending target.
                    guard self.pendingSessionTransition == .resume(resumeTargetID) else {
                        return
                    }
                    self.model.sessionTransitionFailure = SessionTransitionFailure(
                        requestedSessionID: resumeTargetID
                    )
                }
                self.setPendingSessionTransition(nil)
                self.fail(.host, "\(failurePrefix)：\(error)")
            }
        }
    }

    private func submitSessionTransition(
        _ submission: SessionTransitionSubmission
    ) async throws {
        switch submission {
        case let .command(command):
            try await submitCommand(command)
        case let .resumeSelected(sessionID, transcriptPath):
            if let testResumeSubmitter {
                try await testResumeSubmitter(sessionID, transcriptPath)
                return
            }
            let handle = try await ensureHandle()
            try await handle.resumeWorkspaceSession(sessionId: sessionID, transcriptPath: transcriptPath)
        }
    }

    private func setPendingSessionTransition(_ transition: PendingSessionTransition?) {
        pendingSessionTransition = transition
        model.sessionTransitionPending = transition != nil
        if transition == nil {
            activeSessionTransitionOperationID = nil
        }
    }

    private func beginSessionTransition(
        _ transition: PendingSessionTransition
    ) -> UInt64 {
        let operationID = nextSessionTransitionOperationID
        nextSessionTransitionOperationID &+= 1
        activeSessionTransitionOperationID = operationID
        setPendingSessionTransition(transition)
        return operationID
    }

    private func submitSessionCancellation(_ turnId: UInt64?, isNew: Bool) {
        guard let cancellation = prepareSessionTransition(cancelling: turnId, isNew: isNew) else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                try await cancellation.value
                self.resetTranscriptForSessionSwitch(isNew: isNew)
            } catch {
                if self.model.error == nil {
                    self.model.error = ConversationError(
                        kind: .host,
                        message: String(localized: "chat_cancel_old_session_failed \(error)")
                    )
                }
            }
        }
    }

    /// Shared transition reset used by new/resume/open-session after any old
    /// turn has safely released its engine slot. Incrementing the epoch also
    /// makes late transport delivery harmless. A new session clears the
    /// committed transcript immediately; a resume keeps it visible until the
    /// authoritative `SessionResumed` replay replaces it.
    private func resetTranscriptForSessionSwitch(isNew: Bool) {
        invalidateAudioSessionContext()
        invalidateTurnContext()
        replayProjectionState = nil
        pendingUserRowsByToken = [:]
        currentAssistantBlockKey = nil
        pendingContinuationText = nil
        assistantRowsByBlock = [:]
        assistantOrderedRowsByIdentity = [:]
        model.transcriptUUIDToolIDs = [:]
        model.deepLinkScrollRowID = nil
        model.deepLinkRuntimeTarget = nil
        hasConfirmedSessionState = false
        model.promptSuggestion = nil
        model.promptSuggestionSourceCodeUnits = nil
        model.promptSuggestionUuid = nil
        model.clearAgentState()
        model.accountUsage = []
        model.contextUsage = nil
        if isNew {
            model.messages = []
            model.items = []
            model.messageDetails = [:]
        }
        model.streaming = false
        model.isCancelling = false
        model.slashCommandPending = false
        model.compactionStatus = nil
        model.commandResult = nil
        model.turnCompletion = nil
        model.activeTurnToken = nil
        model.isNew = isNew
        model.statusLine = nil
        model.error = nil
        model.notice = nil
        // Same for a pending questionnaire: its request id is scoped to
        // the abandoned session/connection. If the target session still
        // has one pending, the broker replays it after the switch.
        model.pendingQuestions = []
        // The plan and the expanded-row set belong to the transcript we're
        // dropping; the next `PlanUpdated` re-establishes a plan.
        model.planTasks = []
        model.expandedToolCalls = []
        model.backgroundTasks = []
    }

    private func invalidateTurnContext() {
        taskListRefresh = nil
        serverFallbackModel = nil
        acceptedQueuedTurns.removeAll()
        model.editableQueuedPrompts.removeAll()
        model.withdrawingQueuedPrompt = nil
        unconfirmedQueuedTurnIDs.removeAll()
        queuedSubmissionsInFlight.removeAll()
        nativeSubmissionsInFlight.removeAll()
        let submissionWaiters = nativeSubmissionWaiters.values.flatMap { $0 }
        nativeSubmissionWaiters.removeAll()
        for waiter in submissionWaiters { waiter.resume() }
        queuedAdmissionRestoreTask?.cancel()
        queuedAdmissionRestoreTask = nil
        preparedQueuedRestore = nil
        queuedRestoreAttempt = nil
        queuedActivationTask?.cancel()
        queuedActivationTask = nil
        queuedActivationTurnID = nil
        queuedActivationEpoch = nil
        queuedActivationAttempt = nil
        queuedRecoveryTask?.cancel()
        queuedRecoveryTask = nil
        queuedTurnClaimPending = false
        unownedExecutorObserved = false
        durableRecoveryTask?.cancel()
        durableRecoveryTask = nil
        durableLookupPending = false
        durableRecoveryPhase = nil
        retainedReplayCursor = nil
        terminalRecoveryStates.removeAll()
        unresolvedRecoveryTurnID = nil
        needsDurableForegroundRecoveryTurnID = nil
        reattachedTurnIDs.removeAll()
        model.hasInactiveDurableRecovery = false
        model.hasUnresolvedTurnRecovery = false
        let pendingPauses = pauseAcknowledgements
        pauseAcknowledgements.removeAll()
        for continuations in pendingPauses.values {
            for continuation in continuations {
                continuation.resume(throwing: PauseAcknowledgementError.invalidated)
            }
        }
        sessionEpoch &+= 1
        model.planActive = false
        model.proactivity = nil
        pendingPlanMode = nil
        pendingGoalClears.removeAll()
        streamingIndex = nil
        streamingItemIndex = nil
        currentResponseMessageIDs = []
        currentTurnId = nil
        executorOwnedTurnID = nil
        activeTurnEpoch = nil
        model.activeTurnToken = nil
        activeRunItemIndex = nil
        pendingSlashRaw = nil
        pendingSlashPrompt = nil
        model.slashCommandPending = false
    }

    private func clearTurnPointers(keepEpoch: Bool = true) {
        failedAPITurn = nil
        serverFallbackModel = nil
        retainedReplayCursor = nil
        unownedExecutorObserved = false
        if let token = activeConversationTurnToken {
            originalPrompts.removeValue(forKey: token)
            cancelledBeforeAdmission.remove(token)
            acceptedSidePrompts.remove(token)
            rejectedPromptRestorers.removeValue(forKey: token)
        }
        streamingIndex = nil
        streamingItemIndex = nil
        currentResponseMessageIDs = []
        currentTurnId = nil
        executorOwnedTurnID = nil
        activeTurnEpoch = keepEpoch ? activeTurnEpoch : nil
        if !keepEpoch {
            model.activeTurnToken = nil
        }
        activeRunItemIndex = nil
        pendingSlashRaw = nil
        pendingSlashPrompt = nil
        model.slashCommandPending = false
    }

    private var activeConversationTurnToken: ConversationTurnToken? {
        guard let currentTurnId,
              let activeTurnEpoch,
              activeTurnEpoch == sessionEpoch
        else { return nil }
        return ConversationTurnToken(
            clientTurnId: currentTurnId,
            sessionEpoch: activeTurnEpoch
        )
    }

    private func finalAssistantTextForActiveTurn() -> String {
        let message: Message?
        if let streamingIndex,
           model.messages.indices.contains(streamingIndex) {
            message = model.messages[streamingIndex]
        } else if let activeRunItemIndex,
                  model.items.indices.contains(activeRunItemIndex),
                  case let .run(run) = model.items[activeRunItemIndex],
                  let messageID = run.activities.reversed().compactMap({ activity -> UUID? in
                      guard case let .textBoundary(_, messageID) = activity else { return nil }
                      return messageID
                  }).first {
            message = model.messages.first(where: { $0.id == messageID })
        } else {
            message = nil
        }
        guard let message else { return "" }
        guard case .ai = message.role else { return "" }
        if let detail = model.messageDetails[message.id] {
            return detail.blocks.compactMap { block -> String? in
                guard case let .text(text) = block else { return nil }
                return text
            }
            .joined(separator: "\n\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return message.text
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func publishActiveTurnCompletion(
        _ outcome: ConversationTurnCompletion.Outcome
    ) {
        guard let token = activeConversationTurnToken else { return }
        model.turnCompletion = ConversationTurnCompletion(
            token: token,
            outcome: outcome,
            finalAssistantText: outcome == .completed
                ? finalAssistantTextForActiveTurn()
                : ""
        )
    }

    private func appendMessage(_ message: Message, detail: ConversationMessageDetail? = nil) {
        model.messages.append(message)
        model.items.append(.message(message))
        if let detail {
            model.messageDetails[message.id] = detail
        } else {
            model.messageDetails.removeValue(forKey: message.id)
        }
    }

    private func removeSupersededRows(_ identities: [String]) {
        let removed = Set(identities.compactMap(UUID.init(uuidString:)))
        guard !removed.isEmpty else { return }
        let rows = Set(model.messages.compactMap { message -> UUID? in
            guard message.role == .ai, let identity = message.transcriptUUID,
                  removed.contains(identity) else { return nil }
            return message.id
        })
        removeAssistantRows(rows, reasoning: [])
    }

    private func removeAssistantRows(_ rows: Set<UUID>, reasoning: Set<String>) {
        guard !rows.isEmpty || !reasoning.isEmpty else { return }
        let liveID = streamingIndex.flatMap { model.messages.indices.contains($0) ? model.messages[$0].id : nil }
        model.messages.removeAll { rows.contains($0.id) && $0.role == .ai }
        model.items.removeAll {
            if case let .message(message) = $0 { return rows.contains(message.id) && message.role == .ai }
            return false
        }
        for id in rows { model.messageDetails.removeValue(forKey: id) }
        for index in model.items.indices {
            guard case var .run(run) = model.items[index] else { continue }
            run.activities.removeAll {
                switch $0 {
                case let .textBoundary(_, messageID): return rows.contains(messageID)
                case let .reasoning(id, _): return reasoning.contains(id)
                default: return false
                }
            }
            run.reasoning = run.activities.compactMap {
                if case let .reasoning(_, text) = $0 { return text }
                return nil
            }.joined()
            model.items[index] = .run(run)
        }
        streamingIndex = liveID.flatMap { model.indexOfMessage(id: $0) }
        streamingItemIndex = liveID.flatMap { model.indexOfMessageItem(id: $0) }
        activeRunItemIndex = model.items.lastIndex { if case .run = $0 { return true }; return false }
        currentResponseMessageIDs.removeAll(where: rows.contains)
        if let buffer = streamingTextBuffer, rows.contains(buffer.row) { streamingTextBuffer = nil }
    }

    private func removeMessage(id: UUID) {
        model.messages.removeAll { $0.id == id }
        model.items.removeAll {
            if case let .message(message) = $0 { return message.id == id }
            return false
        }
        model.messageDetails.removeValue(forKey: id)
    }

    /// Clear only the chip captured by this send, without erasing a later edit.
    private func consumeVisualizationChip(_ chip: VisualizationContextChip?, revision: UInt64) {
        guard model.visualizationChipRevision == revision, model.visualizationChip == chip else { return }
        model.visualizationChip = nil
    }

    /// Order a live visualization slot. A reference line ends the narration
    /// it interrupts: the next text delta opens a new row after the widget.
    private func applyVisualizationBlock(status: VisualizationBlockStatusDto, reference: VisualizationRefDto?) {
        streamingIndex = nil
        streamingItemIndex = nil
        let pending = currentResponseMessageIDs.last { id in
            model.indexOfMessage(id: id).map { model.messages[$0].visualization?.status == .pending } ?? false
        }
        let slot: MessageVisualization
        switch status {
        case .pending:
            if pending != nil { return }
            slot = MessageVisualization(status: .pending)
        case .ready:
            slot = MessageVisualization(status: .ready, id: reference?.id, revision: reference?.revision)
        case .unavailable:
            slot = MessageVisualization(status: .unavailable)
        case .discarded:
            if let pending {
                removeMessage(id: pending)
                currentResponseMessageIDs.removeAll { $0 == pending }
            }
            return
        @unknown default:
            return
        }
        var message = Message(id: pending ?? UUID(), role: .ai, text: "")
        message.visualization = slot
        if let pending {
            replaceMessage(id: pending, with: message, detail: nil)
        } else {
            appendMessage(message)
            currentResponseMessageIDs.append(message.id)
            appendTextBoundaryActivity(messageID: message.id)
        }
    }

    private func replaceStreamingMessage(_ message: Message, detail: ConversationMessageDetail? = nil,
                                         preservingTextBuffer: Bool = false) {
        if !preservingTextBuffer { streamingTextBuffer = nil }
        guard let streamingIndex,
              model.messages.indices.contains(streamingIndex)
        else {
            var liveMessage = message
            liveMessage.streamed = true
            liveMessage.servedModel = serverFallbackModel
            appendMessage(liveMessage, detail: detail)
            self.streamingIndex = model.messages.count - 1
            self.streamingItemIndex = model.items.count - 1
            return
        }
        let oldMessage = model.messages[streamingIndex]
        // A streamed assistant reply is one logical list row. Keep its
        // identity stable while text/tag/detail are replaced; otherwise
        // SwiftUI treats every token as a row deletion + insertion and
        // re-lays out the transcript from scratch.
        var stableMessage = Message(
            id: oldMessage.id,
            role: message.role,
            tag: message.tag,
            text: message.text,
            isNotice: message.isNotice
        )
        stableMessage.sentAtMs = message.sentAtMs ?? oldMessage.sentAtMs
        stableMessage.streamed = true
        stableMessage.servedModel = oldMessage.servedModel
        stableMessage.transcriptUUID = message.transcriptUUID ?? oldMessage.transcriptUUID
        model.withIndexRebuildSuppressed {
            model.messages[streamingIndex] = stableMessage
            if let itemIndex = streamingItemIndex,
               model.items.indices.contains(itemIndex) {
                model.replaceStreamingItem(at: itemIndex, with: stableMessage)
            } else if let itemIndex = model.indexOfMessageItem(id: oldMessage.id) {
                model.replaceStreamingItem(at: itemIndex, with: stableMessage)
                streamingItemIndex = itemIndex
            }
        }
        model.messageDetails.removeValue(forKey: oldMessage.id)
        if let detail {
            model.messageDetails[stableMessage.id] = detail
        }
    }

    private func replaceMessage(
        id: UUID,
        with message: Message,
        detail: ConversationMessageDetail?
    ) {
        guard let messageIndex = model.indexOfMessage(id: id) else {
            appendMessage(message, detail: detail)
            return
        }
        var stableMessage = Message(id: id, role: message.role, tag: message.tag, text: message.text,
                                    isNotice: message.isNotice)
        stableMessage.streamed = message.streamed || model.messages[messageIndex].streamed
        stableMessage.servedModel = message.servedModel ?? model.messages[messageIndex].servedModel
        stableMessage.sentAtMs = message.sentAtMs ?? model.messages[messageIndex].sentAtMs
        stableMessage.transcriptUUID = message.transcriptUUID ?? model.messages[messageIndex].transcriptUUID
        stableMessage.visualization = message.visualization
        stableMessage.visualizationContext = message.visualizationContext
        model.withIndexRebuildSuppressed {
            model.messages[messageIndex] = stableMessage
            if let itemIndex = model.indexOfMessageItem(id: id) {
                model.items[itemIndex] = .message(stableMessage)
            }
        }
        model.messageDetails.removeValue(forKey: id)
        if let detail {
            model.messageDetails[id] = detail
        }
    }

    private func ensureActiveRun(status: ConversationExecutionStatus = .running) -> ConversationExecutionRun {
        if let itemIndex = activeRunItemIndex,
           model.items.indices.contains(itemIndex),
           case let .run(run) = model.items[itemIndex] {
            return run
        }
        let run = ConversationExecutionRun(
            id: "session-\(sessionEpoch)-turn-\(currentTurnId ?? 0)",
            sessionId: model.activeSessionId,
            turnId: currentTurnId,
            status: status
        )
        model.items.append(.run(run))
        activeRunItemIndex = model.items.count - 1
        return run
    }

    @discardableResult
    private func updateActiveRun(_ mutate: (inout ConversationExecutionRun) -> Void) -> ConversationExecutionRun {
        var run = ensureActiveRun()
        mutate(&run)
        if let itemIndex = activeRunItemIndex,
           model.items.indices.contains(itemIndex) {
            model.withIndexRebuildSuppressed {
                model.items[itemIndex] = .run(run)
            }
        }
        return run
    }

    private func appendActivity(_ activity: ConversationExecutionActivity) {
        updateActiveRun { run in
            run.activities.append(activity)
        }
    }

    private func appendReasoningActivity(_ text: String) {
        guard !text.isEmpty else { return }
        updateActiveRun { run in
            if let index = run.activities.lastIndex(where: {
                if case .reasoning = $0 { return true }
                return false
            }), index == run.activities.index(before: run.activities.endIndex),
               case let .reasoning(id, current) = run.activities[index],
               currentResponseReasoningIDs.contains(id) {
                run.activities[index] = .reasoning(id: id, text: current + text)
                currentResponseReasoningIDs.insert(id)
            } else {
                let id = "reasoning-\(UUID().uuidString)"
                run.activities.append(.reasoning(id: id, text: text))
                currentResponseReasoningIDs.insert(id)
            }
            run.reasoning += text
        }
    }

    private func appendTextBoundaryActivity(messageID: UUID) {
        updateActiveRun { run in
            guard !run.activities.contains(where: { activity in
                guard case let .textBoundary(_, existingMessageID) = activity else { return false }
                return existingMessageID == messageID
            }) else { return }
            run.activities.append(.textBoundary(
                id: "boundary-\(UUID().uuidString)",
                messageID: messageID
            ))
        }
    }

    private func appendToolActivity(id: String) {
        updateActiveRun { run in
            guard !run.activities.contains(where: {
                if case let .tool(existing) = $0 { return existing == id }
                return false
            }) else { return }
            run.activities.append(.tool(id: id))
        }
    }

    private func appendPluginNotice(_ text: String) {
        let notice = ConversationExecutionNotice(id: UUID().uuidString, kind: .info, text: text)
        updateActiveRun { $0.notices.append(notice) }
        appendNoticeActivity(id: notice.id)
        model.statusLine = text
    }

    private func appendNoticeActivity(id: String) {
        appendActivity(.notice(id: id))
    }

    private func upsertTool(
        id: String,
        tool: String,
        syntheticInputSummary: String?,
        mutate: (inout ConversationToolTrace) -> Void
    ) {
        updateActiveRun { run in
            if let index = run.tools.firstIndex(where: { $0.id == id }) {
                var existing = run.tools[index]
                mutate(&existing)
                run.tools[index] = existing
            } else {
                var trace = ConversationToolTrace(
                    id: id,
                    tool: tool,
                    status: .running,
                    inputSummary: syntheticInputSummary,
                    elapsedMs: nil
                )
                mutate(&trace)
                run.tools.append(trace)
            }
        }
    }

    private func upsertShellCard(
        id: String,
        create: () -> ConversationShellCard,
        mutate: (inout ConversationShellCard) -> Void
    ) {
        updateActiveRun { run in
            if let index = run.shellCards.firstIndex(where: { $0.taskId == id }) {
                var existing = run.shellCards[index]
                mutate(&existing)
                run.shellCards[index] = existing
            } else {
                var card = create()
                mutate(&card)
                run.shellCards.append(card)
            }
        }
    }

    /// Close transient tool and shell rows owned by the active turn. A
    /// coordinator worker may legitimately outlive that turn, so its count
    /// remains live until the engine publishes a later idle status.
    private func finishActiveRun(_ status: ConversationExecutionStatus) {
        let toolStatus: ConversationToolStatus
        let shellStatus: ConversationShellStatus
        switch status {
        case .running:
            toolStatus = .running
            shellStatus = .running
        case .completed, .maxTurns, .restored:
            toolStatus = .completed
            shellStatus = .completed
        case .failed:
            toolStatus = .failed
            shellStatus = .failed
        case .cancelled:
            toolStatus = .cancelled
            shellStatus = .cancelled
        }
        updateActiveRun { run in
            run.status = status
            for index in run.tools.indices where run.tools[index].status == .running {
                run.tools[index].status = toolStatus
            }
            for index in run.shellCards.indices where run.shellCards[index].status == .running {
                run.shellCards[index].status = shellStatus
            }
        }
        // Keep the run at its original wire position. The timeline
        // projection removes the run card from durable message rows while
        // preserving the user → activity → assistant ordering.
    }

    /// Settle only the main run correlated with the durable recovery. A
    /// replay can contain tool/run envelopes from another background task;
    /// those rows and their background lease must remain untouched. The
    /// guard is also important because `finishActiveRun` would otherwise
    /// create a synthetic run while a recovery snapshot has no main run.
    private func settleCorrelatedMainRun() {
        guard let itemIndex = activeRunItemIndex,
              model.items.indices.contains(itemIndex),
              case var .run(run) = model.items[itemIndex]
        else { return }
        run.status = .restored
        for index in run.tools.indices where run.tools[index].status == .running {
            run.tools[index].status = .completed
        }
        for index in run.shellCards.indices where run.shellCards[index].status == .running {
            run.shellCards[index].status = .completed
        }
        model.withIndexRebuildSuppressed {
            model.items[itemIndex] = .run(run)
        }
    }

    private func updateCoordinatorStatus(activeWorkers: UInt32, team: String?) {
        if activeWorkers == 0 {
            // CoordinatorStatus is a global snapshot, not a turn-scoped
            // delta. A newer user turn may already own the active pointer,
            // so clear every older run that still carries a worker count.
            for itemIndex in model.items.indices {
                guard case var .run(run) = model.items[itemIndex],
                      run.activeWorkers > 0
                else { continue }
                run.activeWorkers = 0
                if let team { run.coordinatorTeam = team }
                model.withIndexRebuildSuppressed {
                    model.items[itemIndex] = .run(run)
                }
            }
            return
        }
        if let itemIndex = activeRunItemIndex,
           model.items.indices.contains(itemIndex),
           case var .run(run) = model.items[itemIndex] {
            run.activeWorkers = activeWorkers
            run.coordinatorTeam = team
            model.withIndexRebuildSuppressed {
                model.items[itemIndex] = .run(run)
            }
            return
        }

        // `TurnEnded` clears the active-turn pointers, but coordinator
        // workers are asynchronous and can report their final idle state
        // afterward. Update the latest run that still owns workers instead
        // of creating a detached synthetic run.
        guard let itemIndex = model.items.lastIndex(where: { item in
            guard case let .run(run) = item else { return false }
            return run.activeWorkers > 0
        }), case var .run(run) = model.items[itemIndex]
        else { return }
        run.activeWorkers = activeWorkers
        run.coordinatorTeam = team
        model.withIndexRebuildSuppressed {
            model.items[itemIndex] = .run(run)
        }
    }

    private func acceptTurnEvent(_ event: ClientEvent) -> Bool {
        switch event {
        case .askUserQuestion, .askUserQuestionResolved, .permissionRequestResolved,
             .taskStatusChanged, .taskRow, .planUpdated, .coordinatorStatus,
             .compactionStatus, .compactionCompleted:
            // Deliberately OUTSIDE the turn gate: the engine's broker
            // replays a still-pending AskUserQuestion (and resolves it)
            // after a foreground re-connect, a background task's status
            // change lands after its turn already ended, `TaskRow`
            // rows answer an out-of-band `TaskList`, and a `PlanUpdated`
            // is the authoritative full-list replace of a block that
            // outlives its turn — all of these arrive with no turn in
            // flight and must not be dropped as out-of-turn strays.
            return true
        default:
            break
        }
        guard !unownedExecutorObserved,
              let currentTurnId, let activeTurnEpoch, activeTurnEpoch == sessionEpoch else {
            return false
        }
        switch event {
        case let .turnStarted(turnId):
            return turnId == nil || turnId == currentTurnId
        default:
            return true
        }
    }

    private func queuedTurnAdmission(for event: ClientEvent) -> QueuedTurnAdmission? {
        let turnID: UInt64
        switch event {
        case let .turnRecoveryState(snapshot) where snapshot.state == .running:
            guard canonicalSessionID(snapshot.sessionId) == canonicalSessionID(model.activeSessionId) else { return nil }
            turnID = snapshot.turnId
        case let .turnStarted(id?):
            turnID = id
        default:
            return nil
        }
        guard currentTurnId != turnID, !isSideChat, !model.sessionTransitionPending,
              let admission = acceptedQueuedTurns[turnID],
              admission.epoch == sessionEpoch,
              admission.sessionID == canonicalSessionID(model.activeSessionId),
              admission.engineIdentity == handle.map(ObjectIdentifier.init) else { return nil }
        return admission
    }

    func needsQueuedTurnClaim(_ event: ClientEvent) -> Bool {
        pendingQueuedActivationMatches(event) || queuedTurnAdmission(for: event) != nil
            || unprovenQueuedOwner(for: event) != nil
    }

    private func unprovenQueuedOwner(for event: ClientEvent) -> UInt64? {
        let turnID: UInt64
        switch event {
        case let .turnRecoveryState(snapshot) where snapshot.state == .running:
            guard canonicalSessionID(snapshot.sessionId) == canonicalSessionID(model.activeSessionId) else { return nil }
            turnID = snapshot.turnId
        case let .turnStarted(id?): turnID = id
        default: return nil
        }
        guard !isSideChat, !model.sessionTransitionPending, currentTurnId != turnID,
              acceptedQueuedTurns.values.contains(where: { queuedAdmissionIsCurrent($0) }) else { return nil }
        return turnID
    }

    /// A retained member can prove its coalesced executor even if a crash
    /// happened between retiring individual member IDs on the client.
    private func expandQueuedOwners(_ facts: [MobileTurnAdmissionDto], sessionID: String,
                                    epoch: UInt64, engine: ObjectIdentifier?) async throws {
        for fact in facts where fact.admitted {
            guard let snapshot = fact.recovery, canonicalSessionID(snapshot.sessionId) == sessionID,
                  snapshot.turnId != fact.turnId,
                  let member = acceptedQueuedTurns[fact.turnId], queuedAdmissionIsCurrent(member),
                  acceptedQueuedTurns[snapshot.turnId] == nil else { continue }
            let state = try await durableTurns?.state(sessionID: sessionID)
            guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engine,
                  queuedAdmissionIsCurrent(member) else { throw CancellationError() }
            // An exact active correlator can be reused; otherwise persist
            // the owner before a later callback can claim its raw output.
            if state?.isActive != true || state?.turnID != snapshot.turnId {
                try await durableTurns?.adoptQueuedOwner(sessionID: sessionID, memberTurnID: fact.turnId,
                                                        ownerTurnID: snapshot.turnId)
            }
            guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engine,
                  queuedAdmissionIsCurrent(member) else { throw CancellationError() }
            acceptedQueuedTurns[snapshot.turnId] = QueuedTurnAdmission(sessionID: sessionID, epoch: epoch,
                engineIdentity: engine, turnID: snapshot.turnId, originalPrompt: nil)
        }
    }

    private func pendingQueuedActivationMatches(_ event: ClientEvent) -> Bool {
        guard let id = queuedActivationTurnID, queuedActivationEpoch == sessionEpoch,
              queuedActivationTask != nil else { return false }
        switch event {
        case let .turnRecoveryState(snapshot):
            return snapshot.state == .running && snapshot.turnId == id
                && canonicalSessionID(snapshot.sessionId) == canonicalSessionID(model.activeSessionId)
        case let .turnStarted(turnID?): return turnID == id
        default: return false
        }
    }

    /// The listener pauses its FIFO here so the new durable correlator exists
    /// before any output or replay cursor from this executor is acknowledged.
    func prepareQueuedTurnClaim(_ event: ClientEvent) async -> Bool {
        if pendingQueuedActivationMatches(event), let task = queuedActivationTask {
            let id = queuedActivationTurnID, epoch = sessionEpoch
            let claimed = await task.value
            return claimed && sessionEpoch == epoch && currentTurnId == id
        }
        let claimEpoch = sessionEpoch
        queuedTurnClaimPending = true
        defer { if sessionEpoch == claimEpoch { queuedTurnClaimPending = false } }
        if queuedTurnAdmission(for: event) == nil, let ownerID = unprovenQueuedOwner(for: event) {
            unownedExecutorObserved = true
            let epoch = sessionEpoch, engine = handle.map(ObjectIdentifier.init)
            let owner = canonicalSessionID(model.activeSessionId)
            do {
                let ids = acceptedQueuedTurns.values.filter { queuedAdmissionIsCurrent($0) }.map(\.turnID)
                guard let facts = try await queryTurnAdmissions(sessionID: owner, turnIDs: ids) else { return false }
                try await expandQueuedOwners(facts, sessionID: owner, epoch: epoch, engine: engine)
                guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engine,
                      acceptedQueuedTurns[ownerID] != nil else { return false }
            } catch {
                if sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engine {
                    model.error = ConversationError(kind: .host, message: "The queued executor identity could not be verified: \(error)")
                }
                return false
            }
        }
        guard let admission = queuedTurnAdmission(for: event) else { return false }
        unownedExecutorObserved = true
        let visiblePredecessor = currentTurnId
        var persistedPredecessor: UInt64?
        if visiblePredecessor == nil {
            let cleanup = durableCleanupTasks.filter { durableCheckpointOwners[$0.key] == admission.sessionID }
            for task in cleanup.values { await task.value }
            do {
                if let record = try await durableTurns?.state(sessionID: admission.sessionID),
                   record.isActive, record.turnID != admission.turnID { persistedPredecessor = record.turnID }
            } catch {
                if queuedAdmissionIsCurrent(admission) {
                    model.error = ConversationError(kind: .host, message: "The queued turn checkpoint could not be read: \(error)")
                }
                return false
            }
        }
        guard queuedAdmissionIsCurrent(admission), currentTurnId == visiblePredecessor else { return false }
        if let predecessor = visiblePredecessor ?? persistedPredecessor {
            await waitForNativeSubmission(turnID: predecessor, epoch: admission.epoch)
            do {
                guard let facts = try await queryTurnAdmissions(sessionID: admission.sessionID,
                    turnIDs: [predecessor, admission.turnID]),
                      queuedAdmissionIsCurrent(admission),
                      let previous = facts.first(where: { $0.turnId == predecessor }),
                      previous.settled || !previous.admitted || previous.queued,
                      let next = facts.first(where: { $0.turnId == admission.turnID }), next.admitted,
                      next.recovery?.turnId == admission.turnID else { return false }
                if previous.queued {
                    let original = activeConversationTurnToken.flatMap { originalPrompts[$0]?.item }
                    try await durableTurns?.deferActive(turnID: predecessor, sessionID: admission.sessionID)
                    guard queuedAdmissionIsCurrent(admission), currentTurnId == visiblePredecessor else { return false }
                    acceptedQueuedTurns[predecessor] = QueuedTurnAdmission(sessionID: admission.sessionID,
                        epoch: admission.epoch, engineIdentity: admission.engineIdentity, turnID: predecessor,
                        originalPrompt: original)
                    durableCheckpointOwners.removeValue(forKey: predecessor)
                } else if !previous.admitted, let token = activeConversationTurnToken {
                    settlePromptRejectedBeforeAdmission(token)
                }
                let state = previous.recovery?.state ?? .cancelled
                if !previous.queued {
                    if cancellationOperation?.turnId == predecessor { terminalRecoveryStates[predecessor] = state }
                    durableCheckpointOwners[predecessor] = admission.sessionID
                    clearDurableCheckpoint(predecessor)
                }
                unresolvedRecoveryTurnID = nil
                needsDurableForegroundRecoveryTurnID = nil
                model.hasUnresolvedTurnRecovery = false
                model.hasInactiveDurableRecovery = false
                if visiblePredecessor != nil {
                    if previous.queued { settleCorrelatedMainRun() }
                    else { finishActiveRun(state == .cancelled ? .cancelled : .completed) }
                    clearTurnPointers(keepEpoch: false)
                }
            } catch {
                if queuedAdmissionIsCurrent(admission) {
                    model.error = ConversationError(kind: .host, message: "The queued turn owner could not be verified: \(error)")
                }
                return false
            }
        }
        return await activateQueuedTurn(admission)
    }

    private func queuedAdmissionIsCurrent(_ admission: QueuedTurnAdmission) -> Bool {
        sessionEpoch == admission.epoch && !model.sessionTransitionPending
            && (canonicalSessionID(model.activeSessionId) == admission.sessionID
                || (model.activeSessionId.isEmpty && !hasConfirmedSessionState))
            && admission.engineIdentity == handle.map(ObjectIdentifier.init)
            && acceptedQueuedTurns[admission.turnID]?.epoch == admission.epoch
            && acceptedQueuedTurns[admission.turnID]?.sessionID == admission.sessionID
    }

    private func queryTurnAdmissions(sessionID: String, turnIDs: [UInt64]) async throws -> [MobileTurnAdmissionDto]? {
        if let testTurnAdmissionQuery { return try await testTurnAdmissionQuery(sessionID, turnIDs) }
        if testCommandSubmitter != nil { return nil }
        let engine = try await ensureHandle()
        let facts = try await engine.queryTurnAdmissions(expectedSessionId: sessionID, turnIds: turnIDs)
        guard handle === engine else { throw CancellationError() }
        return facts
    }

    private func waitForNativeSubmission(turnID: UInt64, epoch: UInt64) async {
        let key = NativeSubmissionKey(turnID: turnID, epoch: epoch)
        guard nativeSubmissionsInFlight.contains(key) else { return }
        await withCheckedContinuation { nativeSubmissionWaiters[key, default: []].append($0) }
    }

    private func submissionID(_ command: ClientCommand) -> UInt64? {
        switch command {
        case let .sendPrompt(_, _, _, id, _): return id
        case let .sendAudioPrompt(_, _, _, id, _, _): return id
        default: return nil
        }
    }

    private func nativeSubmissionFinished(_ command: ClientCommand, epoch: UInt64) {
        guard let turnID = submissionID(command) else { return }
        let key = NativeSubmissionKey(turnID: turnID, epoch: epoch)
        nativeSubmissionsInFlight.remove(key)
        for waiter in nativeSubmissionWaiters.removeValue(forKey: key) ?? [] { waiter.resume() }
    }

    private func retireQueuedID(_ turnID: UInt64, sessionID: String) {
        guard let durableTurns else { return }
        let key = QueuedAdmissionKey(sessionID: sessionID, turnID: turnID)
        guard queuedAdmissionRetirements[key] == nil else { return }
        let task = Task { @MainActor [self] in
            do {
                try await durableTurns.removeQueued(turnID: turnID, sessionID: sessionID)
                queuedAdmissionRetirementFailures.remove(key)
            } catch {
                queuedAdmissionRetirementFailures.insert(key)
                if canonicalSessionID(model.activeSessionId) == sessionID {
                    model.error = ConversationError(kind: .host, message: "The queued conversation checkpoint could not be retired: \(error)")
                }
            }
            queuedAdmissionRetirements.removeValue(forKey: key)
        }
        queuedAdmissionRetirements[key] = task
    }

    private func removeQueuedEditor(_ turnID: UInt64) {
        model.editableQueuedPrompts.removeAll { $0.token.clientTurnId == turnID }
    }

    /// A normal cancel could target the current turn or a coalesced group.
    /// Restore the original input only after a single-prompt withdrawal receipt.
    func withdrawQueuedPrompt(_ prompt: ConversationUnsentPrompt) async -> Bool {
        let id = prompt.token.clientTurnId
        guard !isSideChat, isAvailableForPrompts, ownsUnsentPrompt(prompt),
              !model.isCancelling, !model.isSelectedAgentReadOnly, model.withdrawingQueuedPrompt == nil,
              model.editableQueuedPrompts.contains(where: { $0.id == prompt.id }),
              let admission = acceptedQueuedTurns[id], queuedAdmissionIsCurrent(admission),
              admission.originalPrompt?.id == prompt.id else { return false }
        model.withdrawingQueuedPrompt = id
        ownerCommandsInFlight += 1
        defer {
            ownerCommandsInFlight -= 1
            if model.withdrawingQueuedPrompt == id {
                model.withdrawingQueuedPrompt = nil
                recoverQueuedTurnIfIdle(sessionID: admission.sessionID)
            }
        }
        do {
            let removed: Bool
            if let testQueuedWithdrawal {
                removed = try await testQueuedWithdrawal(admission.sessionID, id)
            } else if let handle {
                removed = try await handle.withdrawQueuedPrompt(expectedSessionId: admission.sessionID, turnId: id)
            } else {
                throw CancellationError()
            }
            guard queuedAdmissionIsCurrent(admission), !isRetiredForReconnect, !sessionOwnerRejected else { return false }
            guard removed else {
                removeQueuedEditor(id)
                model.error = ConversationError(kind: .host, message: String(localized: "chat_queued_edit_late"))
                return false
            }
            retireQueuedAdmission(admission)
            restoreRejectedQueuedPrompt(admission)
            return true
        } catch {
            if queuedAdmissionIsCurrent(admission) {
                model.error = ConversationError(kind: .host, message: String(localized: "chat_queued_edit_failed"))
            }
            return false
        }
    }

    private func retireQueuedAdmission(_ admission: QueuedTurnAdmission) {
        guard queuedAdmissionIsCurrent(admission) else { return }
        removeQueuedEditor(admission.turnID)
        acceptedQueuedTurns.removeValue(forKey: admission.turnID)
        unconfirmedQueuedTurnIDs.remove(admission.turnID)
        retireQueuedID(admission.turnID, sessionID: admission.sessionID)
    }

    private func restoreRejectedQueuedPrompt(_ admission: QueuedTurnAdmission) {
        if let row = pendingUserRowsByToken.removeValue(forKey: "client-turn:\(admission.turnID)") {
            removeMessage(id: row)
        }
        if let original = admission.originalPrompt,
           !model.unsentPrompts.contains(where: { $0.token == original.token }) {
            model.unsentPrompts.append(original)
        }
    }

    private func queuedSubmissionFinished(turnID: UInt64, sessionID: String, epoch: UInt64,
                                          engineIdentity: ObjectIdentifier?, error: Error? = nil) {
        guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity,
              canonicalSessionID(model.activeSessionId) == sessionID || model.activeSessionId.isEmpty else { return }
        queuedSubmissionsInFlight.remove(turnID)
        guard let admission = acceptedQueuedTurns[turnID], queuedAdmissionIsCurrent(admission) else { return }
        if let error {
            if let clientError = error as? ClientError, case let .Rejected(message) = clientError,
               message == "turn_cancelled_before_admission" {
                retireQueuedAdmission(admission)
                restoreRejectedQueuedPrompt(admission)
                model.error = ConversationError(kind: .host, message: "The queued prompt was not delivered. It remains in unsent prompts.")
            } else {
                unconfirmedQueuedTurnIDs.insert(turnID)
                model.error = ConversationError(kind: .host, message: "The queued prompt delivery is unconfirmed: \(error)")
            }
        } else if let prompt = admission.originalPrompt, ownsUnsentPrompt(prompt),
                  !model.editableQueuedPrompts.contains(where: { $0.id == prompt.id }) {
            model.editableQueuedPrompts.append(prompt)
        }
        recoverQueuedTurnIfIdle(sessionID: sessionID)
    }

    private func activateQueuedTurn(_ admission: QueuedTurnAdmission) async -> Bool {
        if let task = queuedActivationTask {
            if queuedActivationTurnID == admission.turnID, queuedActivationEpoch == admission.epoch {
                return await task.value
            }
            _ = await task.value
        }
        guard queuedAdmissionIsCurrent(admission), currentTurnId == nil else { return false }
        let attempt = UUID()
        queuedActivationTurnID = admission.turnID
        queuedActivationEpoch = admission.epoch
        queuedActivationAttempt = attempt
        let task = Task { @MainActor [self] in
            defer {
                if queuedActivationAttempt == attempt {
                    queuedActivationTask = nil
                    queuedActivationTurnID = nil
                    queuedActivationEpoch = nil
                    queuedActivationAttempt = nil
                }
            }
            return await performQueuedTurnActivation(admission)
        }
        queuedActivationTask = task
        return await task.value
    }

    private func performQueuedTurnActivation(_ admission: QueuedTurnAdmission) async -> Bool {
        guard queuedAdmissionIsCurrent(admission), currentTurnId == nil else { return false }
        let turnID = admission.turnID
        acceptedQueuedTurns.removeValue(forKey: turnID)
        removeQueuedEditor(turnID)
        unconfirmedQueuedTurnIDs.remove(turnID)
        let token = startTurnOwner(turnID)
        unownedExecutorObserved = false
        // The preceding terminal schedules the previous owner's clear. A
        // new begin must wait for that exact clear rather than overwrite it.
        let previousCleanup = durableCleanupTasks.filter { durableCheckpointOwners[$0.key] == admission.sessionID }
        for task in previousCleanup.values { await task.value }
        let queuedCleanup = queuedAdmissionRetirements.filter { $0.key.sessionID == admission.sessionID }
        for task in queuedCleanup.values { await task.value }
        guard activeConversationTurnToken == token, sessionEpoch == admission.epoch,
              canonicalSessionID(model.activeSessionId) == admission.sessionID,
              admission.engineIdentity == handle.map(ObjectIdentifier.init) else { return false }
        do {
            let existing = try await durableTurns?.state(sessionID: admission.sessionID)
            guard activeConversationTurnToken == token, sessionEpoch == admission.epoch,
                  admission.engineIdentity == handle.map(ObjectIdentifier.init) else { return false }
            if existing?.isActive != true || existing?.turnID != turnID {
                try await durableTurns?.begin(sessionID: admission.sessionID, turnID: turnID, workspace: model.workspaceState?.cwd)
            }
            guard activeConversationTurnToken == token, sessionEpoch == admission.epoch,
                  canonicalSessionID(model.activeSessionId) == admission.sessionID,
                  admission.engineIdentity == handle.map(ObjectIdentifier.init) else { return false }
            durableCheckpointOwners[turnID] = admission.sessionID
        } catch {
            // The host has already accepted this input. Keep its live output
            // and Stop owner, but do not claim that recovery was persisted.
            guard activeConversationTurnToken == token, sessionEpoch == admission.epoch,
                  canonicalSessionID(model.activeSessionId) == admission.sessionID,
                  admission.engineIdentity == handle.map(ObjectIdentifier.init) else { return false }
            durableUnconfirmedOwners.insert(admission.sessionID)
            if let saved = try? await durableTurns?.state(sessionID: admission.sessionID),
               saved.turnID == turnID, saved.isActive,
               sessionEpoch == admission.epoch, admission.engineIdentity == handle.map(ObjectIdentifier.init) {
                durableCheckpointOwners[turnID] = admission.sessionID
            }
            guard activeConversationTurnToken == token, sessionEpoch == admission.epoch,
                  admission.engineIdentity == handle.map(ObjectIdentifier.init) else { return false }
            model.error = ConversationError(kind: .host, message: "The queued conversation checkpoint could not be saved: \(error)")
        }
        guard activeConversationTurnToken == token, sessionEpoch == admission.epoch,
              canonicalSessionID(model.activeSessionId) == admission.sessionID,
              admission.engineIdentity == handle.map(ObjectIdentifier.init) else {
            clearDurableCheckpoint(turnID)
            return false
        }
        return true
    }

    /// SessionResumed enters this preparation before the callback FIFO can
    /// apply any queued executor's Running/output envelopes. Only IDs live in
    /// the client ledger; native checkpoints remain the prompt/image authority.
    private func prepareDurableSessionRecovery(sessionID: String) {
        guard let durableTurns else { return }
        let owner = canonicalSessionID(sessionID), epoch = sessionEpoch
        let attempt = UUID()
        queuedRestoreAttempt = attempt
        durableLookupPending = true
        queuedAdmissionRestoreTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == owner {
                    queuedAdmissionRestoreTask = nil
                    durableLookupPending = false
                }
            }
            do {
                guard let record = try await durableTurns.state(sessionID: owner) else {
                    guard sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == owner else { return }
                    preparedQueuedRestore = (attempt, owner, epoch, handle.map(ObjectIdentifier.init))
                    return
                }
                let ids = Array(Set(record.queuedTurnIDs + (record.isActive ? [record.turnID] : [])))
                let facts = try await queryTurnAdmissions(sessionID: owner, turnIDs: ids)
                try Task.checkCancellation()
                guard sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == owner else { return }
                let engineIdentity = handle.map(ObjectIdentifier.init)
                var queuedIDs = record.queuedTurnIDs
                if record.isActive, let current = facts?.first(where: { $0.turnId == record.turnID }) {
                    if current.queued || current.settled
                        || (current.admitted && current.recovery.map { $0.turnId != record.turnID } == true) {
                        try await durableTurns.deferActive(turnID: record.turnID, sessionID: owner)
                        guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity,
                              canonicalSessionID(model.activeSessionId) == owner else { return }
                        durableCheckpointOwners.removeValue(forKey: record.turnID)
                        queuedIDs.insert(record.turnID, at: 0)
                    } else if !current.admitted {
                        durableCheckpointOwners[record.turnID] = owner
                        clearDurableCheckpoint(record.turnID)
                        await durableCleanupTasks[record.turnID]?.value
                    }
                } else if !record.isActive {
                    // Confirm an earlier uncertain terminal handoff before a
                    // successor begin is allowed to replace the active ID.
                    durableCheckpointOwners[record.turnID] = owner
                    clearDurableCheckpoint(record.turnID)
                    await durableCleanupTasks[record.turnID]?.value
                }
                guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(model.activeSessionId) == owner else { return }
                for id in queuedIDs {
                    let admission = QueuedTurnAdmission(sessionID: owner, epoch: epoch,
                        engineIdentity: engineIdentity, turnID: id, originalPrompt: nil)
                    acceptedQueuedTurns[id] = admission
                    // An admitted successor can finish while this read is in
                    // flight. Retain its ID until the listener has drained
                    // Running/output/terminal callbacks after SessionResumed.
                    if let fact = facts?.first(where: { $0.turnId == id }), !fact.admitted {
                        retireQueuedAdmission(admission)
                    }
                }
                if record.isActive, facts?.first(where: { $0.turnId == record.turnID })?.admitted == true,
                   acceptedQueuedTurns[record.turnID] == nil {
                    // A state read and the later native slot read can straddle
                    // completion. Retain the exact known ID for its real FIFO
                    // prefix without treating stale Running as live proof.
                    acceptedQueuedTurns[record.turnID] = QueuedTurnAdmission(sessionID: owner, epoch: epoch,
                        engineIdentity: engineIdentity, turnID: record.turnID, originalPrompt: nil)
                }
                if let facts {
                    try await expandQueuedOwners(facts, sessionID: owner, epoch: epoch, engine: engineIdentity)
                    if let live = facts.first(where: { $0.executorActive && !$0.settled }),
                       let snapshot = live.recovery,
                       !facts.contains(where: { $0.admitted && $0.recovery.map { $0.turnId != snapshot.turnId } == true }) {
                        if record.isActive, record.turnID == snapshot.turnId,
                           acceptedQueuedTurns[snapshot.turnId] == nil {
                            acceptedQueuedTurns[snapshot.turnId] = QueuedTurnAdmission(sessionID: owner, epoch: epoch,
                                engineIdentity: engineIdentity, turnID: snapshot.turnId, originalPrompt: nil)
                        }
                        if let admission = acceptedQueuedTurns[snapshot.turnId], currentTurnId == nil {
                            let claimed = await activateQueuedTurn(admission)
                            guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity else { return }
                            if claimed { adoptVerifiedLiveExecutor(snapshot) }
                        }
                    }
                }
                let removals = queuedAdmissionRetirements.filter { $0.key.sessionID == owner }
                for task in removals.values { await task.value }
                try Task.checkCancellation()
                guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(model.activeSessionId) == owner else { return }
                preparedQueuedRestore = (attempt, owner, epoch, engineIdentity)
            } catch {
                guard sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == owner else { return }
                durableUnconfirmedOwners.insert(owner)
                model.error = ConversationError(kind: .host, message: "The queued conversation recovery record could not be verified: \(error)")
            }
        }
    }

    func waitForQueuedAdmissionRestore() async -> UUID? {
        let attempt = queuedRestoreAttempt
        await queuedAdmissionRestoreTask?.value
        return attempt
    }

    /// Called only after the SessionResumed suffix has drained. Live queued
    /// claims have already awaited their ledger begin inside the FIFO gate.
    func finishQueuedAdmissionRestore(_ attempt: UUID?) {
        guard let attempt, let prepared = preparedQueuedRestore, prepared.attempt == attempt,
              queuedRestoreAttempt == attempt else { return }
        preparedQueuedRestore = nil
        guard sessionEpoch == prepared.epoch,
              canonicalSessionID(model.activeSessionId) == prepared.sessionID,
              handle.map(ObjectIdentifier.init) == prepared.engine,
              currentTurnId == nil, !model.sessionTransitionPending else { return }
        reattachDurableTurnIfNeeded(sessionID: prepared.sessionID)
    }

    private func queuedRecoveryIDs(sessionID: String) async throws -> [UInt64] {
        let persisted = try await durableTurns?.queuedTurnIDs(sessionID: sessionID) ?? []
        let remaining = acceptedQueuedTurns.values.filter {
            $0.sessionID == sessionID && queuedAdmissionIsCurrent($0) && !persisted.contains($0.turnID)
        }.map(\.turnID).sorted()
        return persisted + remaining
    }

    private func recoverQueuedTurnIfIdle(sessionID: String) {
        let owner = canonicalSessionID(sessionID), epoch = sessionEpoch
        guard !isSideChat, currentTurnId == nil, !model.isCancelling,
              !model.sessionTransitionPending, queuedAdmissionRestoreTask == nil,
              queuedRecoveryTask == nil, durableRecoveryTask == nil,
              !queuedTurnClaimPending, model.withdrawingQueuedPrompt == nil,
              acceptedQueuedTurns.values.contains(where: { $0.sessionID == owner }),
              !acceptedQueuedTurns.values.contains(where: { $0.sessionID == owner && queuedSubmissionsInFlight.contains($0.turnID) }) else { return }
        queuedRecoveryTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if sessionEpoch == epoch { queuedRecoveryTask = nil } }
            do {
                let ids = try await queuedRecoveryIDs(sessionID: owner)
                guard var facts = try await queryTurnAdmissions(sessionID: owner, turnIDs: ids) else { return }
                try Task.checkCancellation()
                guard sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == owner,
                      currentTurnId == nil, !model.sessionTransitionPending else { return }
                let engineIdentity = handle.map(ObjectIdentifier.init)
                try await expandQueuedOwners(facts, sessionID: owner, epoch: epoch, engine: engineIdentity)
                let expandedIDs = try await queuedRecoveryIDs(sessionID: owner)
                if expandedIDs != ids {
                    guard let expanded = try await queryTurnAdmissions(sessionID: owner, turnIDs: expandedIDs) else { return }
                    facts = expanded
                }
                guard sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(model.activeSessionId) == owner, currentTurnId == nil else { return }
                for fact in facts where fact.settled || !fact.admitted {
                    if let admission = acceptedQueuedTurns[fact.turnId], queuedAdmissionIsCurrent(admission),
                       !queuedSubmissionsInFlight.contains(fact.turnId), model.withdrawingQueuedPrompt != fact.turnId {
                        retireQueuedAdmission(admission)
                        if !fact.admitted { restoreRejectedQueuedPrompt(admission) }
                    }
                }
                let removals = queuedAdmissionRetirements.filter { $0.key.sessionID == owner }
                for task in removals.values { await task.value }
                guard sessionEpoch == epoch, currentTurnId == nil,
                      handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(model.activeSessionId) == owner,
                      !model.sessionTransitionPending else { return }
                // A previously claimed cold executor blocks the native queue
                // barrier. Restore that exact persisted ID before ordinary
                // private pending inputs, even if those were admitted earlier.
                if let fact = facts.first(where: { $0.admitted && !$0.settled && !$0.queued
                    && ($0.recovery == nil || $0.recovery?.turnId == $0.turnId)
                    && acceptedQueuedTurns[$0.turnId] != nil }),
                   let admission = acceptedQueuedTurns[fact.turnId], queuedAdmissionIsCurrent(admission) {
                    queuedTurnClaimPending = true
                    let claimed = await activateQueuedTurn(admission)
                    queuedTurnClaimPending = false
                    if claimed, sessionEpoch == epoch, handle.map(ObjectIdentifier.init) == engineIdentity,
                       canonicalSessionID(model.activeSessionId) == owner {
                        if fact.executorActive, let snapshot = fact.recovery, snapshot.turnId == fact.turnId {
                            adoptVerifiedLiveExecutor(snapshot)
                        } else {
                            reattachDurableTurnIfNeeded(sessionID: owner, expectedTurnID: fact.turnId)
                        }
                    }
                } else if let pending = facts.first(where: { $0.admitted && !$0.settled && $0.queued
                    && acceptedQueuedTurns[$0.turnId] != nil }) {
                    // Rebuild a marker after uncertain native publication; the
                    // existing native ID makes this idempotent, never a resend.
                    try await submitCommand(.resumeTurn(turnId: pending.turnId), expectedSessionEpoch: epoch)
                }
            } catch {
                if sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == owner {
                    model.error = ConversationError(kind: .host, message: "The queued conversation delivery could not be repaired: \(error)")
                }
            }
        }
    }

    private func adoptVerifiedLiveExecutor(_ snapshot: TurnRecoverySnapshotDto) {
        guard currentTurnId == snapshot.turnId,
              canonicalSessionID(snapshot.sessionId) == canonicalSessionID(model.activeSessionId),
              !Self.isTerminalRecoveryState(snapshot.state) else { return }
        replayingTurnID = nil
        retainedReplayCursor = nil
        durableRecoveryPhase = nil
        executorOwnedTurnID = snapshot.turnId
        unresolvedRecoveryTurnID = snapshot.state == .waitingForUser ? snapshot.turnId : nil
        needsDurableForegroundRecoveryTurnID = nil
        model.hasUnresolvedTurnRecovery = unresolvedRecoveryTurnID != nil
        model.hasInactiveDurableRecovery = false
        model.streaming = true
        unownedExecutorObserved = false
    }

    func makeSideChat(requestID: String) async throws -> EngineConversationSource {
        guard isAvailableForPrompts else { throw LocalAppServiceFailure("AUTHORING_PENDING", "The app authoring binding is not ready.") }
        let sharedHandle = try await ensureHandle()
        let parentEpoch = sessionEpoch
        let parentState = await sharedHandle.workspaceState()
        let parentID = canonicalSessionID(parentState.sessionId)
        guard !parentID.isEmpty, sessionEpoch == parentEpoch, !model.sessionTransitionPending,
              self.handle === sharedHandle,
              model.activeSessionId.isEmpty || canonicalSessionID(model.activeSessionId) == parentID else {
            throw SessionHost.OwnershipError.conflictingOwner
        }
        let child = EngineConversationSource(
            config: config,
            mediaHostComposition: mediaHostComposition,
            memoryOnly: true,
        )
        child.model.providerConfigured = model.providerConfigured
        child.handle = sharedHandle
        child.sideParentSessionID = parentID
        child.sideParentSessionEpoch = parentEpoch
        let listener = EngineListener(source: child)
        let sink = EnginePermissionSink(listener: listener)
        child.listener = listener
        child.permissionSink = sink
        let info = try await createIosSideChat(
            engine: sharedHandle, requestId: requestID, initialInput: nil, listener: listener, permissions: sink)
        child.sideID = info.sideId
        listener.finishBootstrap()
        await listener.waitUntilIdle()
        try? await child.submitCommand(.listModels)
        try? await child.submitCommand(.getConversationControls)
        try? await child.submitCommand(.refreshListings(which: [.slashCommands]))
        return child
    }

    func endSideChat() async throws {
        guard let sideID, let handle else { return }
        sideClosing = true
        try await handle.endSideChat(sideId: sideID)
        clearEndedSideChat()
    }

    func clearEndedSideChat() {
        sideEnded = true
        invalidateTurnContext()
        model.streaming = false
        model.isCancelling = false
        model.pendingPermissions.removeAll()
        model.pendingQuestions.removeAll()
        model.messages.removeAll()
        model.items.removeAll()
        model.messageDetails.removeAll()
        model.expandedToolCalls.removeAll()
        model.clearAgentState()
        model.planTasks.removeAll()
        model.error = nil
        model.notice = nil
        model.statusLine = nil
        model.controlsError = nil
        model.fastModeError = nil
        model.compactionStatus = nil
        model.turnCompletion = nil
        model.visualizationChip = nil
        model.visualizationFollowup = nil
        pendingSideInput = nil
        failedSideInput = nil
        unconfirmedSideInputs.removeAll()
        onSideSubmissionFailure = nil
    }

    /// The side manager has already ended this side. Copy any in-flight
    /// inputs as delivery-unknown before invalidating callbacks, then drop
    /// every source-owned reference to the shared parent engine. The archive
    /// remains value-only even if a separate in-flight FFI future is draining.
    func detachExpiredSideChat() -> (parentID: String?, parentEpoch: UInt64?, sideEpoch: UInt64, outstanding: [ExpiredSideChatInput]) {
        guard isSideChat else { return (nil, nil, sessionEpoch, []) }
        let parentID = sideParentSessionID
        let parentEpoch = sideParentSessionEpoch
        let sideEpoch = sessionEpoch
        archivedSideEpoch = sideEpoch
        var outstanding = unconfirmedSideInputs.map { input in
            ExpiredSideChatInput(parentSessionID: parentID, sideID: sideID, sideOwnerEpoch: sideEpoch,
                text: input.text, sourceCodeUnits: input.sourceCodeUnits,
                images: input.images, visualizationContext: input.visualizationContext)
        }
        outstanding += originalPrompts.filter { !acceptedSidePrompts.contains($0.key) }.map { element in
            let original = element.value
            return ExpiredSideChatInput(parentSessionID: original.item.sessionID, sideID: original.item.sideID,
                sideOwnerEpoch: original.item.ownerEpoch,
                text: original.item.text, sourceCodeUnits: original.item.sourceCodeUnits,
                images: original.item.images, visualizationContext: original.item.visualizationContext)
        }
        if originalPrompts.isEmpty, let pendingSideInput {
            outstanding.append(ExpiredSideChatInput(parentSessionID: parentID, sideID: sideID, sideOwnerEpoch: sideEpoch,
                text: pendingSideInput.text, sourceCodeUnits: pendingSideInput.sourceCodeUnits,
                images: pendingSideInput.images, visualizationContext: pendingSideInput.visualizationContext))
        }
        if let failedSideInput {
            outstanding.append(ExpiredSideChatInput(parentSessionID: parentID, sideID: sideID, sideOwnerEpoch: sideEpoch,
                text: failedSideInput.text, sourceCodeUnits: failedSideInput.sourceCodeUnits,
                images: failedSideInput.images, visualizationContext: failedSideInput.visualizationContext))
        }
        sideEnded = true
        audioContextGeneration &+= 1
        audioContextTask?.cancel()
        audioContextTask = nil
        handleBuildAttemptID &+= 1
        handleBuildTask?.cancel()
        handleBuildTask = nil
        listener?.detachSource()
        listener = nil
        permissionSink = nil
        handle = nil
        failedNativeHandle = nil
        mediaHostSessionEngine = nil
        mediaHostSessionBinding = nil
        originalPrompts.removeAll()
        cancelledBeforeAdmission.removeAll()
        acceptedSidePrompts.removeAll()
        rejectedPromptRestorers.removeAll()
        model.unsentPrompts.removeAll()
        clearEndedSideChat()
        return (parentID, parentEpoch, sideEpoch, outstanding)
    }

    func runLocalBotTurn(model: String, role: String, prompt: String) async throws -> String {
        struct Reply: Decodable { let text: String }
        let route = sharingRoute(modelID: model)
        guard !isSideChat, isAvailableForPrompts, let engine = handle,
              await SafetyConsent.shared.request(route), handle === engine, SafetyConsent.shared.permits(route)
        else { throw CancellationError() }
        try Task.checkCancellation()
        let raw = try await runHostedBotTurn(engine: engine, model: model, instructions: role,
                                             prompt: prompt, offersJson: "[]")
        try Task.checkCancellation()
        guard handle === engine, !isRetiredForReconnect, SafetyConsent.shared.permits(route) else { throw CancellationError() }
        return try JSONDecoder().decode(Reply.self, from: Data(raw.utf8)).text
    }

    func canRunHostedBot(model: String) -> Bool {
        // A text-only background grant is scoped separately from interactive Chat.
        let route = AISharingRoute(model: model, profiles: config.providerProfilesJson,
                                   routing: config.providerRoutingJson, vision: false, apiBase: config.apiBase, scheduled: true)
        return !isSideChat && isAvailableForPrompts && handle != nil &&
            ProviderRepository.shared.pickerModels([model]).eligible.contains(model) &&
            route == PersonalBotTeamBindings.route(model: model) && SafetyConsent.shared.permits(route)
    }

    func runHostedBot(model: String, instructions: String, prompt: String, offersJSON: String) async throws -> String {
        try Task.checkCancellation()
        guard canRunHostedBot(model: model), let engine = handle else { throw CancellationError() }
        let result = try await MobileTeamBotBackgroundEngine.turn(
            engine: engine, model: model, role: instructions, prompt: prompt, offers: offersJSON
        )
        try Task.checkCancellation()
        guard handle === engine, canRunHostedBot(model: model) else { throw CancellationError() }
        return result
    }

    private func sharingRoute(modelID: String? = nil) -> AISharingRoute {
        AISharingRoute(model: modelID ?? (model.activeModelId.isEmpty ? config.model : model.activeModelId),
                       profiles: config.providerProfilesJson, routing: config.providerRoutingJson,
                       vision: config.visionDelegationEnabled, apiBase: config.apiBase)
    }

    private func submitCommand(_ command: ClientCommand, expectedSessionEpoch: UInt64? = nil,
                               followUp: (owner: UInt64, priority: String)? = nil,
                               beforePromptDispatch: (() -> Bool)? = nil) async throws {
        try Task.checkCancellation()
        let ownsTurnAdmission: Bool
        switch command {
        case .sendPrompt, .sendAudioPrompt, .runSlashCommand, .startRealtimeAudio, .realtimeAudioInput, .taskMessage, .forceCompact,
             .prepareSessionHandoff, .retrySessionHandoff:
            guard isAvailableForPrompts else { throw LocalAppServiceFailure("AUTHORING_PENDING", "The app authoring binding is not ready.") }
            ownsTurnAdmission = true
        case .newSession, .resumeSession, .clearSession:
            guard authoringOwner == nil, !model.authoringBindingPending, !authoringMountAuthorizationPending,
                  authoringWorkspaceValidation == nil else {
                throw LocalAppServiceFailure("AUTHORING_CHANGED", "Open another conversation to change the authoring owner.")
            }
            ownsTurnAdmission = false
        default: ownsTurnAdmission = false
        }
        if ownsTurnAdmission { ownerCommandsInFlight += 1 }
        defer { if ownsTurnAdmission { ownerCommandsInFlight -= 1 } }
        if let expectedSessionEpoch, sessionEpoch != expectedSessionEpoch { throw CancellationError() }
        if let testCommandSubmitter {
            #if DEBUG
            if beforePromptDispatch != nil { await promptDispatchBarrierForTesting?() }
            #endif
            guard beforePromptDispatch?() ?? true else { throw CancellationError() }
            try await testCommandSubmitter(command)
            return
        }
        let handle = try await ensureHandle()
        try Task.checkCancellation()
        if let expectedSessionEpoch, sessionEpoch != expectedSessionEpoch { throw CancellationError() }
        if case .recordPromptSuggestionSubmission = command,
           !SafetyConsent.shared.permits(sharingRoute()) || isRetiredForReconnect || model.sessionTransitionPending { return }
        if sideID != nil, sideEnded { throw CancellationError() }
        let needsConsent: Bool
        switch command {
        case .answerAskUserQuestion, .resumeTurn: needsConsent = true
        case .approvePermission(_, let response): needsConsent = response != .deny
        default: needsConsent = ownsTurnAdmission
        }
        if needsConsent {
            let epoch = sessionEpoch
            let route = sharingRoute()
            guard await SafetyConsent.shared.request(route), epoch == sessionEpoch,
                  !isRetiredForReconnect, !sideEnded, route == sharingRoute(),
                  SafetyConsent.shared.permits(route) else { throw CancellationError() }
            try Task.checkCancellation()
        }
        #if DEBUG
        if beforePromptDispatch != nil { await promptDispatchBarrierForTesting?() }
        #endif
        guard beforePromptDispatch?() ?? true else { throw CancellationError() }
        do {
            if let sideID {
                try await handle.submitSideChat(sideId: sideID, command: command)
            } else if let followUp {
                try await handle.submitFollowUp(command: command, ownerTurnId: followUp.owner, priority: followUp.priority)
            } else {
                try await handle.submit(command: command)
            }
        } catch {
            if isSideChat {
                Self.turnLog.error("side command submission failed")
            } else {
                // Commands may carry API keys or other settings secrets.
                // Log the failure category without serializing their payload.
                let errorType = String(reflecting: type(of: error))
                Self.turnLog.error(
                    "submit command failed errorType=\(errorType, privacy: .public)"
                )
            }
            throw error
        }
    }

    private func confirmBypassPermissionsForCurrentSession() async throws {
        if isSideChat { return }
        if let testBypassPermissionsConfirmer {
            try await testBypassPermissionsConfirmer()
            return
        }
        let handle = try await ensureHandle()
        try await handle.confirmBypassPermissions()
    }

    private func operationForCancelling(turnId: UInt64) -> CancellationOperation {
        if let operation = cancellationOperation, operation.turnId == turnId {
            return operation
        }
        promptAdmissionGeneration = UUID()
        let operationID = nextCancellationOperationID
        nextCancellationOperationID &+= 1
        let epoch = activeTurnEpoch ?? sessionEpoch
        // All callers share submission, acknowledgement and cleanup. If each
        // waited independently, the first could consume the terminal event
        // before the latest session switch observed it.
        let task = Task { @MainActor [weak self] in
            guard let self, let operation = self.cancellationOperation,
                  operation.id == operationID else { throw CancellationError() }
            do {
                try await self.submitCommand(.cancel(turnId: turnId))
                #if DEBUG
                self.cancelSubmissionObserverForTesting?(turnId)
                #endif
                // Cancel submission alone does not prove release of the turn.
                await self.listener?.waitUntilIdle()
                let acknowledgement = try await self.waitForCancellationAcknowledgement(operation)
                self.finishCancellation(operation, error: nil, acknowledgement: acknowledgement)
            } catch {
                self.finishCancellation(operation, error: error)
                throw error
            }
        }
        let operation = CancellationOperation(
            id: operationID,
            turnId: turnId,
            epoch: epoch,
            sessionID: durableCheckpointOwners[turnId] ?? canonicalSessionID(model.activeSessionId),
            engineIdentity: handle.map(ObjectIdentifier.init),
            task: task
        )
        cancellationOperation = operation
        return operation
    }

    private func finishCancellation(
        _ operation: CancellationOperation,
        error: Error?,
        acknowledgement: CancellationAcknowledgement? = nil
    ) {
        guard cancellationOperation?.id == operation.id else { return }
        cancellationOperation = nil
        terminalRecoveryStates.removeValue(forKey: operation.turnId)

        let stillOwnsVisibleTurn = currentTurnId == operation.turnId
            && activeTurnEpoch == operation.epoch
            && operation.epoch == sessionEpoch
            && (model.activeSessionId.isEmpty || operation.sessionID.isEmpty ||
                canonicalSessionID(model.activeSessionId) == operation.sessionID)
        if stillOwnsVisibleTurn || (currentTurnId == nil && operation.epoch == sessionEpoch) {
            model.isCancelling = false
        }

        if let error {
            if stillOwnsVisibleTurn {
                // Delivery failed before the engine confirmed release. Keep
                // the original turn live so Stop can be retried safely.
                if !model.hasInactiveDurableRecovery {
                    model.streaming = true
                }
                model.statusLine = nil
                model.error = ConversationError(kind: .host, message: String(localized: "chat_cancel_failed \(error)"))
            } else if currentTurnId == nil, operation.epoch == sessionEpoch,
                      model.statusLine == String(localized: "chat_stopping") {
                model.statusLine = nil
            }
            Self.turnLog.error(
                "cancel failed turn=\(operation.turnId, privacy: .public) error=\(String(describing: error), privacy: .private(mask: .hash))"
            )
            return
        }

        if stillOwnsVisibleTurn {
            if acknowledgement == .notAdmitted {
                settlePromptRejectedBeforeAdmission(ConversationTurnToken(
                    clientTurnId: operation.turnId, sessionEpoch: operation.epoch))
            }
            clearDurableCheckpoint(operation.turnId)
            if unresolvedRecoveryTurnID == operation.turnId {
                unresolvedRecoveryTurnID = nil
                needsDurableForegroundRecoveryTurnID = nil
                reattachedTurnIDs.remove(operation.turnId)
                model.hasInactiveDurableRecovery = false
            }
            // The host only returns after all event producers have joined and
            // the single-turn slot is released. This is also a fallback for a
            // transport that failed to deliver its terminal event.
            model.streaming = false
            model.statusLine = nil
            model.notice = .cancelled
            finishActiveRun(.cancelled)
            publishActiveTurnCompletion(.cancelled)
            clearTurnPointers(keepEpoch: false)
        } else if currentTurnId == nil, operation.epoch == sessionEpoch,
                  model.statusLine == String(localized: "chat_stopping") {
            model.statusLine = nil
        }
        requestSessionCatalogRefreshAfterSettledTurn()
        Self.turnLog.debug(
            "cancel returned turn=\(operation.turnId, privacy: .public)"
        )
        recoverQueuedTurnIfIdle(sessionID: operation.sessionID)
    }

    /// Fence this owner before the first suspension; a failed clear keeps the
    /// durable evidence and can be retried without affecting another owner.
    private func clearDurableCheckpoint(_ turnID: UInt64) {
        guard let durableTurns, let owner = durableCheckpointOwners[turnID],
              durableCleanupPending[owner]?.contains(turnID) != true else { return }
        durableCleanupPending[owner, default: []].insert(turnID)
        let queuedCleanup = queuedAdmissionRetirements.filter { $0.key.sessionID == owner }
        let cleanup = Task { @MainActor [self] in
            for task in queuedCleanup.values { await task.value }
            do {
                try await durableTurns.clear(turnID: turnID, sessionID: owner)
                durableCheckpointOwners.removeValue(forKey: turnID)
                durableCleanupFailures.removeValue(forKey: owner)
                durableUnconfirmedOwners.remove(owner)
            } catch {
                let message = "The conversation checkpoint could not be cleared. Retry before sending: \(error)"
                durableCleanupFailures[owner] = message
                if model.activeSessionId.isEmpty || canonicalSessionID(model.activeSessionId) == owner {
                    model.error = ConversationError(kind: .host, message: message)
                }
            }
            durableCleanupPending[owner]?.remove(turnID)
            if durableCleanupPending[owner]?.isEmpty == true { durableCleanupPending.removeValue(forKey: owner) }
            durableCleanupTasks.removeValue(forKey: turnID)
            recoverQueuedTurnIfIdle(sessionID: owner)
        }
        durableCleanupTasks[turnID] = cleanup
    }

    private func durableOwnerIsBlocked(_ owner: String) -> Bool {
        guard !owner.isEmpty else { return false }
        let failedQueued = queuedAdmissionRetirementFailures.filter { $0.sessionID == owner }
        for key in failedQueued { retireQueuedID(key.turnID, sessionID: owner) }
        if queuedAdmissionRetirements.keys.contains(where: { $0.sessionID == owner })
            || !failedQueued.isEmpty {
            model.error = ConversationError(kind: .host, message: "The previous queued checkpoint is still being retired.")
            return true
        }
        if acceptedQueuedTurns.values.contains(where: { $0.sessionID == owner && unconfirmedQueuedTurnIDs.contains($0.turnID) }) {
            model.error = ConversationError(kind: .host, message: "The queued prompt delivery is unconfirmed. Reopen the conversation to recover it.")
            return true
        }
        if durableUnconfirmedOwners.contains(owner) {
            model.error = ConversationError(kind: .host, message: "The previous prompt delivery is unconfirmed. Reopen the conversation to recover it.")
            return true
        }
        guard durableCleanupPending[owner]?.isEmpty == false || durableCleanupFailures[owner] != nil else { return false }
        if durableCleanupPending[owner]?.isEmpty != false,
           let turnID = durableCheckpointOwners.first(where: { $0.value == owner })?.key {
            clearDurableCheckpoint(turnID)
        }
        model.error = ConversationError(kind: .host, message: durableCleanupFailures[owner] ?? "The previous conversation checkpoint is still being cleared.")
        return true
    }

    private func startPrompt(_ prompt: TurnPrompt) -> ConversationTurnToken {
        startTurnOwner(prompt.turnId)
    }

    private func startTurnOwner(_ turnID: UInt64) -> ConversationTurnToken {
        unownedExecutorObserved = false
        model.notice = nil
        model.streaming = true
        model.hasInactiveDurableRecovery = false
        model.hasUnresolvedTurnRecovery = false
        model.isCancelling = false
        model.slashCommandPending = false
        model.compactionStatus = nil
        model.turnCompletion = nil
        turnSpeechSequence = 0
        model.statusLine = nil
        streamingIndex = nil
        streamingItemIndex = nil
        currentResponseMessageIDs = []
        replayProjectionState = nil
        currentTurnId = turnID
        executorOwnedTurnID = turnID
        activeTurnEpoch = sessionEpoch
        let token = ConversationTurnToken(
            clientTurnId: turnID,
            sessionEpoch: sessionEpoch
        )
        model.activeTurnToken = token
        Self.turnLog.debug(
            "prompt submit turn=\(turnID, privacy: .public) epoch=\(self.sessionEpoch, privacy: .public)"
        )

        return token
    }

    /// The view registers against the original owner's captured bindings.
    /// The rejection can settle before the view resumes from send(), so also
    /// try a queued item without replacing any intervening edit.
    func registerRejectedPromptRestorer(
        for token: ConversationTurnToken, restore: @escaping (ConversationUnsentPrompt) -> Bool
    ) {
        if let index = model.unsentPrompts.firstIndex(where: { $0.token == token }) {
            let item = model.unsentPrompts[index]
            if item.mayRestoreCapturedDraft, ownsUnsentPrompt(item), restore(item) {
                model.unsentPrompts.removeAll { $0.id == item.id }
            }
        } else if originalPrompts[token] != nil {
            rejectedPromptRestorers[token] = restore
        }
    }

    func removeUnsentPrompt(_ id: UUID) {
        model.unsentPrompts.removeAll { $0.id == id }
    }

    func ownsUnsentPrompt(_ prompt: ConversationUnsentPrompt) -> Bool {
        guard prompt.ownerEpoch == sessionEpoch else { return false }
        if let ownerSide = prompt.sideID {
            return sideID == ownerSide && sideParentSessionID == prompt.sessionID
        }
        return !isSideChat && !prompt.sessionID.isEmpty &&
            canonicalSessionID(model.activeSessionId) == prompt.sessionID
    }

    /// Called only by SessionHost after it verifies the same session, scope,
    /// transcript and workspace on both sides of a drained replacement.
    func adoptUnsentPromptsFromVerifiedOwner(_ prompts: [ConversationUnsentPrompt]) {
        model.unsentPrompts = prompts.map { $0.rebound(toOwnerEpoch: sessionEpoch) }
    }

    func ownsExpiredSideArchive(_ archive: ExpiredSideChatArchive) -> Bool {
        archive.parentOwnerEpoch == sessionEpoch && archive.parentSessionID != nil &&
            archive.parentSessionID == canonicalSessionID(model.activeSessionId) &&
            archive.rejected.allSatisfy({ $0.sessionID == archive.parentSessionID && $0.sideID == archive.id &&
                $0.ownerEpoch == archive.sideOwnerEpoch }) &&
            archive.outstanding.allSatisfy({ $0.parentSessionID == archive.parentSessionID && $0.sideID == archive.id &&
                $0.sideOwnerEpoch == archive.sideOwnerEpoch })
    }

    func adoptExpiredSideArchivesFromVerifiedOwner(_ archives: [ExpiredSideChatArchive], selectedID: String?) {
        sideChats.adoptExpiredArchives(archives.map { $0.rebound(toParentEpoch: sessionEpoch) }, selectedID: selectedID)
    }

    private func settlePromptRejectedBeforeAdmission(_ token: ConversationTurnToken) {
        guard let original = originalPrompts.removeValue(forKey: token) else { return }
        cancelledBeforeAdmission.remove(token)
        acceptedSidePrompts.remove(token)
        if original.sideID != nil { pendingSideInput = nil }
        if let row = pendingUserRowsByToken.removeValue(forKey: "client-turn:\(token.clientTurnId)") {
            removeMessage(id: row)
        }
        let restore = rejectedPromptRestorers.removeValue(forKey: token)
        let restored = original.item.mayRestoreCapturedDraft && ownsUnsentPrompt(original.item) && (restore?(original.item) ?? false)
        if !restored { model.unsentPrompts.append(original.item) }
    }

    /// Do not report an admitted send to the composer until this owner has
    /// passed its last main-actor gate immediately before the FFI handoff.
    /// A Stop that wins while handle or checkpoint work is suspended leaves
    /// the captured draft untouched. Once handed off, failure is ambiguous
    /// and follows the existing native recovery path rather than being resent.
    private func dispatchPrompt(
        _ command: ClientCommand,
        epoch: UInt64,
        generation: UUID,
        followUp: (owner: UInt64, priority: String)? = nil,
        admit: @escaping () -> ConversationTurnToken?,
        onSuccess: @escaping (ConversationTurnToken) -> Void = { _ in },
        onFailure: @escaping (ConversationTurnToken, Error) -> Void
    ) async -> ConversationTurnToken? {
        await withCheckedContinuation { continuation in
            Task { @MainActor [self] in
                var admittedToken: ConversationTurnToken?
                do {
                    try await submitCommand(command, expectedSessionEpoch: epoch, followUp: followUp) {
                        guard !Task.isCancelled, generation == promptAdmissionGeneration,
                              epoch == sessionEpoch, !model.isCancelling,
                              !isRetiredForReconnect, !sessionOwnerRejected, isAvailableForPrompts,
                              !model.sessionTransitionPending, !sideEnded, !sideClosing,
                              let token = admit() else { return false }
                        admittedToken = token
                        if let turnID = submissionID(command) {
                            nativeSubmissionsInFlight.insert(NativeSubmissionKey(turnID: turnID, epoch: epoch))
                        }
                        continuation.resume(returning: token)
                        return true
                    }
                    nativeSubmissionFinished(command, epoch: epoch)
                    if let token = admittedToken { onSuccess(token) }
                } catch {
                    nativeSubmissionFinished(command, epoch: epoch)
                    if let token = admittedToken {
                        onFailure(token, error)
                        #if DEBUG
                        promptFailureHandledForTesting?(token)
                        #endif
                    } else {
                        if epoch == sessionEpoch, generation == promptAdmissionGeneration,
                           !(error is CancellationError) {
                            model.error = ConversationError(kind: .host, message: "\(error)")
                        }
                        continuation.resume(returning: nil)
                    }
                }
            }
        }
    }

    private static func isCompactSlash(_ raw: String) -> Bool {
        raw.split(whereSeparator: { $0.isWhitespace }).first?
            .lowercased() == "/compact"
    }

    private func startSlashCommand(
        raw: ClientTextDto,
        displayRaw: String,
        images: [ImageRefDto],
        turnId: UInt64
    ) -> ConversationTurnToken {
        model.notice = nil
        model.commandResult = nil
        model.streaming = false
        model.isCancelling = false
        model.slashCommandPending = true
        model.compactionStatus = Self.isCompactSlash(displayRaw)
            ? .queued
            : nil
        model.turnCompletion = nil
        turnSpeechSequence = 0
        model.statusLine = nil
        streamingIndex = nil
        streamingItemIndex = nil
        currentResponseMessageIDs = []
        replayProjectionState = nil
        currentTurnId = turnId
        activeTurnEpoch = sessionEpoch
        pendingSlashRaw = displayRaw
        let token = ConversationTurnToken(clientTurnId: turnId, sessionEpoch: sessionEpoch)
        model.activeTurnToken = token

        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.submitCommand(.runSlashCommand(raw: raw, images: images, turnId: turnId))
            } catch {
                guard self.activeConversationTurnToken == token else { return }
                self.retainPendingSideInputAsUnconfirmed()
                self.fail(.host, "\(error)")
            }
        }
        return token
    }

    private func requestSessionCatalogRefreshAfterSettledTurn() {
        guard
            !model.streaming,
            !model.isCancelling,
            !model.isNew,
            !model.activeSessionId.isEmpty,
            !model.sessionTransitionPending
        else { return }
        model.sessionRefreshRevision &+= 1
    }

    @discardableResult
    func send(_ text: String) async -> ConversationTurnToken? {
        await send(text, sourceCodeUnits: nil, images: [], selectedSlashCommand: nil)
    }

    @discardableResult
    func send(_ text: String, images: [ImageRefDto]) async -> ConversationTurnToken? {
        await send(text, sourceCodeUnits: nil, images: images, selectedSlashCommand: nil)
    }

    @discardableResult
    func send(
        _ text: String,
        sourceCodeUnits: [UInt16]?,
        images: [ImageRefDto],
        selectedSlashCommand: ConversationSlashCommand?
    ) async -> ConversationTurnToken? {
        await sendInternal(text, sourceCodeUnits: sourceCodeUnits, images: images,
                           selectedSlashCommand: selectedSlashCommand, recording: nil)
    }

    /// One reviewed recording, one fresh provider connection, no microphone or Agent history.
    func isCurrentVoiceTarget(_ binding: AudioPromptBinding, _ target: NativeVoiceTarget) -> Bool {
        guard IOSAudioProviderService.shared.acceptsScope(target.accountScope, profile: target.profile) else { return false }
        if target.question == nil { return NativeVoiceTarget.current == target }
        return target.accountScope == binding.pin && target.profile == binding.profileId && model.activeModelId.split(separator: "/").last.map(String.init) == target.model
    }

    func nativeVoiceReply(binding: AudioPromptBinding, target: NativeVoiceTarget, wave: Data) async throws -> (pcm: Data, scope: String?) {
        let route = sharingRoute(modelID: target.profile + "/" + target.model)
        guard await SafetyConsent.shared.request(route) else { throw CancellationError() }
        guard let handle, AudioPromptDraft.valid(wave), await recordingBinding() == binding,
              SafetyConsent.shared.permits(route),
              isCurrentVoiceTarget(binding, target) else { throw AudioServiceFailure.unavailable }
        let op = UUID().uuidString.lowercased()
        var request: [String: Any] = [
            "kind": "realtime", "operationId": op, "interaction": target.question == nil ? "isolated" : "chat_voice", "timeoutMs": 120000, "maxPayloadBytes": 8388608,
            "cloud": ["binding": "explicit_profile", "profileId": target.profile, "modelId": target.model, "workspaceId": target.workspaceId as Any? ?? NSNull()],
            "session": ["sessionId": binding.sessionId, "profileId": target.profile, "accountScope": "unbound"]
        ]
        if let scope = target.accountScope {
            if target.profile.hasPrefix("account.") {
                request["expectedAccountScope"] = scope
            } else {
                request["cloud"] = ["binding": "follow_session", "modelId": target.model]
                request["session"] = ["sessionId": binding.sessionId, "profileId": target.profile, "accountScope": scope]
            }
        }
        if let question = target.question { request["question"] = question }
        if let voice = target.voice { request["voice"] = voice }
        let json = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        let listener = IOSRealtimeAudioListenerAdapter()
        let host = buildIosSessionAudioProviderHost(engine: handle)
        let socket: IosRealtimeAudioSession
        do {
            socket = try await startIosRealtimeAudio(engine: handle, providerHost: host, requestJson: json, listener: listener)
        } catch let MobileEngineError.Internal(payload) {
            throw IOSAudioProviderService.realtimeFailure(payload, request: json)
        }
        let timeout = Task {
            do { try await Task.sleep(for: .seconds(120)) } catch { return }
            listener.finish()
        }
        defer { timeout.cancel(); listener.finish() }
        do {
            var pcm = Data()
            var sent = false
            var selectedScope: String?
            func validateSelection() async throws {
                guard await recordingBinding() == binding, isCurrentVoiceTarget(binding, target),
                      IOSAudioProviderService.shared.acceptsScope(selectedScope, profile: target.profile) else {
                    throw CancellationError()
                }
                try Task.checkCancellation()
            }
            for try await raw in listener.events {
                try Task.checkCancellation()
                guard let event = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
                      event["sessionId"] as? String == binding.sessionId, event["operationId"] as? String == op
                else { throw AudioServiceFailure.invalidRequest }
                switch event["type"] as? String {
                case "session_ready":
                    guard !sent, event["isolated"] as? Bool == true, event["requestedProfileId"] as? String == target.profile,
                          event["model"] as? String == target.model, let format = event["inputFormat"] as? [String: Any],
                          let rate = format["sampleRateHz"] as? Int, await recordingBinding() == binding,
                          isCurrentVoiceTarget(binding, target) else { throw AudioServiceFailure.unavailable }
                    selectedScope = event["accountScope"] as? String
                    guard let selectedScope, !selectedScope.isEmpty,
                          target.accountScope == nil || selectedScope == target.accountScope else { throw CancellationError() }
                    let input = try NativeVoiceTarget.input(wave, rate: rate)
                    for offset in stride(from: 0, to: input.count, by: rate * 2) {
                        try await validateSelection()
                        try await socket.sendAudio(pcm: input.subdata(in: offset..<min(input.count, offset + rate * 2)))
                    }
                    try await validateSelection()
                    try await socket.commitInput()
                    sent = true
                case "audio_delta":
                    guard sent, event["sampleRateHz"] as? Int == 24000, event["channels"] as? Int == 1,
                          event["encoding"] as? String == "pcm16", let base64 = event["audioBase64"] as? String,
                          let chunk = Data(base64Encoded: base64), !chunk.isEmpty, chunk.count.isMultiple(of: 2),
                          chunk.count + pcm.count <= 8388608 else { throw AudioServiceFailure.invalidRequest }
                    pcm.append(chunk)
                case "agent_turn_completed":
                    guard sent, !pcm.isEmpty else { throw AudioServiceFailure.unavailable }
                    try await validateSelection()
                    await socket.abort()
                    return (pcm, selectedScope)
                case "error":
                    try await validateSelection()
                    if event["kind"] as? String == "cancelled" { throw AudioServiceFailure.cancelled }
                    if let issue = AudioAccountIssue.failure(event) { throw AudioServiceFailure.nativeFailure(issue.message) }
                    throw AudioServiceFailure.unavailable
                case "closed", "tool_call", "interrupted": throw AudioServiceFailure.unavailable
                default: continue
                }
            }
            throw AudioServiceFailure.unavailable
        } catch {
            await socket.abort()
            throw error
        }
    }

    func recordingBinding() async -> AudioPromptBinding? {
        guard let handle, !isSideChat, !model.streaming, !model.sessionTransitionPending else { return nil }
        let reference = model.activeModelId
        let raw = await handle.audioSessionContext()
        guard let context = try? JSONDecoder().decode(AudioPromptBinding.self, from: Data(raw.utf8)),
              !context.profileId.isEmpty, !context.sessionId.isEmpty,
              reference == model.activeModelId,
              canonicalSessionID(context.sessionId) == canonicalSessionID(model.activeSessionId)
        else { return nil }
        return context
    }

    func sendRecording(_ recording: AudioPromptDraft) async -> Bool {
        guard await recordingBinding() == recording.binding else { return false }
        let title = String(localized: "audio_recorded_message")
        let caption = recording.question.isEmpty ? title : title + " · " + recording.question
        return await sendInternal(caption, sourceCodeUnits: nil, images: [],
                                  selectedSlashCommand: nil, recording: recording) != nil
    }

    private func sendInternal(
        _ text: String, sourceCodeUnits: [UInt16]?, images: [ImageRefDto],
        selectedSlashCommand: ConversationSlashCommand?, recording: AudioPromptDraft?
    ) async -> ConversationTurnToken? {
        guard !FusionAvailability.blocks(text) else { return nil }
        if Self.isCompactSlash(text), model.streaming || model.slashCommandPending {
            model.compactRejectionID = UUID()
            return nil
        }
        guard
            !Task.isCancelled,
            !isRetiredForReconnect,
            !sessionOwnerRejected,
            isAvailableForPrompts,
            !promptAdmissionPending,
            !durableLookupPending,
            !sideEnded,
            !sideClosing,
            !model.isCancelling,
            !model.slashCommandPending,
            !model.sessionTransitionPending,
            !queuedTurnClaimPending,
            queuedActivationTask == nil,
            model.streaming || acceptedQueuedTurns.isEmpty,
            pauseAcknowledgements.isEmpty,
            unresolvedRecoveryTurnID == nil,
            !model.isSelectedAgentReadOnly
        else { return nil }
        promptAdmissionPending = true
        defer { promptAdmissionPending = false }
        let admissionGeneration = promptAdmissionGeneration
        let admissionEpoch = sessionEpoch
        let chip = model.visualizationChip
        let chipRevision = model.visualizationChipRevision
        // Keep the composer's draft when the catalog cannot authorize any
        // new owner, even before an engine has produced its initial UUID.
        guard admitSessionStartup() else { return nil }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let sourceUnits = sourceCodeUnits ?? Array(text.utf16)
        let isBashInput = sourceUnits.first == 0x0021
        let promptSourceCodeUnits = isBashInput ? Array(sourceUnits.dropFirst()) : sourceUnits
        let promptMode: PromptModeDto? = isBashInput ? .bash : nil
        if isSideChat && SideChatCommand.input(trimmed) != nil {
            model.error = ConversationError(kind: .rejected, message: String(localized: "side_chat_nested_rejected"))
            return nil
        }
        // The engine command catalog is authoritative. Until it arrives we
        // cannot distinguish a valid local slash command from prompt text,
        // so keep the draft untouched instead of accidentally sending it
        // to the model through non-Composer call sites.
        guard model.slashCommandsLoaded || !trimmed.hasPrefix("/") else { return nil }

        let exactSlashCommand = selectedSlashCommand.flatMap { selected in
            guard let token = SlashCommandMatcher.commandToken(in: trimmed),
                  selected.matchesExactToken(token)
            else { return nil }
            return selected
        } ?? (model.slashCommandsLoaded
            ? SlashCommandMatcher.exactCommand(
                in: trimmed,
                catalog: model.slashCommands
            )
            : nil)
        guard !isSideChat || !model.streaming else { return nil }
        let currentOwner = canonicalSessionID(model.activeSessionId)
        if durableOwnerIsBlocked(currentOwner) { return nil }
        if let recording {
            guard !model.streaming, chip == nil, !isSideChat,
                  recording.reference == model.activeModelId,
                  canonicalSessionID(recording.binding.sessionId) == currentOwner else { return nil }
        }
        if model.streaming {
            if !isBashInput && SlashCommandMatcher.isGoalClear(text) {
                guard images.isEmpty else { return nil }
                let id = nextTurnId
                nextTurnId = id == UInt64.max ? 1 : id + 1
                pendingGoalClears[id] = trimmed
                do {
                    try await submitCommand(.runSlashCommand(
                        raw: ClientTextDto(codeUnits: sourceUnits), images: [], turnId: id
                    ))
                    guard sessionEpoch == admissionEpoch else { return nil }
                    return ConversationTurnToken(clientTurnId: id, sessionEpoch: admissionEpoch)
                } catch {
                    guard sessionEpoch == admissionEpoch else { return nil }
                    pendingGoalClears.removeValue(forKey: id)
                    if !(error is CancellationError) {
                        model.error = ConversationError(kind: .host, message: "\(error)")
                    }
                    return nil
                }
            }
            guard exactSlashCommand == nil, let token = activeConversationTurnToken else { return nil }
            let priority = PendingMessagePriority.selected.rawValue
            await waitForNativeSubmission(turnID: token.clientTurnId, epoch: token.sessionEpoch)
            guard admissionEpoch == sessionEpoch, admissionGeneration == promptAdmissionGeneration,
                  model.streaming, activeConversationTurnToken == token else { return nil }
            let queuedEngine = handle.map(ObjectIdentifier.init)
            var queuedOwner = currentOwner
            if let durableTurns {
                do {
                    #if DEBUG
                    durableLoadWillStartForTesting?()
                    #endif
                    guard let record = try await durableTurns.load(), record.turnID == token.clientTurnId else {
                        throw DurableConversationRecoveryError.invalidStore
                    }
                    queuedOwner = canonicalSessionID(record.sessionID)
                    try Task.checkCancellation()
                    guard admissionEpoch == sessionEpoch, admissionGeneration == promptAdmissionGeneration,
                          queuedEngine == handle.map(ObjectIdentifier.init), !model.isCancelling,
                          model.streaming, activeConversationTurnToken == token else { return nil }
                } catch {
                    if admissionEpoch == sessionEpoch, admissionGeneration == promptAdmissionGeneration,
                       queuedEngine == handle.map(ObjectIdentifier.init), activeConversationTurnToken == token,
                       !(error is CancellationError) { model.error = ConversationError(kind: .host, message: "\(error)") }
                    return nil
                }
            }
            let queuedTurnID = nextTurnId
            nextTurnId = nextTurnId == UInt64.max ? 1 : nextTurnId + 1
            do {
                try await durableTurns?.enqueue(sessionID: queuedOwner, ownerTurnID: token.clientTurnId, turnID: queuedTurnID)
                try Task.checkCancellation()
                guard admissionEpoch == sessionEpoch, admissionGeneration == promptAdmissionGeneration,
                      model.streaming, activeConversationTurnToken == token,
                      queuedEngine == handle.map(ObjectIdentifier.init) else {
                    retireQueuedID(queuedTurnID, sessionID: queuedOwner)
                    return nil
                }
            } catch {
                // No FFI handoff occurred, even if the ledger publication was
                // uncertain. Retiring this exact pending ID cannot replay it.
                retireQueuedID(queuedTurnID, sessionID: queuedOwner)
                if admissionEpoch == sessionEpoch, admissionGeneration == promptAdmissionGeneration,
                   queuedEngine == handle.map(ObjectIdentifier.init), activeConversationTurnToken == token,
                   !(error is CancellationError) {
                    model.error = ConversationError(kind: .host, message: "\(error)")
                }
                return nil
            }
            let sent = await dispatchPrompt(.sendPrompt(
                text: ClientTextDto(codeUnits: promptSourceCodeUnits), promptMode: promptMode,
                images: images, turnId: queuedTurnID,
                visualizationContext: chip.map { VisualizationRefDto(id: $0.id, revision: $0.revision) }),
                epoch: admissionEpoch, generation: admissionGeneration,
                followUp: isBashInput ? nil : (token.clientTurnId, priority), admit: { [self] in
                    guard model.streaming, activeConversationTurnToken == token,
                          pauseAcknowledgements.isEmpty, unresolvedRecoveryTurnID == nil,
                          !model.isSelectedAgentReadOnly else { return nil }
                    model.isNew = false
                    model.notice = nil
                    consumeVisualizationChip(chip, revision: chipRevision)
                    var queued = Message(role: .user, text: text, images: uiImages(from: images))
                    queued.sentAtMs = Int64(Date().timeIntervalSince1970 * 1_000)
                    queued.visualizationContext = chip
                    appendMessage(queued)
                    pendingUserRowsByToken["client-turn:\(queuedTurnID)"] = queued.id
                    acceptedQueuedTurns[queuedTurnID] = QueuedTurnAdmission(
                        sessionID: queuedOwner,
                        epoch: sessionEpoch,
                        engineIdentity: queuedEngine,
                        turnID: queuedTurnID,
                        originalPrompt: ConversationUnsentPrompt(
                            token: ConversationTurnToken(clientTurnId: queuedTurnID, sessionEpoch: admissionEpoch),
                            sessionID: queuedOwner, sideID: nil, text: text, sourceCodeUnits: sourceCodeUnits,
                            images: images, visualizationContext: chip, mayRestoreCapturedDraft: false,
                            chipRevisionAtCapture: chipRevision, chipRevisionAfterAdmission: model.visualizationChipRevision)
                    )
                    queuedSubmissionsInFlight.insert(queuedTurnID)
                    return token
                }, onSuccess: { [self] _ in
                    queuedSubmissionFinished(turnID: queuedTurnID, sessionID: queuedOwner, epoch: admissionEpoch,
                        engineIdentity: queuedEngine)
                }, onFailure: { [self] _, error in
                    queuedSubmissionFinished(turnID: queuedTurnID, sessionID: queuedOwner, epoch: admissionEpoch,
                        engineIdentity: queuedEngine, error: error)
                })
            if sent == nil { retireQueuedID(queuedTurnID, sessionID: queuedOwner) }
            return sent
        }

        let turnId = nextTurnId
        nextTurnId = nextTurnId == UInt64.max ? 1 : nextTurnId + 1
        var expectedOwner = currentOwner
        if exactSlashCommand == nil, let durableTurns {
            var owner = currentOwner
            var workspace = model.workspaceState?.cwd
            do {
                try Task.checkCancellation()
                if owner.isEmpty {
                    let handle = try await ensureHandle()
                    let state = await handle.workspaceState()
                    owner = canonicalSessionID(state.sessionId)
                    guard !owner.isEmpty, admitSessionOwner(owner),
                          model.activeSessionId.isEmpty || canonicalSessionID(model.activeSessionId) == owner else {
                        throw SessionHost.OwnershipError.conflictingOwner
                    }
                    workspace = state.cwd
                }
                guard !durableOwnerIsBlocked(owner) else { return nil }
                guard admissionGeneration == promptAdmissionGeneration, !model.isCancelling,
                      admissionEpoch == sessionEpoch, !isRetiredForReconnect, !sessionOwnerRejected,
                      admitSessionOwner(owner) else { throw CancellationError() }
                try Task.checkCancellation()
                try await durableTurns.begin(sessionID: owner, turnID: turnId, workspace: workspace)
                durableCheckpointOwners[turnId] = owner
                expectedOwner = owner
                guard !Task.isCancelled, admissionGeneration == promptAdmissionGeneration, !model.isCancelling,
                      admissionEpoch == sessionEpoch, !isRetiredForReconnect, admitSessionOwner(owner),
                      model.activeSessionId.isEmpty || canonicalSessionID(model.activeSessionId) == owner else {
                    clearDurableCheckpoint(turnId)
                    return nil
                }
            } catch {
                if !(error is CancellationError) { model.error = ConversationError(kind: .host, message: "\(error)") }
                return nil
            }
        }

        if let exactSlashCommand {
            let token = SlashCommandMatcher.commandToken(in: trimmed) ?? ""
            let tokenUnits = exactSlashCommand.sourceCodeUnits(for: token) ?? Array(token.utf16)
            let trimmedSourceUnits = PromptSuggestionDraftSource.trimmingWhitespace(
                sourceCodeUnits: sourceUnits,
                displayText: text
            )
            guard sourceCodeUnits == nil || trimmedSourceUnits != nil else { return nil }
            let inputUnits = trimmedSourceUnits ?? Array(trimmed.utf16)
            let suffixStart = min(1 + token.utf16.count, inputUnits.count)
            var rawUnits: [UInt16] = [0x002f]
            rawUnits.append(contentsOf: tokenUnits)
            rawUnits.append(contentsOf: inputUnits.dropFirst(suffixStart))
            // Slash commands do not send or consume the visualization chip.
            if isSideChat { pendingSideInput = (text, sourceCodeUnits, images, nil) }
            model.isNew = false
            model.notice = nil
            var prompt = Message(role: .user, text: text, images: uiImages(from: images))
            prompt.sentAtMs = Int64(Date().timeIntervalSince1970 * 1_000)
            if SlashMessagePlacement.echoesRequest(trimmed) {
                appendMessage(prompt)
                pendingSlashPrompt = nil
            } else {
                pendingSlashPrompt = prompt
            }
            return startSlashCommand(
                raw: ClientTextDto(codeUnits: rawUnits),
                displayRaw: trimmed,
                images: images,
                turnId: turnId
            )
        }
        model.commandResult = nil
        let prompt = TurnPrompt(
            sourceCodeUnits: promptSourceCodeUnits,
            promptMode: promptMode,
            images: images,
            turnId: turnId,
            visualizationContext: chip
        )
        let submittedOwner = expectedOwner
        let submittedSideID = sideID
        let submittedSideParent = sideParentSessionID
        let command: ClientCommand
        if let recording {
            command = .sendAudioPrompt(sessionId: recording.binding.sessionId,
                                       profileId: recording.binding.profileId,
                                       model: String(recording.reference.split(separator: "/").last ?? ""),
                                       turnId: prompt.turnId, text: recording.question,
                                       wavBase64: recording.wave.base64EncodedString())
        } else {
            command = .sendPrompt(text: ClientTextDto(codeUnits: prompt.sourceCodeUnits),
                                  promptMode: prompt.promptMode, images: prompt.images, turnId: prompt.turnId,
                                  visualizationContext: chip.map { VisualizationRefDto(id: $0.id, revision: $0.revision) })
        }
        let token = await dispatchPrompt(command,
            epoch: admissionEpoch, generation: admissionGeneration, admit: { [self] in
                guard !model.streaming, !model.slashCommandPending, pauseAcknowledgements.isEmpty,
                      unresolvedRecoveryTurnID == nil, !model.isSelectedAgentReadOnly,
                      submittedOwner.isEmpty || model.activeSessionId.isEmpty ||
                        canonicalSessionID(model.activeSessionId) == submittedOwner else { return nil }
                if isSideChat { pendingSideInput = (text, sourceCodeUnits, images, chip) }
                model.isNew = false
                model.notice = nil
                let chipUnchanged = model.visualizationChip == chip && model.visualizationChipRevision == chipRevision
                consumeVisualizationChip(chip, revision: chipRevision)
                var row = Message(role: .user, text: text, images: uiImages(from: images))
                row.sentAtMs = Int64(Date().timeIntervalSince1970 * 1_000)
                row.visualizationContext = chip
                appendMessage(row)
                pendingUserRowsByToken["client-turn:\(turnId)"] = row.id
                let token = startPrompt(prompt)
                let ownerID = isSideChat ? (sideParentSessionID ?? "") : submittedOwner
                if !ownerID.isEmpty, !isSideChat || sideID != nil {
                    originalPrompts[token] = OriginalPrompt(
                        item: ConversationUnsentPrompt(token: token, sessionID: ownerID, sideID: sideID,
                            text: text, sourceCodeUnits: sourceCodeUnits, images: images,
                            visualizationContext: chip, mayRestoreCapturedDraft: chipUnchanged,
                            chipRevisionAtCapture: chipRevision,
                            chipRevisionAfterAdmission: model.visualizationChipRevision),
                        engineIdentity: handle.map(ObjectIdentifier.init), sideID: sideID)
                }
                return token
            }, onSuccess: { [self] token in
                if isSideChat, activeConversationTurnToken == token,
                   sideID == submittedSideID, sideParentSessionID == submittedSideParent,
                   originalPrompts[token]?.engineIdentity == handle.map(ObjectIdentifier.init) {
                    acceptedSidePrompts.insert(token)
                }
            }, onFailure: { [self] token, error in
                guard activeConversationTurnToken == token, sideID == submittedSideID,
                      sideParentSessionID == submittedSideParent,
                      submittedOwner.isEmpty || model.activeSessionId.isEmpty ||
                        canonicalSessionID(model.activeSessionId) == submittedOwner else { return }
                if let original = originalPrompts[token],
                   original.engineIdentity != handle.map(ObjectIdentifier.init) { return }
                if let clientError = error as? ClientError,
                   case let .Rejected(message) = clientError,
                   message == "turn_cancelled_before_admission",
                   let original = originalPrompts[token],
                   original.engineIdentity == handle.map(ObjectIdentifier.init),
                   (isSideChat
                    ? (original.sideID == sideID && original.item.sessionID == sideParentSessionID)
                    : original.item.sessionID == durableCheckpointOwners[token.clientTurnId]) {
                    cancelledBeforeAdmission.insert(token)
                    #if DEBUG
                    noAdmissionProofObserverForTesting?(token)
                    #endif
                    return
                }
                retainPendingSideInputAsUnconfirmed()
                fail(.host, "\(error)", clearDurable: false)
            })
        if token == nil { clearDurableCheckpoint(turnId) }
        return token
    }

    func cancelAndWait() async throws {
        // Invalidate submissions before any suspension, including when the
        // first prompt has not yet created a visible/native turn.
        promptAdmissionGeneration = UUID()
        if isSideChat {
            guard !sideEnded else { return }
            // Atomic creation may return before its first TurnStarted reaches
            // Swift. A side-scoped Cancel(nil) still stops that admitted work.
            guard currentTurnId != nil || sideID != nil else { return }
            let token = activeConversationTurnToken
            let expectedSideID = sideID
            let expectedParent = sideParentSessionID
            let expectedEngine = handle.map(ObjectIdentifier.init)
            model.isCancelling = true
            defer {
                if sideID == expectedSideID, sideParentSessionID == expectedParent,
                   activeConversationTurnToken == nil || activeConversationTurnToken == token {
                    model.isCancelling = false
                }
            }
            try await submitCommand(.cancel(turnId: currentTurnId))
            #if DEBUG
            if let token { cancelSubmissionObserverForTesting?(token.clientTurnId) }
            #endif
            await listener?.waitUntilIdle()
            if let token, let expectedSideID, let expectedParent {
                try await settleSideCancellationIfKnown(token: token, sideID: expectedSideID,
                    parentID: expectedParent, engineIdentity: expectedEngine)
            }
            return
        }
        let operation: CancellationOperation
        if let currentOperation = cancellationOperation {
            operation = currentOperation
        } else {
            // A WaitingForUser recovery is inactive in the UI (`streaming`
            // is false), but its durable checkpoint still owns the host's
            // single-turn slot. Stop/Discard must be able to terminalize
            // that exact correlated turn; unrelated idle sources remain a
            // no-op.
            guard let turnId = currentTurnId,
                  model.streaming || unresolvedRecoveryTurnID == turnId
            else { return }
            operation = operationForCancelling(turnId: turnId)
        }
        Self.turnLog.debug(
            "cancel requested turn=\(operation.turnId, privacy: .public) epoch=\(self.sessionEpoch, privacy: .public)"
        )
        model.isCancelling = true
        model.statusLine = String(localized: "chat_stopping")
        try await operation.task.value
    }

    func cancel() {
        // ChatView calls this synchronously. Close admission before enqueuing
        // the async Cancel so a resumed Send cannot overtake the tap.
        promptAdmissionGeneration = UUID()
        let expectedToken = activeConversationTurnToken
        let expectedSideID = isSideChat ? sideID : nil
        let expectedSideParent = isSideChat ? sideParentSessionID : nil
        let expectedEpoch = sessionEpoch
        guard expectedToken != nil || expectedSideID != nil else { return }
        model.isCancelling = true
        Task { [weak self] in
            guard let self else { return }
            guard self.sessionEpoch == expectedEpoch,
                  !self.isSideChat || (self.sideID == expectedSideID && self.sideParentSessionID == expectedSideParent),
                  expectedToken.map({ self.activeConversationTurnToken == $0 }) ??
                    (self.sideID == expectedSideID && self.currentTurnId == nil) else {
                if self.sessionEpoch == expectedEpoch, self.cancellationOperation == nil,
                   !self.isSideChat || (self.sideID == expectedSideID && self.sideParentSessionID == expectedSideParent),
                   self.activeConversationTurnToken == nil {
                    self.model.isCancelling = false
                    self.model.statusLine = nil
                }
                return
            }
            try? await self.cancelAndWait()
        }
    }

    private func settleSideCancellationIfKnown(
        token: ConversationTurnToken, sideID expectedSideID: String,
        parentID: String, engineIdentity: ObjectIdentifier?
    ) async throws {
        let deadline = Date().addingTimeInterval(5)
        while true {
            guard sideID == expectedSideID, sideParentSessionID == parentID,
                  handle.map(ObjectIdentifier.init) == engineIdentity else {
                throw CancellationAcknowledgementError.timedOut(turnID: token.clientTurnId)
            }
            // A normal accepted side turn keeps its existing event-driven
            // completion behavior. Only the original Send's exact rejection
            // can instead establish that nothing was admitted.
            if activeConversationTurnToken != token || acceptedSidePrompts.contains(token) { return }
            if let original = originalPrompts[token], original.sideID == expectedSideID,
               original.item.sessionID == parentID, original.engineIdentity == engineIdentity,
               cancelledBeforeAdmission.contains(token) {
                settlePromptRejectedBeforeAdmission(token)
                model.streaming = false
                model.statusLine = nil
                model.notice = .cancelled
                finishActiveRun(.cancelled)
                publishActiveTurnCompletion(.cancelled)
                clearTurnPointers(keepEpoch: false)
                return
            }
            guard Date() < deadline else {
                throw CancellationAcknowledgementError.timedOut(turnID: token.clientTurnId)
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    func dismissError() { model.error = nil }

    func updatePromptSuggestionContext(sessionId: String, focus: String, inputEmpty: Bool, pendingPermission: Bool) {
        guard !isSideChat else { return }
        Task { try? await submitCommand(.updatePromptSuggestionContext(
            sessionId: sessionId, focus: focus, inputEmpty: inputEmpty,
            pendingPermission: pendingPermission, elicitationActive: false)) }
    }

    /// Runtime-owned SendPrompt and RunSlashCommand record their own submission.
    func recordLocalCommandSubmission(_ raw: String) {
        guard !isSideChat, !isRetiredForReconnect, !sessionOwnerRejected, !model.sessionTransitionPending,
              !model.streaming, SlashCommandMatcher.controlCommand(for: raw, catalog: model.slashCommands) != nil else { return }
        let epoch = sessionEpoch
        let session = model.activeSessionId
        model.promptSuggestion = nil
        model.promptSuggestionSourceCodeUnits = nil
        model.promptSuggestionUuid = nil
        Task { [weak self] in
            guard let self, !isRetiredForReconnect, !model.sessionTransitionPending,
                  epoch == sessionEpoch, session == model.activeSessionId else { return }
            try? await submitCommand(.recordPromptSuggestionSubmission(text: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
                                     expectedSessionEpoch: epoch)
        }
    }

    func promptSuggestionFeedback(sessionId: String, uuid: String, action: String) {
        Task { try? await submitCommand(.promptSuggestionFeedback(sessionId: sessionId, uuid: uuid, action: action)) }
    }

    var canBranchReply: Bool {
        !isRemoteProjection && !isSideChat && authoringOwner == nil && !model.authoringBindingPending &&
            !model.streaming && !model.sessionTransitionPending && model.sessionModeKnown
    }

    func branchAtReply(sessionID: String, reply: UUID, mode: SessionMode) async throws -> String {
        let epoch = sessionEpoch
        let handle = try await ensureHandle()
        guard canBranchReply, sessionEpoch == epoch, canonicalSessionID(model.activeSessionId) == sessionID,
              model.sessionMode == mode else { throw CancellationError() }
        return try await handle.branchAtReply(sessionId: sessionID, messageUuid: reply.uuidString.lowercased(), mode: mode.dto)
    }

    func submitEngineCommand(_ command: ClientCommand) async throws {
        if case .forceCompact = command, model.streaming || model.slashCommandPending {
            model.compactRejectionID = UUID()
            return
        }
        do {
            switch command {
            case .prepareSessionHandoff, .retrySessionHandoff:
                try await submitCommand(command, expectedSessionEpoch: sessionEpoch)
            default:
                try await submitCommand(command)
            }
        } catch {
            if case .forceCompact = command, ConversationCompactionStatus.isTurnRejection(String(describing: error)) {
                model.compactRejectionID = UUID()
                return
            }
            throw error
        }
        if case .listModels = command {
            await listener?.waitUntilIdle()
            try Task.checkCancellation()
        }
    }

    func markActiveTurnPausedRecoverable(_ token: ConversationTurnToken?) async throws {
        guard !isSideChat else { return }
        guard let token, activeConversationTurnToken == token else { return }
        guard model.streaming || pauseAcknowledgements[token] != nil else { return }

        let shouldSubmit = pauseAcknowledgements[token] == nil
        try await withCheckedThrowingContinuation { continuation in
            pauseAcknowledgements[token, default: []].append(continuation)
            guard shouldSubmit else { return }
            armPauseAcknowledgementDeadline(token: token)
            Task { [weak self] in
                guard let self else { return }
                do {
                    try await self.submitCommand(.pauseTurn(
                        turnId: token.clientTurnId,
                        reason: "background_time_expired"
                    ))
                } catch {
                    if self.activeConversationTurnToken == token {
                        // A failed pause leaves ownership unresolved. Keep
                        // the turn non-sendable and expose the host failure
                        // rather than converting an unknown state into
                        // Cancelled.
                        self.model.error = ConversationError(
                            kind: .host,
                            message: String(describing: error)
                        )
                    }
                    self.resolvePauseAcknowledgements(
                        token: token,
                        result: .failure(error)
                    )
                }
            }
        }
    }

    func handleBackground() {
        guard !isSideChat, handle != nil else { return }
        Task { try? await submitEngineCommand(.refreshProviderCatalog(trigger: "background")) }
    }

    func handleForeground() {
        guard !isSideChat else { return }
        Task { try? await submitEngineCommand(.refreshProviderCatalog(trigger: "foreground")) }
        refreshBackgroundTasks()
        listSessionAgents()
        // A warm source keeps the durable checkpoint and listener alive,
        // but the engine may have parked the turn when the background lease
        // expired. Reattach from the latest in-memory client cursor before
        // asking the engine to resume it. Cold sources enter this same path
        // from SessionResumed below.
        if let recoveryTurnID = needsDurableForegroundRecoveryTurnID,
           unresolvedRecoveryTurnID == recoveryTurnID {
            reattachDurableTurnIfNeeded(sessionID: model.activeSessionId, expectedTurnID: recoveryTurnID)
        } else {
            recoverQueuedTurnIfIdle(sessionID: model.activeSessionId)
        }
    }

    func providerCatalog() async throws -> [ProviderCatalogEntry] {
        try await submitEngineCommand(.refreshProviderCatalog(trigger: "settings"))
        if providerCatalogLoaded {
            return providerCatalogEntries
        }
        _ = try await ensureHandle()
        return try await withCheckedThrowingContinuation { continuation in
            providerCatalogWaiters.append(continuation)
            Task { @MainActor in
                do {
                    try await self.submitCommand(.listModels)
                } catch {
                    let waiters = self.providerCatalogWaiters
                    self.providerCatalogWaiters.removeAll()
                    for waiter in waiters {
                        waiter.resume(throwing: error)
                    }
                }
            }
        }
    }

    func readAccountLimits(scope: String, account: ProviderAccount) async throws -> String {
        let engine = try await ensureHandle()
        return try await providerAccountLimits(engine: engine, storeScope: scope,
            accountId: account.accountId, identityGeneration: account.identityGeneration)
    }

    func providerAccountsSnapshot() async throws -> String {
        try await (try await ensureHandle()).providerAccountsSnapshot()
    }

    func providerAccountCommand(requestJSON: String, credential: String?) async throws -> String {
        try await (try await ensureHandle()).providerAccountCommand(requestJson: requestJSON, credential: credential)
    }

    /// Bind both the picker and a delayed cost confirmation to the exact
    /// foreground engine, session and directory from which they were opened.
    struct SessionAccountOwner: Hashable {
        let engine: ObjectIdentifier
        let epoch: UInt64
        let settingsGeneration: UInt64
        let session: String
        let model: String
        let generation: UInt64
        let scope: String
        let revision: UInt64
    }

    var sessionAccountOwner: SessionAccountOwner? {
        guard !isRemoteProjection, !isSideChat, Self.settingsOwner === self,
              !isRetiredForReconnect, !sessionOwnerRejected, hasConfirmedSessionState,
              !model.sessionTransitionPending, !model.activeSessionId.isEmpty, let handle,
              !SessionAccountDirectory.binding(model.activeModelId).isEmpty else { return nil }
        let repository = ProviderAccountRepository.shared
        let snapshot = repository.snapshot
        guard !snapshot.storeScope.isEmpty else { return nil }
        return SessionAccountOwner(engine: ObjectIdentifier(handle), epoch: sessionEpoch,
            settingsGeneration: settingsGeneration, session: canonicalSessionID(model.activeSessionId),
            model: model.activeModelId, generation: repository.generation,
            scope: snapshot.storeScope, revision: snapshot.configRevision)
    }

    func sessionAccount(for owner: SessionAccountOwner) async throws -> SessionAccountSelection? {
        guard owner == sessionAccountOwner, let handle else { throw CancellationError() }
        let raw = try await handle.sessionAccount(expectedSessionId: owner.session)
        guard owner == sessionAccountOwner else { throw CancellationError() }
        let choice = try JSONDecoder().decode(SessionAccountSelection?.self, from: Data(raw.utf8))
        guard choice == nil || choice?.storeScope == owner.scope else { throw ProviderAccountError.invalidResponse }
        return choice
    }

    func changeSessionAccount(_ action: SessionAccountDirectory.Action, owner: SessionAccountOwner,
                              previous: SessionAccountSelection?, confirmed: Bool) async throws {
        let accounts = ProviderAccountRepository.shared
        guard sessionAccountOwner == owner, let handle, isAvailableForPrompts,
              !model.streaming, !model.controlsPending, !model.slashCommandPending, !hasActiveRealtimeAudio,
              ownerCommandsInFlight == 0, workspaceMutationsInFlight == 0, !promptAdmissionPending,
              !accounts.busy, !accounts.snapshotReadFailed else { throw ProviderAccountError.operationInProgress }
        changingSessionAccount = true
        ownerCommandsInFlight += 1
        defer {
            changingSessionAccount = false
            ownerCommandsInFlight -= 1
        }
        guard try await sessionAccount(for: owner) == previous else { throw ProviderAccountError.invalidResponse }
        // Eligibility can change without a configuration revision (cooldown,
        // quota or revoked entitlement). Re-read this very handle before setting.
        let raw = try await handle.providerAccountsSnapshot()
        let snapshot = try JSONDecoder().decode(ProviderAccountSnapshot.self, from: Data(raw.utf8))
        guard owner == sessionAccountOwner, !accounts.busy, !accounts.snapshotReadFailed,
              !model.streaming, !model.slashCommandPending, !hasActiveRealtimeAudio,
              snapshot.storeScope == owner.scope, snapshot.configRevision == owner.revision else {
            throw ProviderAccountError.unavailable
        }
        let directory = ProviderRepository.shared.sessionAccounts(model: owner.model, snapshot: snapshot, selection: previous)
        let request = try directory.request(action, confirmed: confirmed)
        let json = String(decoding: try JSONEncoder().encode(request), as: UTF8.self)
        try Task.checkCancellation()
        // The runtime checks the session, current model, account generation and
        // revision and changes both model and selection under the same lock.
        try await handle.setSessionAccount(expectedSessionId: owner.session, requestJson: json)
        guard self.handle === handle, sessionEpoch == owner.epoch,
              canonicalSessionID(model.activeSessionId) == owner.session else { return }
        refreshAudioSessionContext()
    }

    var composerMentionOwner: ComposerMentionOwner? {
        guard !isRemoteProjection, !isSideChat, !model.sessionTransitionPending, isAvailableForPrompts,
              let workspace = model.workspaceState, !workspace.sessionId.isEmpty, !workspace.cwd.isEmpty,
              canonicalSessionID(workspace.sessionId) == canonicalSessionID(model.activeSessionId) else { return nil }
        return ComposerMentionOwner(engine: ObjectIdentifier(self), epoch: sessionEpoch, workspace: workspace)
    }

    /// Subscribe before dispatch. Never displace the settings or marketplace listener.
    func composerMentionCatalog(for owner: ComposerMentionOwner) async -> [ComposerMention] {
        guard composerMentionOwner == owner else { return [] }
        let token = UUID()
        let (ready, signal) = AsyncStream<Void>.makeStream()
        var skills: [(String, String)]?, plugins: String?, metadata: String?
        mentionListeners[token] = { event in
            switch event {
            case .skills(let rows): skills = rows.map { ($0.name, $0.sourceDir) }
            case .pluginCatalog(let json): plugins = json
            case .skillCatalog(let json): metadata = json
            default: return
            }
            if skills != nil, plugins != nil, metadata != nil { signal.finish() }
        }
        let timeout = Task {
            try? await Task.sleep(for: .seconds(5))
            signal.finish()
        }
        defer {
            timeout.cancel()
            mentionListeners.removeValue(forKey: token)
        }
        let requests: [ClientCommand] = [
            .refreshListings(which: [.skills]),
            .pluginAdmin(command: .init(action: "get_catalog", operationId: nil, target: nil,
                                        scope: nil, revision: nil, payloadJson: nil)),
            .skillAdmin(command: .init(action: "get_catalog", operationId: nil, target: nil,
                                       scope: nil, revision: nil, payloadJson: nil)),
        ]
        for command in requests {
            guard !Task.isCancelled, composerMentionOwner == owner else { return [] }
            try? await submitCommand(command, expectedSessionEpoch: owner.epoch)
        }
        for await _ in ready {}
        guard !Task.isCancelled, composerMentionOwner == owner else { return [] }
        return await Task.detached(priority: .userInitiated) { [plugins, skills, metadata] in
            ComposerMention.catalog(plugins: plugins, skills: skills ?? [], metadata: metadata)
        }.value
    }

    func setExternalEventHandler(_ handler: ((ClientEvent) -> Void)?) {
        externalEventHandler = handler
    }

    func setSettingsActive(_ active: Bool) {
        guard !isSideChat else { return }
        audioSourceActive = active
        if active {
            IOSAudioProviderService.shared.claimSessionContext(ownerID: audioContextOwnerID)
            refreshAudioSessionContext()
        } else {
            invalidateAudioSessionContext()
        }
        if active {
            if Self.settingsOwner === self, DesktopSettingsRepository.shared.connected { return }
            if Self.settingsOwner !== self { Self.settingsOwner?.settingsGeneration &+= 1 }
            Self.settingsOwner = self
            settingsGeneration &+= 1
            let generation = settingsGeneration
            DesktopSettingsRepository.shared.configure(submitter: nil)
            Task { [weak self] in
                guard let self else { return }
                do {
                    _ = try await self.ensureHandle()
                    guard Self.settingsOwner === self, generation == self.settingsGeneration else { return }
                    DesktopSettingsRepository.shared.configure(submitter: { [weak self] command in
                        guard let self, Self.settingsOwner === self,
                              generation == self.settingsGeneration else { throw CancellationError() }
                        try await self.submitEngineCommand(command)
                    })
                } catch {
                    guard Self.settingsOwner === self, generation == self.settingsGeneration else { return }
                    DesktopSettingsRepository.shared.configure(submitter: nil)
                }
            }
        } else if Self.settingsOwner === self {
            settingsGeneration &+= 1
            Self.settingsOwner = nil
            DesktopSettingsRepository.shared.configure(submitter: nil)
        }
    }

    private func invalidateAudioSessionContext() {
        // Deselecting the visible session must not revoke the native route
        // used by this owner's already admitted background work.
        IOSAudioProviderService.shared.releaseSessionContextSelection(ownerID: audioContextOwnerID)
        IOSRealtimeAudioService.shared.detach(ownerID: audioContextOwnerID)
    }

    /// Query the already connected engine. Opening audio settings never builds
    /// an engine merely to discover a cloud route.
    private func refreshAudioSessionContext() {
        guard !isSideChat, !isRetiredForReconnect, hasConfirmedSessionState, !model.sessionTransitionPending,
              let handle, !model.activeSessionId.isEmpty else { return }
        audioContextGeneration &+= 1
        let generation = audioContextGeneration
        let sessionID = model.activeSessionId
        let modelID = model.activeModelId
        audioContextTask?.cancel()
        audioContextTask = Task { @MainActor [weak self, handle] in
            guard !Task.isCancelled, let self,
                  self.audioContextGeneration == generation, self.handle === handle,
                  self.model.activeSessionId == sessionID, self.model.activeModelId == modelID,
                  !self.model.sessionTransitionPending else { return }
            let routeBinding: MediaAudioSessionBindingFfi?
            do {
                routeBinding = try await self.mediaHostComposition?.updateAudioSessionContext(for: handle)
            } catch {
                guard !Task.isCancelled, self.handle === handle,
                      self.audioContextGeneration == generation else { return }
                if self.model.error == nil {
                    self.model.error = ConversationError(kind: .host,
                        message: "Media provider routes could not be refreshed for this conversation: \(error.localizedDescription)")
                }
                return
            }
            guard !Task.isCancelled, self.audioContextGeneration == generation,
                  self.handle === handle, self.model.activeSessionId == sessionID,
                  self.model.activeModelId == modelID, !self.model.sessionTransitionPending else {
                // A cancelled refresh may still have installed a route. The
                // host removes only this exact attachment and generation.
                if let routeBinding {
                    self.mediaHostComposition?.removeAudioSessionContext(for: handle, binding: routeBinding)
                }
                return
            }
            guard let routeBinding, !routeBinding.profileId.isEmpty, !routeBinding.accountScope.isEmpty,
                  let attachment = IOSAudioProviderService.trustedAttachmentIdentity(
                    routeSessionID: routeBinding.sessionId, ownerSessionID: sessionID,
                    attachmentHostID: routeBinding.attachmentHostId,
                    attachmentGeneration: routeBinding.attachmentGeneration) else {
                if let routeBinding {
                    self.mediaHostComposition?.removeAudioSessionContext(for: handle, binding: routeBinding)
                }
                if let prior = self.mediaHostSessionBinding,
                   let identity = IOSMediaAttachmentIdentity(hostID: prior.attachmentHostId,
                                                             generation: prior.attachmentGeneration) {
                    _ = IOSAudioProviderService.shared.clearSessionRouteContext(
                        attachment: identity, ownerID: self.audioContextOwnerID, engine: handle)
                }
                self.mediaHostSessionBinding = nil
                self.mediaHostSessionEngine = nil
                return
            }
            guard IOSAudioProviderService.shared.attach(engine: handle, ownerID: self.audioContextOwnerID,
                                                         engineAttachmentIdentity: attachment),
                  IOSAudioProviderService.shared.setSessionContext(
                sessionID: sessionID, profileID: routeBinding.profileId, accountScope: routeBinding.accountScope,
                region: routeBinding.region, ownerID: self.audioContextOwnerID,
                engineAttachmentIdentity: attachment, engine: handle
            ) else {
                self.mediaHostComposition?.removeAudioSessionContext(for: handle, binding: routeBinding)
                return
            }
            self.mediaHostSessionBinding = routeBinding
            self.mediaHostSessionEngine = handle
            guard self.audioSourceActive else { return }
            IOSRealtimeAudioService.shared.attach(engine: handle, ownerID: self.audioContextOwnerID)
            await IOSAudioProviderService.shared.refresh(snapshot: AudioConfigurationStore.shared.snapshot)
        }
    }

    func inboxActivityPreview(sessionID: String, through: Int) async throws -> String {
        guard through > 0 else { throw CancellationError() }
        let engine = try await ensureHandle()
        let page = try await engine.assistantActivityPreview(sessionId: sessionID, through: UInt64(through))
        guard self.handle === engine, !Task.isCancelled else { throw CancellationError() }
        return page
    }

    // MARK: handle construction

    /// Build the engine handle once (lazily). Registers the listener so the
    /// adapter can stream events the moment the first turn runs.
    private func ensureHandle() async throws -> MobileEngineHandle {
        guard !isRetiredForReconnect, !isSideChat || !sideEnded else { throw CancellationError() }
        guard !authoringMountAuthorizationPending else {
            throw LocalAppServiceFailure("AUTHORING_PENDING", "The app authoring binding is not ready.")
        }
        guard !isRemoteProjection else { throw RemoteFfiError.NotConnected }
        if let handle { return handle }
        if let handleBuildTask {
            return try await handleBuildTask.value
        }
        // Unknown UUIDs cannot be checked for uniqueness when any catalog is
        // unreadable. Refuse before native construction or bootstrap commands.
        guard admitSessionStartup() else { throw SessionHost.OwnershipError.conflictingOwner }
        guard sessionStartupLease?() ?? true else { throw SessionHost.OwnershipError.conflictingOwner }
        var leaseTransferred = false
        defer { if !leaseTransferred { sessionStartupFinished?() } }

        let listener = EngineListener(source: self)
        // SHIP-BLOCKER #3: register a real permission sink so a tool that needs
        // approval surfaces a prompt instead of hanging the turn forever.
        let permissionSink = EnginePermissionSink(listener: listener)
        let userDirectories = MobileUserStorage.directories()
        // Capture a mode selected before the lazy build in the startup profile.
        let launchConfig = config
        let prepared = try NativeEngineFactory.prepare(.interactive(
            config: launchConfig, listener: listener, permissions: permissionSink
        ))
        let additionalDirectories = config.additionalWorkspaceDirectories
        let userHome = userDirectories.home
        let handleBuilder = self.handleBuilder
        handleBuildAttemptID &+= 1
        let attemptID = handleBuildAttemptID
        let dispatchEvidence = EngineNativeDispatchEvidence()
        nativeDispatchEvidence = dispatchEvidence
        failedNativeSessionID = nil
        failedNativeHandle = nil
        // The task owns the entire session bootstrap and is shared by all
        // callers; the factory runs the blocking constructor on its own thread.
        let mediaHost = mediaHostComposition?.nativeHost
        let buildTask = Task.detached(priority: .userInitiated) {
            [handleBuilder, prepared, mediaHost, dispatchEvidence] in
            let handle = try await NativeEngineFactory.build(
                prepared, mediaHost: mediaHost, interactiveBuilder: handleBuilder,
                onNativeDispatch: { dispatchEvidence.markDispatched() }
            )
            let owner = await handle.workspaceState().sessionId
            do {
                for directory in additionalDirectories where directory == LXISHGuestPaths.home || directory.hasPrefix(LXISHGuestPaths.home + "/") {
                    let native = URL(fileURLWithPath: userHome).appendingPathComponent(String(directory.dropFirst(LXISHGuestPaths.home.count + 1)))
                    var isDirectory: ObjCBool = false
                    if FileManager.default.fileExists(atPath: native.path, isDirectory: &isDirectory), isDirectory.boolValue {
                        try await handle.addWorkspaceDirectory(path: directory, expectedSessionId: owner)
                    }
                }
                // Bootstrap listings are part of construction: never publish a
                // handle that failed halfway through initialization.
                try await handle.submit(command: .listModels)
                try await handle.submit(command: .getConversationControls)
                try await handle.submit(
                    command: .listSessions(limit: EngineConversationSource.completeSessionListLimit, mode: nil)
                )
                // The composer has no static fallback: populate its command
                // palette from the same dynamic registry used for execution.
                try await handle.submit(command: .refreshListings(which: [.slashCommands]))
                // Agent roster is session-scoped and follows the same
                // out-of-band bootstrap path as models/sessions so the picker
                // is populated before the first turn.
                try? await handle.submit(command: .listSessionAgents)
                return handle
            } catch {
                throw HandleBootstrapFailure(underlying: error, sessionID: owner, handle: handle)
            }
        }
        // Share the entire build, identity admission, and publication rather
        // than exposing the raw native handle to concurrent callers.
        let admittedTask = Task { @MainActor [self] in
            defer { sessionStartupFinished?() }
            do {
                let builtHandle = try await buildTask.value
                failedNativeHandle = builtHandle
                let workspace = await builtHandle.workspaceState()
                let builtIdentity = canonicalSessionID(workspace.sessionId)
                if UUID(uuidString: builtIdentity) != nil { failedNativeSessionID = builtIdentity }
                guard !isRetiredForReconnect, handleBuildAttemptID == attemptID else { throw CancellationError() }
                guard admitSessionOwner(workspace.sessionId) else { throw SessionHost.OwnershipError.conflictingOwner }
                handle = builtHandle
                failedNativeHandle = nil
                model.workspaceState = SessionWorkspaceState(sessionId: workspace.sessionId, cwd: workspace.cwd,
                    projectRoot: workspace.projectRoot, additionalDirectories: workspace.additionalDirectories, transcriptPath: workspace.transcriptPath)
                refreshAudioSessionContext()
                VisualizationWebHost.shared.attach(builtHandle.visualizationHost(origin: VisualizationWebHost.origin))
                self.listener = listener
                self.permissionSink = permissionSink
                listener.finishBootstrap()
                handleBuildTask = nil
                refreshBackgroundTasks()
                return builtHandle
            } catch {
                if handleBuildAttemptID == attemptID {
                    handleBuildTask = nil
                }
                if let failure = error as? HandleBootstrapFailure {
                    let identity = canonicalSessionID(failure.sessionID)
                    if UUID(uuidString: identity) != nil { failedNativeSessionID = identity }
                    failedNativeHandle = failure.handle
                    throw failure.underlying
                }
                throw error
            }
        }
        handleBuildTask = admittedTask
        leaseTransferred = true
        return try await admittedTask.value
    }

    /// Build the handle eagerly (independent of the first turn) so the model
    /// catalog populates as soon as the source is shown — the picker shouldn't
    /// have to wait for a sent message to learn the real ids. A build failure is
    /// surfaced as a host error banner; a later `send` will retry via the same
    /// `ensureHandle`.
    func warmUp() {
        guard !isRetiredForReconnect, handle == nil else { return }
        Task { [weak self] in
            guard let self else { return }
            do { _ = try await self.ensureHandle() }
            catch { self.fail(.host, "\(error)") }
        }
    }

    func prepare() async throws {
        _ = try await ensureHandle()
        if sessionOwnerRejected { throw SessionHost.OwnershipError.conflictingOwner }
    }

    /// Retire only an idle owner. The native engine's UUID claim is released
    /// asynchronously after all strong handles and native work have drained.
    func retireForReconnect(allowUnconfirmedAuthoring: Bool = false, allowIncompleteBootstrap: Bool = false) async throws {
        if let retirementTask { return try await retirementTask.value }
        let task = Task { @MainActor [self] in
            try await performRetirement(allowUnconfirmedAuthoring: allowUnconfirmedAuthoring,
                                        allowIncompleteBootstrap: allowIncompleteBootstrap)
        }
        retirementTask = task
        do {
            try await task.value
            retirementTask = nil
        } catch {
            retirementTask = nil
            throw error
        }
    }

    private func performRetirement(allowUnconfirmedAuthoring: Bool, allowIncompleteBootstrap: Bool) async throws {
        if isRetiredForReconnect {
            try finishRetiringNativeHandle()
            return
        }
        await listener?.waitUntilIdle()
        guard (!allowUnconfirmedAuthoring || hasUnconfirmedAuthoringOwner), !hasLiveSideChats,
              workspaceMutationsInFlight == 0, ownerCommandsInFlight == 0,
              !promptAdmissionPending, !durableLookupPending, durableCleanupPending.isEmpty,
              ConversationSourceReplacementPolicy.allowsReplacement(
                of: model, hasActiveRealtimeAudio: hasActiveRealtimeAudio,
                allowUnconfirmedAuthoring: allowUnconfirmedAuthoring,
                allowPendingSessionTransition: allowIncompleteBootstrap) else {
            throw NSError(domain: "ConversationSourceReplacement", code: 1,
                userInfo: [NSLocalizedDescriptionKey: String(localized: "chat_error_finish_background_turn_first")])
        }
        isRetiredForReconnect = true
        pendingTaskReads.values.forEach { $0.finish() }
        pendingTaskReads.removeAll()
        let audioTask = audioContextTask
        let buildTask = handleBuildTask
        handleBuildAttemptID &+= 1
        handleBuildTask = nil
        buildTask?.cancel()
        audioContextGeneration &+= 1
        audioContextTask?.cancel()
        audioContextTask = nil
        setSettingsActive(false)
        listener?.detachSource()
        listener = nil
        permissionSink = nil
        externalEventHandler = nil
        await audioTask?.value
        if let buildTask { _ = try? await buildTask.value }
        // A detached builder can finish after retirement began. Drain its
        // actual attachment before releasing the last Swift handle reference.
        try finishRetiringNativeHandle()
    }

    private func finishRetiringNativeHandle() throws {
        if let engine = handle ?? failedNativeHandle ?? mediaHostSessionEngine {
            #if DEBUG
            if let mediaDrainForTesting {
                try mediaDrainForTesting.begin(engine)
            } else if let mediaHost = mediaHostComposition?.nativeHost {
                try mediaHost.beginEngineAttachmentDrain(engine: engine)
            }
            #else
            if let mediaHost = mediaHostComposition?.nativeHost {
                try mediaHost.beginEngineAttachmentDrain(engine: engine)
            }
            #endif
        }
        if let mediaHostSessionBinding, let mediaHostSessionEngine {
            mediaHostComposition?.removeAudioSessionContext(
                for: mediaHostSessionEngine, binding: mediaHostSessionBinding)
        }
        mediaHostSessionBinding = nil
        mediaHostSessionEngine = nil
        handle = nil
        failedNativeHandle = nil
    }

    /// Refresh the real session catalog (drawer-open). Builds the handle if
    /// needed — `ensureHandle` already submits `listSessions` on first build,
    /// so the extra submit on a fresh build is a harmless idempotent refresh;
    /// on an existing handle it re-pulls so the drawer reflects sessions
    /// created since the handle was built. A build/submit failure surfaces as
    /// a host error banner.
    func listSessions() {
        guard !isSideChat, !isRetiredForReconnect else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                let handle = try await self.ensureHandle()
                try await handle.submit(
                    command: .listSessions(limit: Self.completeSessionListLimit, mode: nil)
                )
            } catch {
                self.fail(.host, "\(error)")
            }
        }
    }

    // Closing the inspector must not reassign an in-flight chunk to the next
    // offset. Keep the read until the host replies, even if the view disappears.
    private final class TaskRead {
        var previous: TaskOutputSnapshot?
        let stream = AsyncStream<TaskOutputSnapshot>.makeStream(bufferingPolicy: .bufferingNewest(1))
        var waiter: AsyncStream<Void>.Continuation?

        func finish() {
            stream.continuation.finish()
            waiter?.finish()
        }
    }
    private var pendingTaskReads: [String: TaskRead] = [:]
    private var taskListRefresh: BackgroundTaskListRefresh?
    private var taskMessagesInFlight: Set<String> = []

    private func ownsTurnFiles(_ id: String, epoch: UInt64) -> Bool {
        !Task.isCancelled && !sessionOwnerRejected && !isSideChat && !isRemoteProjection &&
            !isRetiredForReconnect && hasConfirmedSessionState && sessionEpoch == epoch &&
            currentTurnId == nil && !model.isCancelling && !model.streaming && !model.slashCommandPending &&
            !model.authoringBindingPending && !model.sessionTransitionPending &&
            model.selectedAgentID == ConversationModel.mainAgentID && canonicalSessionID(model.activeSessionId) == id
    }

    func turnFileSnapshots(sessionID: String) async -> [ConversationTurnRecovery] {
        let epoch = sessionEpoch
        guard let handle, ownsTurnFiles(sessionID, epoch: epoch) else { return [] }
        let entries = await handle.turnFileSnapshots(expectedSessionId: sessionID)
        guard self.handle === handle, ownsTurnFiles(sessionID, epoch: epoch) else { return [] }
        return entries.map {
            ConversationTurnRecovery(id: $0.token, files: $0.files, action: $0.action, session: sessionID, epoch: epoch)
        }
    }

    func applyTurnFileAction(_ entry: ConversationTurnRecovery) async -> String {
        guard let handle, ownsTurnFiles(entry.session, epoch: entry.epoch),
              let undo = entry.direction(session: canonicalSessionID(model.activeSessionId), epoch: sessionEpoch)
        else { return "unavailable" }
        let result = await handle.applyTurnFileAction(expectedSessionId: entry.session, token: entry.id, undo: undo)
        guard self.handle === handle, ownsTurnFiles(entry.session, epoch: entry.epoch) else { return "unavailable" }
        return result
    }

    func readTaskOutput(_ taskID: String, previous: TaskOutputSnapshot?) async -> TaskOutputSnapshot? {
        let epoch = sessionEpoch
        let session = model.activeSessionId
        func current() -> Bool {
            !Task.isCancelled && !sessionOwnerRejected && !isSideChat && !isRetiredForReconnect && epoch == sessionEpoch &&
                session == model.activeSessionId && !model.sessionTransitionPending &&
                model.backgroundTasks.contains(where: { $0.id == taskID })
        }
        guard current() else { return nil }
        let read = TaskRead()
        let (drain, signal) = AsyncStream<Void>.makeStream()
        let timeout = Task {
            try? await Task.sleep(for: .seconds(10))
            if !Task.isCancelled { signal.finish(); read.stream.continuation.finish() }
        }
        defer {
            timeout.cancel()
            read.previous = nil
            read.stream.continuation.finish()
        }
        if let prior = pendingTaskReads[taskID] {
            prior.waiter?.finish()
            prior.waiter = signal
            for await _ in drain {}
            guard current(), pendingTaskReads[taskID] == nil else { return nil }
        }
        read.previous = previous
        pendingTaskReads[taskID] = read
        let offset = previous?.nextOffset ?? 0
        Task { [weak self] in
            guard let self else { read.finish(); return }
            do {
                try await self.submitCommand(.taskOutput(taskId: taskID, offset: offset),
                    expectedSessionEpoch: epoch, beforePromptDispatch: {
                        current() && self.pendingTaskReads[taskID] === read
                    })
            } catch {
                if self.pendingTaskReads[taskID] === read { self.pendingTaskReads[taskID] = nil }
                read.finish()
            }
        }
        for await snapshot in read.stream.stream { return current() ? snapshot : nil }
        return nil
    }

    func canMessageTask(_ taskID: String) -> Bool {
        !isSideChat && !isRemoteProjection && isAvailableForPrompts &&
            !model.sessionTransitionPending && !model.isSelectedAgentReadOnly &&
            model.backgroundTasks.contains { $0.id == taskID && $0.canMessage }
    }

    func sendTaskMessage(_ taskID: String, message: String) async throws {
        let epoch = sessionEpoch
        let session = model.activeSessionId
        func current() -> Bool { session == model.activeSessionId && epoch == sessionEpoch && canMessageTask(taskID) }
        guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              current(), taskMessagesInFlight.insert(taskID).inserted else { throw CancellationError() }
        defer { taskMessagesInFlight.remove(taskID) }
        try await submitCommand(.taskMessage(taskId: taskID, message: message),
                                expectedSessionEpoch: epoch, beforePromptDispatch: current)
        if current() { refreshBackgroundTasks() }
    }

    func stopBackgroundTask(_ taskID: String) async throws {
        let epoch = sessionEpoch
        let session = model.activeSessionId
        func current() -> Bool {
            !sessionOwnerRejected && !isSideChat && !isRetiredForReconnect && !model.sessionTransitionPending &&
                session == model.activeSessionId && epoch == sessionEpoch &&
                model.backgroundTasks.contains(where: { $0.id == taskID && $0.status.requiresExecutionLease })
        }
        guard current() else { throw CancellationError() }
        try await submitCommand(.taskStop(taskId: taskID), expectedSessionEpoch: epoch, beforePromptDispatch: current)
        if epoch == sessionEpoch && !isRetiredForReconnect && !sessionOwnerRejected { refreshBackgroundTasks() }
    }

    /// Pull the background-task rows (out-of-band, like `listSessions`).
    /// Each row lands on `apply` as a `TaskRow` event → the pinned panel.
    /// Uses the live handle in production, while allowing the injected
    /// command submitter to keep this path covered by hermetic tests.
    /// Neither route triggers an engine build.
    func refreshBackgroundTasks() {
        guard !isSideChat, !sessionOwnerRejected, !isRetiredForReconnect else { return }
        guard handle != nil || testCommandSubmitter != nil else { return }
        let refresh = BackgroundTaskListRefresh(epoch: sessionEpoch)
        taskListRefresh = refresh
        Task { [weak self] in
            guard let self, self.taskListRefresh?.requestID == refresh.requestID else { return }
            do {
                try await self.submitCommand(.taskList(statusFilter: nil, requestId: refresh.requestID),
                    expectedSessionEpoch: refresh.epoch)
            } catch {
                if self.taskListRefresh?.requestID == refresh.requestID { self.taskListRefresh = nil }
            }
        }
    }

    /// Upsert one background-task row. `description: nil` keeps whatever
    /// text is already known (a status push carries no description).
    private func upsertBackgroundTask(
        id: String,
        description: String?,
        status: BackgroundTaskSnapshot.Status,
        startedAtMs: UInt64? = nil,
        errorText: String? = nil,
        taskType: String? = nil,
        allowRestart: Bool = false
    ) {
        let reason = errorText.flatMap { $0.isEmpty ? nil : $0 }
        if let index = model.backgroundTasks.firstIndex(where: { $0.id == id }) {
            if let taskType { model.backgroundTasks[index].taskType = taskType }
            if allowRestart || !(model.backgroundTasks[index].status.isTerminal && !status.isTerminal) {
                model.backgroundTasks[index].status = status
                if allowRestart && !status.isTerminal { model.backgroundTasks[index].errorText = nil }
            }
            if let description, !description.isEmpty {
                model.backgroundTasks[index].descriptionText = description
            }
            model.backgroundTasks[index].startedAtMs = startedAtMs ?? model.backgroundTasks[index].startedAtMs
            // Never clear a reason already learned from the other source
            // (`TaskRow` backfill vs. the `TaskStatusChanged` push) — only
            // ever fill it in.
            if let reason {
                model.backgroundTasks[index].errorText = reason
            }
        } else {
            model.backgroundTasks.append(BackgroundTaskSnapshot(
                id: id,
                descriptionText: description ?? "",
                status: status,
                startedAtMs: startedAtMs,
                errorText: reason,
                taskType: taskType
            ))
        }
    }

    private static func backgroundTaskStatus(
        _ status: TaskStatusDto
    ) -> BackgroundTaskSnapshot.Status? {
        switch status {
        case .pending: return .pending
        case .running: return .running
        case .paused: return .paused
        case .completed: return .completed
        case .failed: return .failed
        case .cancelled: return .cancelled
        @unknown default: return nil
        }
    }

    /// Pull the engine's real MCP server listing (out-of-band, like
    /// `listSessions`). The `McpServers` reply lands on `apply` → `model.mcpServers`.
    func refreshMcpServers() {
        guard !isSideChat else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                let handle = try await self.ensureHandle()
                try await handle.submit(command: .refreshListings(which: [.mcp]))
            } catch {
                self.fail(.host, "\(error)")
            }
        }
    }

    // MARK: session agents

    /// Pull the roster for the currently active session. Agent state is
    /// deliberately separate from the main turn stream so opening the
    /// picker never starts or interrupts a turn.
    func listSessionAgents() {
        guard !isSideChat else { return }
        guard !model.activeSessionId.isEmpty else { return }
        let requestSessionID = model.activeSessionId
        Task { [weak self] in
            guard let self else { return }
            guard self.model.activeSessionId == requestSessionID,
                  !self.model.sessionTransitionPending else { return }
            do {
                let handle = try await self.ensureHandle()
                guard self.model.activeSessionId == requestSessionID,
                      !self.model.sessionTransitionPending else { return }
                try await handle.submit(command: .listSessionAgents)
            } catch {
                // Listing failures must not overwrite a transcript load
                // error (or a newer request). The next picker open retries.
            }
        }
    }

    /// Select a root/child agent. Child selection is read-only; the
    /// transcript is loaded lazily the first time it is requested.
    func selectAgent(_ id: String) {
        guard id == ConversationModel.mainAgentID
            || model.agentSummaries.contains(where: { $0.id == id })
        else { return }
        model.markAgentTranscriptLoading(id, sessionID: model.activeSessionId)
        guard id != ConversationModel.mainAgentID else { return }
        if model.agentTranscripts[id]?.loaded == true { return }
        loadSessionAgentTranscript(id)
    }

    func loadSessionAgentTranscript(_ id: String) {
        guard id != ConversationModel.mainAgentID, !id.isEmpty,
              !model.activeSessionId.isEmpty
        else { return }
        let requestSessionID = model.activeSessionId
        let requestKey = model.markAgentTranscriptLoading(id, sessionID: requestSessionID)
        Task { [weak self] in
            guard let self else { return }
            guard self.model.activeSessionId == requestSessionID,
                  self.model.selectedAgentID == id else { return }
            do {
                let handle = try await self.ensureHandle()
                guard self.model.activeSessionId == requestSessionID,
                      self.model.selectedAgentID == id else { return }
                try await handle.submit(command: .loadSessionAgentTranscript(agentId: id))
            } catch {
                self.model.failAgentTranscript(
                    id,
                    sessionID: requestSessionID,
                    message: String(describing: error),
                    requestKey: requestKey
                )
            }
        }
    }

    // MARK: inbound-event application (called on the main actor)

    private static func agentSummary(from dto: SessionAgentSummaryDto) -> ConversationAgentSummary {
        let summary = ConversationAgentSummary(
            id: dto.agentId,
            name: dto.agentId == ConversationModel.mainAgentID
                ? ConversationAgentSummary.main.name
                : displayText(dto.name),
            agentType: dto.agentType,
            model: dto.model,
            modelProfile: dto.modelProfile,
            status: dto.status,
            latestActivity: dto.agentId == ConversationModel.mainAgentID
                ? nil
                : dto.latestActivity.map(displayText),
            updatedAtMs: dto.updatedAtMs ?? 0,
            reportDelivery: dto.reportDelivery
        )
        return ConversationModel.normalizedAgentSummaryForSource(summary)
    }

    private static func displayText(_ text: ClientTextDto) -> String {
        String(decoding: text.codeUnits, as: UTF16.self)
    }

    private func applyAgentTranscript(
        sessionID: String,
        agentId: String,
        rows: [SessionAgentMessageRowDto],
        nextMessageIndex watermark: UInt64,
        revision: UInt64
    ) {
        guard agentId != ConversationModel.mainAgentID else { return }
        guard sessionID == model.activeSessionId else { return }
        // Deleted rows leave gaps in the host's numbering, so the position in
        // the array is not the wire index.
        let existing = model.agentTranscripts[agentId]
        let tombstones = existing?.tombstones ?? []
        var seenIDs = Set<String>()
        var seenPositions = Set<UInt64>()
        guard rows.allSatisfy({ row in
            !row.messageUuid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                row.messageIndex < watermark && seenPositions.insert(row.messageIndex).inserted &&
                seenIDs.insert(row.messageUuid).inserted
        }) else {
            if model.isAgentTranscriptLoading {
                model.failAgentTranscript(agentId, sessionID: sessionID, message: String(localized: "chat_agent_load_failed"))
            }
            return
        }
        let rows = rows.filter { !tombstones.contains($0.messageUuid) }.sorted { $0.messageIndex < $1.messageIndex }
        let messages = rows.map(\.message)
        if let current = model.agentTranscripts[agentId],
           current.loaded,
           revision <= current.revision || watermark < current.nextMessageIndex {
            // A reply from an older load request arrived after a newer
            // snapshot. The engine revision counts raw transcript records,
            // including hidden/lifecycle entries, so it remains monotonic
            // even when two snapshots expose the same visible message
            // count. The visible watermark is a second independent fence:
            // live indexed rows advance it without advancing the raw
            // revision, so a delayed full reply must never move it back.
            // Equality remains allowed for a higher-revision compaction
            // update whose renderable details changed in place.
            return
        }
        let restored = Self.restoredTranscript(
            from: messages,
            sessionID: sessionID,
            identityPrefix: "\(sessionID)|agent|\(agentId)",
            agentRows: rows
        )
        var transcript = ConversationAgentTranscript(
            rows: Dictionary(uniqueKeysWithValues: rows.map { ($0.messageIndex, $0) }),
            tombstones: tombstones,
            messages: restored.messages,
            items: restored.items,
            details: restored.details,
            nextMessageIndex: watermark,
            revision: revision,
            loaded: true
        )
        // Rows received while loading already live in the transcript. Replay
        // only the host-indexed tail outside the snapshot's exclusive watermark.
        var index = ConversationAgentTranscriptIndex(transcript)
        if let existing, !existing.loaded {
            for row in existing.rows.values.sorted(by: { $0.messageIndex < $1.messageIndex })
                where row.messageIndex >= watermark && !tombstones.contains(row.messageUuid)
                    && !index.rowIDs.contains(row.messageUuid) {
                _ = appendAgentRow(row, sessionID: sessionID, agentID: agentId, transcript: &transcript, index: &index)
            }
        }
        model.setAgentTranscript(agentId, transcript: transcript, index: index, sessionID: sessionID)
    }

    private func appendAgentRow(
        _ row: SessionAgentMessageRowDto, sessionID: String, agentID: String,
        transcript: inout ConversationAgentTranscript, index: inout ConversationAgentTranscriptIndex
    ) -> String? {
        let message = row.message
        let incoming = Self.restoredTranscript(
            from: [message], sessionID: sessionID, identityPrefix: "\(sessionID)|agent|\(agentID)",
            agentRows: [row], finalizeOrphans: false
        )
        for message in incoming.messages where index.messageIDs.insert(message.id).inserted {
            transcript.messages.append(message)
        }
        let starts = Set(message.blocks.compactMap { block -> String? in
            if case let .toolUse(id, _, _, _) = block { return id }
            return nil
        })
        for var item in incoming.items {
            if case var .run(run) = item {
                // A single result envelope can answer multiple earlier runs.
                // Keep each result (including images and agent ID)
                // at its own invocation and leave any orphan at its wire position.
                var consumed = Set<String>()
                for var result in run.tools where !starts.contains(result.id) {
                    guard let offset = index.pendingRunByTool[result.id],
                          case var .run(owner) = transcript.items[offset],
                          let slot = owner.tools.lastIndex(where: { $0.id == result.id }) else { continue }
                    let start = owner.tools[slot]
                    if result.tool.isEmpty { result.tool = start.tool }
                    result.header = result.header ?? start.header
                    result.planDocument = result.planDocument ?? start.planDocument
                    result.inputSummary = result.inputSummary ?? start.inputSummary
                    result.elapsedMs = result.elapsedMs ?? start.elapsedMs
                    owner.tools[slot] = result
                    if owner.status == .running && !owner.tools.contains(where: { $0.status == .running }) {
                        owner.status = .completed
                    }
                    transcript.items[offset] = .run(owner)
                    index.pendingRunByTool[result.id] = nil
                    consumed.insert(result.id)
                }
                if !consumed.isEmpty {
                    run.tools.removeAll { consumed.contains($0.id) }
                    run.activities.removeAll { activity in
                        if case let .tool(id) = activity { return consumed.contains(id) }
                        return false
                    }
                    if run.activities.isEmpty && run.tools.isEmpty { continue }
                    item = .run(run)
                }
            }
            if index.itemIDs.insert(item.id).inserted {
                index.indexItem(item, at: transcript.items.count)
                transcript.items.append(item)
            }
        }
        transcript.details.merge(incoming.details) { _, new in new }
        transcript.rows[row.messageIndex] = row
        index.rowIDs.insert(row.messageUuid)
        transcript.nextMessageIndex = max(transcript.nextMessageIndex, row.messageIndex + 1)
        return incoming.messages.last?.text
    }

    private func retractAgentMessage(agentId: String, uuid: String) {
        guard agentId != ConversationModel.mainAgentID, !uuid.isEmpty else { return }
        let sessionID = model.activeSessionId
        var changed = false
        model.updateAgentTranscript(agentId) { transcript, index in
            guard transcript.tombstones.insert(uuid).inserted else { return }
            let matches = transcript.rows.filter { $0.value.messageUuid == uuid }
            guard !matches.isEmpty else { return }
            changed = true
            for key in matches.keys { transcript.rows.removeValue(forKey: key) }
            let rows = transcript.rows.values.sorted { $0.messageIndex < $1.messageIndex }
            let restored = Self.restoredTranscript(from: rows.map(\.message), sessionID: sessionID,
                identityPrefix: "\(sessionID)|agent|\(agentId)", agentRows: rows)
            transcript.messages = restored.messages
            transcript.items = restored.items
            transcript.details = restored.details
            index = ConversationAgentTranscriptIndex(transcript)
        }
        if changed { model.refreshRetractedAgentActivity(agentId) }
    }

    private func appendAgentMessage(agentId: String, row: SessionAgentMessageRowDto) {
        guard agentId != ConversationModel.mainAgentID else { return }
        guard model.agentTranscripts[agentId]?.tombstones.contains(row.messageUuid) != true else { return }
        let sessionID = model.activeSessionId
        guard !sessionID.isEmpty, row.messageIndex < UInt64.max,
              !row.messageUuid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        var latestText: String?
        var accepted = false
        model.updateAgentTranscript(agentId) { transcript, index in
            guard transcript.rows[row.messageIndex] == nil,
                  !index.rowIDs.contains(row.messageUuid),
                  !transcript.loaded || row.messageIndex >= transcript.nextMessageIndex else { return }
            accepted = true
            latestText = appendAgentRow(row, sessionID: sessionID, agentID: agentId,
                                        transcript: &transcript, index: &index)
        }
        guard accepted else { return }
        let activity = latestText?
            .split(whereSeparator: { $0 == "\n" || $0 == "\r" })
            .first
            .map(String.init)
        let summary = model.agentSummaries.first(where: { $0.id == agentId })
            ?? ConversationAgentSummary(
                id: agentId,
                name: agentId,
                agentType: "unknown",
                status: "working"
            )
        // Transcript delivery has no engine lifecycle timestamp. Preserve
        // the authoritative status and clock: a delayed message must not
        // outrank a terminal update or resurrect an already finished agent.
        model.upsertAgentSummary(ConversationAgentSummary(
            id: summary.id,
            name: summary.name,
            agentType: summary.agentType,
            model: summary.model,
            modelProfile: summary.modelProfile,
            status: summary.status,
            latestActivity: activity ?? summary.latestActivity,
            updatedAtMs: summary.updatedAtMs,
            reportDelivery: summary.reportDelivery
        ))
    }

    private func refreshSessionAgentsAfterTransition() {
        guard !isSideChat else { return }
        guard let handle else { return }
        Task { [handle] in
            try? await handle.submit(command: .listSessionAgents)
        }
    }

    private static func isTerminalRecoveryState(_ state: TurnRecoveryStateDto) -> Bool {
        switch state {
        case .completed, .failed, .cancelled:
            return true
        case .running, .waitingForUser, .pausedRecoverable:
            return false
        @unknown default:
            return false
        }
    }

    private enum PauseAcknowledgementError: LocalizedError {
        case invalidated
        case recoveryState(TurnRecoveryStateDto)
        case timedOut(turnID: UInt64)

        var errorDescription: String? {
            switch self {
            case .invalidated:
                return "PauseTurn was invalidated by a session transition"
            case let .recoveryState(state):
                return "PauseTurn was not acknowledged: \(String(describing: state))"
            case let .timedOut(turnID):
                return "PauseTurn was not acknowledged for turn \(turnID)"
            }
        }
    }

    /// A pause acknowledgement is a REMOTE event, not a command result:
    /// `submitCommand` returning proves only that the host accepted the
    /// command. `MobileHost::pause_active_turn` answers a request whose
    /// turn id is no longer the active one with `Ok(())` and emits NOTHING,
    /// so the continuation parked in `pauseAcknowledgements` would never be
    /// resumed and the submit `catch` never runs. Because
    /// `pauseAcknowledgements.isEmpty` gates `startNewConversation`,
    /// `send`, `openSession` and `resumeSession` — and the only drain
    /// (`invalidateTurnContext`) is reachable only through those same
    /// blocked entry points — one unacknowledged pause bricked the app for
    /// the rest of the session. Bound the wait exactly the way
    /// `waitForCancellationAcknowledgement` bounds cancel.
    private static let pauseAcknowledgementTimeout: TimeInterval = 5

    /// Fail every continuation still parked on `token` once the deadline
    /// passes. A late `PausedRecoverable` snapshot is then a no-op:
    /// `resolvePauseAcknowledgements` finds no entry and returns.
    private func armPauseAcknowledgementDeadline(token: ConversationTurnToken) {
        Task { @MainActor [weak self] in
            try? await Task.sleep(
                nanoseconds: UInt64(Self.pauseAcknowledgementTimeout * 1_000_000_000)
            )
            guard let self, self.pauseAcknowledgements[token] != nil else { return }
            let error = PauseAcknowledgementError.timedOut(turnID: token.clientTurnId)
            if self.activeConversationTurnToken == token {
                // Same posture as a rejected submit: the turn stays owned
                // and the host failure is visible, rather than an unknown
                // state being laundered into Cancelled.
                self.model.error = ConversationError(
                    kind: .host,
                    message: error.localizedDescription
                )
            }
            self.resolvePauseAcknowledgements(token: token, result: .failure(error))
        }
    }

    private enum CancellationAcknowledgementError: LocalizedError {
        case timedOut(turnID: UInt64)

        var errorDescription: String? {
            switch self {
            case let .timedOut(turnID):
                return "Cancel was not terminally acknowledged for turn \(turnID)"
            }
        }
    }

    private func resolvePauseAcknowledgements(
        token: ConversationTurnToken,
        result: Result<Void, Error>
    ) {
        guard let continuations = pauseAcknowledgements.removeValue(forKey: token) else {
            return
        }
        for continuation in continuations {
            continuation.resume(with: result)
        }
    }

    private func waitForCancellationAcknowledgement(
        _ operation: CancellationOperation
    ) async throws -> CancellationAcknowledgement {
        let turnID = operation.turnId
        let token = ConversationTurnToken(clientTurnId: turnID, sessionEpoch: operation.epoch)
        func acknowledgement() -> CancellationAcknowledgement? {
            if terminalRecoveryStates[turnID].map(Self.isTerminalRecoveryState) == true {
                return .terminal
            }
            guard cancellationOperation?.id == operation.id,
                  activeConversationTurnToken == token,
                  let original = originalPrompts[token], cancelledBeforeAdmission.contains(token),
                  original.item.sessionID == operation.sessionID,
                  durableCheckpointOwners[turnID] == operation.sessionID,
                  original.engineIdentity == operation.engineIdentity,
                  handle.map(ObjectIdentifier.init) == operation.engineIdentity,
                  model.activeSessionId.isEmpty ||
                    canonicalSessionID(model.activeSessionId) == operation.sessionID else { return nil }
            return .notAdmitted
        }
        if let result = acknowledgement() { return result }
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            try await Task.sleep(nanoseconds: 10_000_000)
            if let result = acknowledgement() { return result }
        }
        throw CancellationAcknowledgementError.timedOut(turnID: turnID)
    }

    private static func reasoningID(_ selection: ReasoningSelectionDto) -> String {
        switch selection {
        case .automatic: return "automatic"
        case .disabled: return "disabled"
        case .enabled: return "enabled"
        case let .level(id): return id
        case let .tokenBudget(tokens): return "budget:\(tokens)"
        }
    }

    private static func lowerModelRuntimeDetails(_ dto: ModelDetailsDto) -> ModelRuntimeDetails {
        ModelRuntimeDetails.from(dto)
    }

    private static func lowerProviderCatalogEntry(
        _ dto: ProviderModelCatalogEntryDto
    ) -> ProviderCatalogEntry {
        let presetID = dto.providerId == "gemini" ? "google" : dto.providerId
        let preset = Presets.llm.first(where: { $0.id == presetID })
        let loweredModels = dto.models.map(Self.lowerModelRuntimeDetails)
        return ProviderCatalogEntry(
            id: presetID,
            displayName: dto.providerLabel,
            baseURL: dto.definition?.baseUrl ?? preset?.defaultUrl ?? "",
            protocolName: dto.definition?.protocol ?? preset?.sub ?? "",
            authName: dto.definition?.auth ?? "",
            credentialEnv: dto.definition?.credentialEnv,
            models: loweredModels.map(\.modelId),
            modelDetails: Dictionary(uniqueKeysWithValues: loweredModels.map { ($0.reference, $0) })
        )
    }

    private static func controlsState(from dto: ConversationControlsDto) -> ConversationControlsState {
        let reasoningOptions = dto.reasoning.spec.options.map { option in
            let id = reasoningID(option.selection)
            return ConversationReasoningOption(
                id: id,
                title: id.hasPrefix("budget:") ? "Token budget" : (id == "automatic" ? "Auto" : id.capitalized),
                isBudget: id.hasPrefix("budget:"),
                persistable: option.persistable
            )
        }
        let budget = dto.reasoning.spec.budgetRange.map {
            ClosedRange(uncheckedBounds: (lower: $0.minTokens, upper: $0.maxTokens))
        }
        return ConversationControlsState(
            qualifiedModel: dto.qualifiedModel,
            requestedPermission: dto.permission.requested,
            effectivePermission: dto.permission.effective,
            permissionOptions: dto.permission.options.map {
                ConversationPermissionOption(
                    id: $0.mode,
                    available: $0.available,
                    disabledReason: $0.disabledReason?.code
                )
            },
            requestedReasoning: reasoningID(dto.reasoning.requested),
            effectiveReasoning: reasoningID(dto.reasoning.effective),
            reasoningOptions: reasoningOptions,
            budgetRange: budget,
            providerDefault: reasoningID(dto.reasoning.spec.providerDefault),
            forcedReasoning: dto.reasoning.spec.forcedReasoning,
            editable: dto.reasoning.spec.editable,
            disabledReason: dto.reasoning.spec.disabledReason?.code
        )
    }

    private func applyControlsSnapshot(_ dto: ConversationControlsDto) {
        guard model.activeModelId.isEmpty || model.activeModelId == dto.qualifiedModel else {
            return
        }
        // Bootstrap and model changes can deliver the previous Plan value
        // while a request is in flight. Only its target unlocks the composer.
        model.planActive = dto.planActive
        if !isSideChat, !dto.planActive, let policy = dto.proactivity, policy.optedIn || policy.optInAvailable {
            model.proactivity = ConversationProactivity(optedIn: policy.optedIn, selectorGate: policy.selectorGate,
                optInAvailable: policy.optInAvailable, level: policy.level)
        } else {
            model.proactivity = nil
        }
        if let request = pendingPlanMode, request.epoch == sessionEpoch, request.enabled == dto.planActive {
            pendingPlanMode = nil
        }
        let snapshot = Self.controlsState(from: dto)
        model.controls = snapshot
        model.requestedPermissionMode = snapshot.requestedPermission
        model.effectivePermissionMode = snapshot.effectivePermission
        model.reasoningSelection = snapshot.effectiveReasoning
        model.reasoningOptions = snapshot.reasoningOptions.map(\.id)
        model.reasoningOptionDetails = snapshot.reasoningOptions
        model.reasoningDisabledReason = snapshot.disabledReason
        model.permissionOptions = snapshot.permissionOptions
        model.controlsPending = false
        model.controlsError = nil
    }

    /// Map one inbound `ClientEvent` onto the published state.
    func apply(_ event: ClientEvent) {
        guard !sideEnded else { return }
        if case let .sideChatEnded(sideID) = event {
            sideChats.removeEnded(sideID)
            return
        }
        if isSideChat, currentTurnId == nil, case let .turnStarted(reportedTurnID) = event {
            let turnID = reportedTurnID ?? nextTurnId
            currentTurnId = turnID
            activeTurnEpoch = sessionEpoch
            model.activeTurnToken = ConversationTurnToken(clientTurnId: turnID, sessionEpoch: sessionEpoch)
            nextTurnId = turnID == UInt64.max ? 1 : turnID + 1
        }
        if Self.settingsOwner === self {
            DesktopSettingsRepository.shared.consume(event)
        }
        externalEventHandler?(event)
        for listener in mentionListeners.values { listener(event) }
        switch event {
        case .textDelta, .thinkingDelta, .toolUseStarted, .turnEnded, .error:
            if acceptTurnEvent(event), let index = activeRunItemIndex,
               model.items.indices.contains(index), case let .run(run) = model.items[index], run.retry != nil {
                updateActiveRun { $0.retry = nil }
                model.statusLine = nil
            }
        default: break
        }
        switch event {
        case .turnStarted:
            guard acceptTurnEvent(event) else { return }
            serverFallbackModel = nil
            failedAPITurn = nil
            model.creditsExhausted = false
            model.promptSuggestion = nil
            model.promptSuggestionSourceCodeUnits = nil
            model.promptSuggestionUuid = nil
            model.suggestionTurn &+= 1
            assistantRowsByIdentity = [:]
            assistantReasoningByIdentity = [:]
            assistantRowsByBlock = [:]
            assistantOrderedRowsByIdentity = [:]
            currentAssistantBlockKey = nil
            pendingContinuationText = nil
            currentResponseReasoningIDs = []
            pendingAssistantIdentity = nil
            if let currentTurnId {
                executorOwnedTurnID = currentTurnId
            }
            if let pendingSlashPrompt { appendMessage(pendingSlashPrompt) }
            model.slashCommandPending = false
            pendingSlashRaw = nil
            pendingSlashPrompt = nil
            model.streaming = true
            model.updateMainAgent(status: "working", latestActivity: String(localized: "chat_working"))
            model.notice = nil
            streamingIndex = nil
            streamingItemIndex = nil
            currentResponseMessageIDs = []
            updateActiveRun {
                $0.status = .running
                $0.retry = nil
            }

        case let .slashCommandResult(turnId, display, isError):
            let displayText = display.displayText
            if let id = turnId, let raw = pendingGoalClears.removeValue(forKey: id) {
                appendMessage(Message(role: .user, text: raw))
                if !displayText.isEmpty {
                    model.items.append(.commandOutput(ConversationCommandOutput(
                        id: "slash-\(sessionEpoch)-\(id)", command: raw, text: displayText, isError: isError
                    )))
                }
                return
            }
            guard let token = activeConversationTurnToken,
                  turnId == nil || turnId == token.clientTurnId
            else { return }
            guard let raw = pendingSlashRaw else { return }
            let inMessages = SlashMessagePlacement.echoesRequest(raw)
            if isError { restoreFailedSideSubmission() }
            else { pendingSideInput = nil }
            if Self.isCompactSlash(raw) {
                if case .completed = model.compactionStatus {
                    // The authoritative CompactionCompleted metrics arrived first.
                } else if !isError && displayText.hasPrefix("Compacted") {
                    model.contextUsage = nil
                    model.compactionStatus = .completed(
                        messagesBefore: nil,
                        messagesAfter: nil,
                        bytesSaved: nil
                    )
                } else {
                    model.compactionStatus = .failed(detail: displayText)
                }
            }
            let output = ConversationCommandOutput(
                id: "slash-\(token.sessionEpoch)-\(token.clientTurnId)", command: raw, text: displayText, isError: isError
            )
            if inMessages {
                if raw.split(whereSeparator: \.isWhitespace).first?.lowercased() == "/fusion" {
                    if !displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        appendMessage(Message(role: .ai, text: displayText, isNotice: true))
                    }
                } else {
                    model.items.append(.commandOutput(output))
                }
            } else {
                model.commandResult = displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : output
            }
            model.streaming = false
            model.slashCommandPending = false
            model.statusLine = nil
            model.updateMainAgent(
                status: isError ? "failed" : "idle",
                latestActivity: isError ? displayText : String(localized: "chat_completed")
            )
            // A CLI slash turn ends HERE — there is no TurnEnded for it — so
            // it must settle its run the way `.turnEnded` does. Without this
            // the run card stays `.running` forever and, because
            // `clearTurnPointers` drops the active-run pointer on the next
            // line, nothing can ever settle it again: the conversation keeps
            // claiming `requiresBackgroundExecution` for the rest of the
            // session. `/compact` made it visible (the compaction card
            // finishes while the lease does not), but every CLI slash
            // command leaked the same way.
            //
            // Guarded on an EXISTING run: `finishActiveRun` goes through
            // `updateActiveRun` -> `ensureActiveRun`, which CREATES a run
            // when there is none. A locally-handled slash command has no
            // run, and settling one into existence appended a spurious run
            // card after the command output.
            if activeRunItemIndex.map({ model.items.indices.contains($0) }) == true {
                finishActiveRun(isError ? .failed : .completed)
            }
            publishActiveTurnCompletion(isError ? .failed : .completed)
            clearTurnPointers(keepEpoch: false)
            requestSessionCatalogRefreshAfterSettledTurn()

        case let .queryModelChange(toModel):
            guard acceptTurnEvent(event) else { return }
            serverFallbackModel = toModel.isEmpty ? nil : toModel

        case let .sessionStorageState(diskFull):
            model.storagePaused = diskFull

        case let .terminalApiError(status, _, _):
            guard acceptTurnEvent(event), let token = activeConversationTurnToken else { return }
            failedAPITurn = token
            model.creditsExhausted = isCreditExhaustion(status: status, diagnostic: finalAssistantTextForActiveTurn())
            // Do not release the owner or hide Stop until TurnEnded.

        case let .textDelta(text):
            guard acceptTurnEvent(event) else { return }
            let displayText = text.displayText
            if let messageID = appendDelta(text) {
                appendTextBoundaryActivity(messageID: messageID)
            }
            let activity = displayText
                .split(whereSeparator: { $0 == "\n" || $0 == "\r" })
                .first
                .map(String.init)
            model.updateMainAgent(status: "working", latestActivity: activity)
            publishTurnSpeechDelta(displayText)

        case let .thinkingDelta(thinking, signature):
            guard acceptTurnEvent(event) else { return }
            appendReasoningActivity(thinking)
            if signature != nil {
                var addedSignature = false
                updateActiveRun { run in
                    if run.notices.contains(where: { $0.id == "thinking-signature" }) == false {
                        run.notices.append(.init(id: "thinking-signature", kind: .info, text: String(localized: "chat_thinking_signature")))
                        addedSignature = true
                    }
                }
                if addedSignature { appendNoticeActivity(id: "thinking-signature") }
            }

        case let .scheduledTaskFire(message):
            // This session notice precedes turnStarted. Keep the ordinary
            // turn-event gate intact for SystemNotice and stale turn data.
            appendMessage(Message(role: .ai, text: message, isNotice: true))

        case let .loopWakeup(message, companion, streak, _):
            // A scheduled fire precedes turn_started, so it must bypass
            // the active-turn gate just like other session-level events.
            let hidden = Set(model.messages.flatMap { $0.loopFoldedItemIDs })
            let rows = model.items.filter { !hidden.contains($0.id) }
            let start = rows.lastIndex { row in
                if case let .message(message) = row { return message.loopWakeupStreak != nil }
                return false
            }
            var wakeup = Message(role: .ai, text: message)
            wakeup.loopWakeupStreak = streak
            if streak > 0, let start {
                wakeup.loopFoldedItemIDs = Set(rows[start...].map(\.id))
            }
            appendMessage(wakeup)
            if let companion { appendMessage(Message(role: .ai, text: companion, isNotice: true)) }

        case let .uiToast(_, text, timeout):
            showPluginToast(text.displayText, timeout: timeout)
        case let .uiNotify(_, text):
            showPluginToast(text.displayText, timeout: 4000)
        case let .uiStatus(plugin, text):
            if let text {
                let status = ConversationModel.PluginStatus(id: plugin, text: text.displayText)
                if let i = model.pluginStatuses.firstIndex(where: { $0.id == plugin }) {
                    model.pluginStatuses[i] = status
                } else {
                    model.pluginStatuses.append(status)
                }
            } else {
                model.pluginStatuses.removeAll { $0.id == plugin }
            }
        case let .uiLog(plugin, text):
            guard acceptTurnEvent(event) else { return }
            appendPluginNotice("[\(plugin)] \(text.displayText)")
        case let .pageBlock(status, _):
            guard acceptTurnEvent(event), status == .ready || status == .unavailable else { return }
            appendPluginNotice(String(localized: "private_page_unavailable"))
        case let .systemNotice(message, isError):
            guard acceptTurnEvent(event) else { return }
            let displayMessage = message.displayText
            let notice = ConversationExecutionNotice(
                id: "notice-\(UUID().uuidString)",
                kind: isError ? .error : .info,
                text: displayMessage
            )
            updateActiveRun { $0.notices.append(notice) }
            appendNoticeActivity(id: notice.id)
            model.statusLine = displayMessage

        case let .askUserQuestion(request):
            // Passes the turn gate via the allowlist in `acceptTurnEvent`:
            // a broker replay after a foreground re-connect arrives
            // OUTSIDE a turn. Dedupe by request id — a replay of a
            // still-pending request must not stack a second card.
            guard acceptTurnEvent(event) else { return }
            let question = Self.pendingQuestion(from: request)
            guard !model.pendingQuestions.contains(where: { $0.requestId == question.requestId }) else {
                return
            }
            // A broker replay can arrive after the visible source has
            // reconnected, but a live question is still owned by this
            // executor. The WaitingForUser recovery projection below uses
            // this bit to keep the normal active Stop affordance.
            if let currentTurnId {
                executorOwnedTurnID = currentTurnId
            }
            model.pendingQuestions.append(question)

        case let .askUserQuestionResolved(requestId):
            // Allowlisted like `.askUserQuestion` above — resolution can
            // also be replayed outside a turn. Drop the card whether the
            // request was answered here, elsewhere, or auto-continued.
            guard acceptTurnEvent(event) else { return }
            model.pendingQuestions.removeAll { $0.requestId == requestId }

        case let .permissionRequestResolved(requestId, _):
            // The engine is authoritative: cancellation and expiry can
            // resolve a request without a local button tap. Idempotently
            // remove the correlated prompt so a stale modal cannot survive.
            guard acceptTurnEvent(event) else { return }
            model.pendingPermissions.removeAll { $0.requestId == requestId }

        case let .taskOutputChunk(taskID, content, totalLines, truncated):
            guard let read = pendingTaskReads.removeValue(forKey: taskID) else { return }
            read.stream.continuation.yield(TaskOutputSnapshot(content: content, totalLines: totalLines,
                truncated: truncated, previous: read.previous))
            read.finish()

        case let .taskListComplete(requestID, activeCount, error):
            guard let refresh = taskListRefresh, refresh.requestID == requestID else { return }
            taskListRefresh = nil
            guard !sessionOwnerRejected, !model.sessionTransitionPending, refresh.epoch == sessionEpoch else { return }
            guard error == nil, activeCount == refresh.activeCount else {
                model.error = ConversationError(kind: .host, message: String(localized: "chat_task_refresh_failed"))
                return
            }
            model.backgroundTasks.removeAll { refresh.listed[$0.id] == nil && !refresh.changed.contains($0.id) }

        case let .taskLifecycle(json):
            guard !sessionOwnerRejected, !model.sessionTransitionPending,
                  let receipt = TaskLifecycleReceipt(json) else { return }
            taskListRefresh?.changed.insert(receipt.id)
            upsertBackgroundTask(id: receipt.id, description: receipt.description, status: receipt.status,
                                 taskType: receipt.taskType, allowRestart: true)

        case let .taskRow(task):
            guard !sessionOwnerRejected else { return }
            // A `TaskList` reply row (out-of-band, allowlisted). Rows
            // both seed the panel at bootstrap and backfill the
            // description for ids first seen via a status push.
            guard acceptTurnEvent(event) else { return }
            if let mapped = Self.backgroundTaskStatus(task.status) {
                taskListRefresh?.listed[task.taskId] = mapped
                let newer = taskListRefresh?.changed.contains(task.taskId) == true
                    ? model.backgroundTasks.first(where: { $0.id == task.taskId }) : nil
                upsertBackgroundTask(
                    id: task.taskId,
                    description: task.description.displayText,
                    status: newer?.status ?? mapped,
                    startedAtMs: task.startedAtMs,
                    errorText: newer != nil && newer?.status != mapped ? nil : task.error,
                    taskType: task.taskType,
                    allowRestart: task.taskType == "local_agent" && taskListRefresh != nil
                )
            }

        case let .planUpdated(tasks):
            // The model's working plan. FULL-LIST replace — an empty list
            // is the engine clearing it, never "no news". Allowlisted
            // through the turn gate like `taskRow` above: the plan block
            // outlives the turn that wrote it, and a dropped update would
            // strand a stale checklist above the composer.
            guard acceptTurnEvent(event) else { return }
            model.planTasks = tasks.map(Self.planTask(from:))

        case let .taskStatusChanged(taskId, status, originSessionId, taskError):
            // Allowlisted through the turn gate: a background task
            // normally finishes after its spawning turn already ended.
            guard acceptTurnEvent(event) else { return }
            if let originSessionId {
                guard !originSessionId.isEmpty,
                      originSessionId == model.activeSessionId,
                      !model.sessionTransitionPending
                else { return }
            }
            if let mapped = Self.backgroundTaskStatus(status) {
                taskListRefresh?.changed.insert(taskId)
                let known = model.backgroundTasks.contains { $0.id == taskId }
                upsertBackgroundTask(
                    id: taskId,
                    description: nil,
                    status: mapped,
                    errorText: taskError
                )
                if !known {
                    // A status push can precede the row with the task description.
                    refreshBackgroundTasks()
                }
            }
            // Name the task by its human description when one is already
            // known (a `TaskRow` reply, or an earlier push that triggered
            // the refresh above); fall back to the bare id only when it is
            // genuinely all we have.
            let label = model.backgroundTasks
                .first { $0.id == taskId }
                .map(\.descriptionText)
                .flatMap { $0.isEmpty ? nil : $0 }
                ?? taskId
            let reason = taskError.flatMap { $0.isEmpty ? nil : $0 }
            let text: String?
            switch status {
            case .completed: text = String(localized: "chat_task_completed \(label)")
            case .failed:
                text = reason.map { String(localized: "chat_task_failed_reason \(label) \($0)") }
                    ?? String(localized: "chat_task_failed \(label)")
            case .cancelled: text = String(localized: "chat_task_cancelled \(label)")
            case .pending, .running, .paused: text = nil
            @unknown default: text = nil
            }
            if let text {
                model.items.append(.notice(ConversationExecutionNotice(
                    id: "task-\(taskId)-\(UUID().uuidString)",
                    kind: status == .failed ? .error : .info,
                    text: text
                )))
            }

        case let .toolUseStarted(id, tool, inputJson, header):
            let accepted = acceptTurnEvent(event)
            Self.turnLog.debug(
                "tool started id=\(id, privacy: .public) name=\(tool, privacy: .public) turn=\(self.currentTurnId ?? 0, privacy: .public) accepted=\(accepted, privacy: .public)"
            )
            guard accepted else { return }
            // The current protocol requires the engine-derived header.
            let derivedHeader = Self.toolHeader(from: header)
            // A tool starts a new timeline phase. The next text delta must
            // open a distinct message row rather than append across the tool.
            streamingIndex = nil
            streamingItemIndex = nil
            appendToolActivity(id: id)
            if ConversationExecutionParsing.isShellTool(tool) {
                let started = ConversationExecutionParsing.shellStarted(id: id, inputJson: inputJson)
                upsertShellCard(id: id, create: {
                    ConversationShellCard(
                        sessionId: model.activeSessionId,
                        turnId: currentTurnId,
                        taskId: started.taskId,
                        command: started.command,
                        cwd: started.cwd
                    )
                }, mutate: { card in
                    card.command = started.command
                    card.cwd = started.cwd
                    card.status = .running
                })
                upsertTool(id: id, tool: "Shell", syntheticInputSummary: started.command) { trace in
                    trace.tool = "Shell"
                    trace.status = .running
                    trace.inputSummary = started.command
                    trace.header = derivedHeader
                }
                model.statusLine = String(localized: "chat_shell_running")
                model.updateMainAgent(status: "working", latestActivity: model.statusLine)
            } else {
                upsertTool(id: id, tool: tool, syntheticInputSummary: nil) { trace in
                    trace.tool = tool
                    trace.status = .running
                    trace.planDocument = PlanDocument.tool(tool, json: inputJson)
                    trace.header = derivedHeader
                }
                model.statusLine = String(localized: "chat_tool_calling \(tool)")
                model.updateMainAgent(status: "working", latestActivity: model.statusLine)
            }

        case let .toolHeartbeat(id, tool, elapsedMs):
            let accepted = acceptTurnEvent(event)
            Self.turnLog.debug(
                "tool heartbeat id=\(id, privacy: .public) name=\(tool, privacy: .public) elapsed_ms=\(elapsedMs, privacy: .public) turn=\(self.currentTurnId ?? 0, privacy: .public) accepted=\(accepted, privacy: .public) cancelling=\(self.model.isCancelling, privacy: .public)"
            )
            // A clock tick cannot insert a tool, resurrect a completed one or
            // steal the status line from a later activity.
            guard accepted, let item = activeRunItemIndex, model.items.indices.contains(item),
                  case let .run(run) = model.items[item],
                  let slot = run.tools.firstIndex(where: { $0.id == id && $0.status == .running }),
                  run.tools[slot].elapsedMs.map({ $0 / 1000 < elapsedMs / 1000 }) ?? true else { return }
            updateActiveRun { active in
                active.tools[slot].elapsedMs = elapsedMs
                if let card = active.shellCards.firstIndex(where: { $0.taskId == id && $0.status == .running }) {
                    active.shellCards[card].durationMs = elapsedMs
                }
            }

        case let .toolUseResult(id, tool, resultJson, isError, display):
            let accepted = acceptTurnEvent(event)
            Self.turnLog.debug(
                "tool result id=\(id, privacy: .public) name=\(tool, privacy: .public) is_error=\(isError, privacy: .public) turn=\(self.currentTurnId ?? 0, privacy: .public) accepted=\(accepted, privacy: .public)"
            )
            guard accepted else { return }
            // An unpaired result must also enter the activity ledger. A
            // nonempty ledger otherwise hides tools absent from its order.
            if !ensureActiveRun().tools.contains(where: { $0.id == id }) {
                streamingIndex = nil
                streamingItemIndex = nil
                appendToolActivity(id: id)
            }
            if supportsPlanMode, !isError, tool == "EnterPlanMode" || tool == "ExitPlanMode" {
                let epoch = sessionEpoch
                Task { [weak self] in
                    try? await self?.submitCommand(.getConversationControls, expectedSessionEpoch: epoch)
                }
            }
            // The current protocol requires the engine-derived result block.
            let derivedDisplay = Self.resultDisplay(from: display)
            let wasCancelled = ConversationExecutionParsing.isCancellationResult(resultJson)
            if ConversationExecutionParsing.isShellTool(tool) {
                let finished = ConversationExecutionParsing.shellFinished(id: id, resultJson: resultJson, isError: isError)
                let resolvedShellStatus: ConversationShellStatus = wasCancelled
                    ? .cancelled
                    : (finished?.status ?? (isError ? .failed : .completed))
                upsertShellCard(id: id, create: {
                    ConversationShellCard(
                        sessionId: model.activeSessionId,
                        turnId: currentTurnId,
                        taskId: id,
                        command: tool
                    )
                }, mutate: { card in
                    if let finished {
                        card.stdout = finished.stdout
                        card.stderr = finished.stderr
                        card.exitCode = finished.exitCode
                        card.durationMs = finished.durationMs ?? card.durationMs
                        card.status = resolvedShellStatus
                        card.truncated = finished.truncated
                    } else {
                        card.status = resolvedShellStatus
                    }
                })
                upsertTool(id: id, tool: "Shell", syntheticInputSummary: nil) { trace in
                    trace.tool = "Shell"
                    trace.status = resolvedShellStatus.asToolStatus
                    trace.display = derivedDisplay
                    trace.questionAnswers = isError ? nil : ConversationAnsweredQuestion.parse(tool: tool, json: resultJson)
                    trace.spawnedAgentID = ConversationExecutionParsing.spawnedAgentID(tool: tool, resultJson: resultJson)
                    trace.elapsedMs = finished?.durationMs ?? trace.elapsedMs
                }
                model.statusLine = ConversationExecutionParsing.shellStatusLabel(resolvedShellStatus)
                model.updateMainAgent(status: "working", latestActivity: model.statusLine)
            } else {
                upsertTool(id: id, tool: tool, syntheticInputSummary: nil) { trace in
                    trace.tool = tool
                    trace.status = wasCancelled ? .cancelled : (isError ? .failed : .completed)
                    trace.display = derivedDisplay
                    trace.questionAnswers = isError ? nil : ConversationAnsweredQuestion.parse(tool: tool, json: resultJson)
                    trace.localApp = isError ? nil : PublishedLocalApp.parse(tool: tool, json: resultJson)
                    trace.images = trace.status == .completed ? ToolImages.parse(tool: tool, json: resultJson) : []
                    trace.spawnedAgentID = ConversationExecutionParsing.spawnedAgentID(tool: tool, resultJson: resultJson)
                }
                model.statusLine = wasCancelled
                    ? String(localized: "chat_tool_cancelled \(tool)")
                    : (isError ? String(localized: "chat_tool_failed \(tool)") : String(localized: "chat_tool_completed \(tool)"))
                model.updateMainAgent(status: "working", latestActivity: model.statusLine)
            }

        case let .usageUpdate(isSnapshot, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens):
            guard acceptTurnEvent(event) else { return }
            // Request-start placeholders carry no measurement. Terminal deltas may only update output.
            let outputOnly = isSnapshot != true && inputTokens == 0 && cacheReadTokens == 0 && cacheCreationTokens == 0
            guard !outputOnly || outputTokens > 0 else { return }
            let previous = outputOnly ? model.contextUsage : nil
            let usage = ConversationUsageSnapshot(
                inputTokens: previous?.inputTokens ?? inputTokens,
                outputTokens: outputTokens,
                cacheReadTokens: previous?.cacheReadTokens ?? cacheReadTokens,
                cacheCreationTokens: previous?.cacheCreationTokens ?? cacheCreationTokens
            )
            model.contextUsage = usage
            updateActiveRun { $0.usage = usage }

        case let .apiRetry(message, attempt, maxRetries, delayMs):
            guard acceptTurnEvent(event) else { return }
            updateActiveRun {
                $0.retry = ConversationRetrySnapshot(
                    message: message,
                    attempt: attempt,
                    maxRetries: maxRetries,
                    delayMs: delayMs
                )
            }
            model.statusLine = String(localized: "chat_retrying \(attempt) \(maxRetries)")

        case let .costUpdate(_, _, _, _, _, formatted, byAccount):
            guard acceptTurnEvent(event) else { return }
            model.accountUsage = byAccount.compactMap { row in
                guard let key = row.attribution, key.authKind == "api_key" else { return nil }
                return Self.accountUsage(provider: key.providerId, id: key.accountId, generation: key.identityGeneration,
                    counts: [row.inputTokens, row.cacheReadInputTokens, row.cacheCreationInputTokens,
                             row.outputTokens, row.reasoningTokens], nanoUSD: row.totalNanoUsd)
            }
            updateActiveRun { $0.costFormatted = formatted }

        case let .compactionStatus(phase, error):
            guard acceptTurnEvent(event) else { return }
            let next = ConversationCompactionStatus.reducing(model.compactionStatus, phase: phase, error: error)
            if case .completed = next, model.compactionStatus != next { model.contextUsage = nil }
            model.compactionStatus = next

        case let .compactionCompleted(messagesBefore, messagesAfter, bytesSaved, summary):
            guard acceptTurnEvent(event) else { return }
            let content = summary.displayText.trimmingCharacters(in: .whitespacesAndNewlines)
            if case let .completed(before, after, saved, previous) = model.compactionStatus,
               before == messagesBefore, after == messagesAfter, saved == bytesSaved,
               content.isEmpty || previous == content { return }
            model.contextUsage = nil
            model.compactionStatus = .completed(
                messagesBefore: messagesBefore,
                messagesAfter: messagesAfter,
                bytesSaved: bytesSaved,
                summary: content.isEmpty ? nil : content
            )
            updateActiveRun {
                $0.compactions.append(
                    ConversationCompactionSnapshot(
                        messagesBefore: messagesBefore,
                        messagesAfter: messagesAfter,
                        bytesSaved: bytesSaved
                    )
                )
            }

        case let .coordinatorStatus(activeWorkers, team):
            guard acceptTurnEvent(event) else { return }
            updateCoordinatorStatus(activeWorkers: activeWorkers, team: team)

        case let .attachment(.nestedMemory(displayPath)):
            guard !model.sessionTransitionPending, !model.activeSessionId.isEmpty else { return }
            model.addWorkspaceAttachment(displayPath)

        case let .coordinatorWorker(worker):
            guard !model.sessionTransitionPending, !model.activeSessionId.isEmpty else { return }
            let viewModel = ConversationCoordinatorWorker(
                id: worker.agentId, name: worker.name, agentType: worker.agentType,
                status: worker.status == "working" ? "running" : worker.status
            )
            model.updateCoordinatorWorker(viewModel)
            // Workers may report after their turn has ended. Update the
            // roster, but do not create an unrelated execution trace.
            guard acceptTurnEvent(event) else { return }
            updateActiveRun { run in
                if let index = run.workers.firstIndex(where: { $0.id == viewModel.id }) {
                    run.workers[index] = viewModel
                } else {
                    run.workers.append(viewModel)
                }
            }

        case let .userTranscriptRowIdentity(rowToken, uuid):
            guard rowToken.hasPrefix("client-turn:"), let identity = UUID(uuidString: uuid) else { return }
            let memberIDs = rowToken.dropFirst("client-turn:".count).split(separator: ",")
            for member in memberIDs {
                if let turnID = UInt64(member), let admission = acceptedQueuedTurns[turnID] {
                    retireQueuedAdmission(admission)
                }
            }
            let tokens = memberIDs.map { "client-turn:" + $0 }
            let rows = Set(tokens.compactMap { pendingUserRowsByToken.removeValue(forKey: $0) })
            bindTranscriptUUID(identity, to: rows)
        case let .assistantBlockStart(blockKey):
            guard acceptTurnEvent(event) else { return }
            currentAssistantBlockKey = blockKey
            streamingIndex = nil
            streamingItemIndex = nil
            if let prefix = pendingContinuationText {
                pendingContinuationText = nil
                if let row = appendDelta(prefix.clientTextDto) { appendTextBoundaryActivity(messageID: row) }
            }
        case let .assistantBlockIdentity(blockKey, messageUuid):
            guard let identity = UUID(uuidString: messageUuid), let rows = assistantRowsByBlock[blockKey] else { return }
            bindTranscriptUUID(identity, to: rows)
        case let .assistantTranscriptRowUuids(messageId, uuids):
            let rows = assistantOrderedRowsByIdentity[messageId] ?? (pendingAssistantIdentity == messageId ? currentResponseMessageIDs : [])
            guard rows.count == uuids.count else { return }
            for (rowID, uuid) in zip(rows, uuids) {
                if let identity = uuid.flatMap(UUID.init(uuidString:)) { bindTranscriptUUID(identity, to: [rowID]) }
            }
        case let .messageIdentity(messageId):
            guard acceptTurnEvent(event) else { return }
            pendingAssistantIdentity = messageId

        case let .promptSuggestionState(enabled, notice):
            model.promptSuggestionEnabled = enabled
            model.promptSuggestionNotice = notice

        case let .promptSuggestion(suggestion, uuid, sessionId):
            guard model.activeSessionId == sessionId,
                  !model.streaming, !model.sessionTransitionPending, model.pendingQuestions.isEmpty else { return }
            model.promptSuggestion = suggestion.displayText
            model.promptSuggestionSourceCodeUnits = suggestion.codeUnits
            model.promptSuggestionUuid = uuid

        case let .messageRetracted(messageId):
            guard acceptTurnEvent(event) else { return }
            let rows = assistantRowsByIdentity.removeValue(forKey: messageId) ?? []
            let reasoning = assistantReasoningByIdentity.removeValue(forKey: messageId) ?? []
            removeAssistantRows(rows, reasoning: reasoning)

        case let .tombstone(message, _):
            guard acceptTurnEvent(event) else { return }
            removeSupersededRows([message.uuid])

        case let .refusalContinuation(_, salvageText, _, replaces, display):
            guard acceptTurnEvent(event) else { return }
            removeSupersededRows(replaces)
            pendingContinuationText = display && !salvageText.isEmpty ? salvageText : nil
            streamingIndex = nil
            streamingItemIndex = nil
            streamingTextBuffer = nil

        case let .visualizationBlock(status, reference):
            guard acceptTurnEvent(event) else { return }
            applyVisualizationBlock(status: status, reference: reference)

        case let .messageComplete(_, message):
            guard acceptTurnEvent(event) else { return }
            // A placeholder whose reference line never completed is gone.
            for id in currentResponseMessageIDs {
                if let index = model.indexOfMessage(id: id),
                   model.messages[index].visualization?.status == .pending {
                    removeMessage(id: id)
                }
            }
            currentResponseMessageIDs.removeAll { model.indexOfMessage(id: $0) == nil }
            if let message {
                let segments = Self.narrativeSegments(from: message)
                // If an out-of-band notice split streamed text but does not
                // appear in MessageDto, the final payload can contain fewer
                // narrative segments than the ledger. In that case retain
                // the already-correct streamed rows instead of merging and
                // duplicating their suffix.
                if segments.count >= currentResponseMessageIDs.count {
                    for (index, segment) in segments.enumerated() {
                        if currentResponseMessageIDs.indices.contains(index) {
                            replaceMessage(
                                id: currentResponseMessageIDs[index],
                                with: segment.message,
                                detail: segment.detail
                            )
                        } else {
                            appendMessage(segment.message, detail: segment.detail)
                            currentResponseMessageIDs.append(segment.message.id)
                            appendTextBoundaryActivity(messageID: segment.message.id)
                        }
                    }
                }
            }
            // One MessageComplete closes one assistant API response. Tool
            // execution may continue the same user turn, but the next text
            // belongs to a new narrative row after those tool activities.
            if let identity = pendingAssistantIdentity {
                assistantRowsByIdentity[identity] = Set(currentResponseMessageIDs)
                assistantOrderedRowsByIdentity[identity] = currentResponseMessageIDs
                assistantReasoningByIdentity[identity] = currentResponseReasoningIDs
            }
            pendingAssistantIdentity = nil
            currentResponseReasoningIDs = []
            streamingIndex = nil
            streamingItemIndex = nil
            currentResponseMessageIDs = []

        case let .turnEnded(outcome, _, _):
            let accepted = acceptTurnEvent(event)
            Self.turnLog.debug(
                "turn ended turn=\(self.currentTurnId ?? 0, privacy: .public) outcome=\(String(describing: outcome), privacy: .public) accepted=\(accepted, privacy: .public)"
            )
            guard accepted else { return }
            pendingSideInput = nil
            let awaitingCancellationTerminal = cancellationOperation.map {
                $0.turnId == currentTurnId
            } ?? false
            if let currentTurnId {
                if !awaitingCancellationTerminal {
                    clearDurableCheckpoint(currentTurnId)
                    if unresolvedRecoveryTurnID == currentTurnId {
                        unresolvedRecoveryTurnID = nil
                        needsDurableForegroundRecoveryTurnID = nil
                        model.hasUnresolvedTurnRecovery = false
                    }
                    reattachedTurnIDs.remove(currentTurnId)
                    model.hasInactiveDurableRecovery = false
                }
            }
            // PR-4 item 3: don't treat every outcome as a clean end. A normal
            // `endTurn` just stops streaming; `maxTurns` / `cancelled` surface
            // a distinct notice so the user knows the turn was interrupted.
            model.streaming = false
            if !model.isCancelling { model.statusLine = nil }
            if awaitingCancellationTerminal {
                // TurnEnded is not the cancellation proof. Settle the
                // correlated run for rendering, but retain its durable
                // owner, pointers, and cancellation gate until the FIFO
                // observes TurnRecoveryState.cancelled.
                finishActiveRun(.cancelled)
                model.updateMainAgent(status: "cancelling", latestActivity: String(localized: "chat_stopping"))
                return
            }
            let apiFailed = failedAPITurn != nil && failedAPITurn == activeConversationTurnToken
            switch outcome {
            case .endTurn where apiFailed:
                model.notice = nil
                finishActiveRun(.failed)
                publishActiveTurnCompletion(.failed)
            case .endTurn:
                model.notice = nil
                finishActiveRun(.completed)
                publishActiveTurnCompletion(.completed)
            case .maxTurns:
                model.notice = .maxTurns
                finishActiveRun(.maxTurns)
                publishActiveTurnCompletion(.maxTurns)
            case .cancelled:
                model.notice = .cancelled
                finishActiveRun(.cancelled)
                publishActiveTurnCompletion(.cancelled)
            @unknown default:
                // `#[non_exhaustive]` — a future outcome falls back to a clean
                // visual end rather than crashing, but remains non-speakable
                // until the client explicitly understands its semantics.
                model.notice = nil
                finishActiveRun(.completed)
                publishActiveTurnCompletion(.failed)
            }
            model.updateMainAgent(
                status: outcome == .cancelled ? "cancelled" : (apiFailed ? "failed" : "idle"),
                latestActivity: model.notice?.text ?? (apiFailed ? String(localized: "voice_turn_failed") : String(localized: "chat_completed"))
            )
            clearTurnPointers(keepEpoch: false)
            requestSessionCatalogRefreshAfterSettledTurn()

        case let .turnRecoveryState(snapshot):
            guard snapshot.sessionId == model.activeSessionId else { return }
            if Self.isTerminalRecoveryState(snapshot.state),
               let queued = acceptedQueuedTurns[snapshot.turnId],
               queued.sessionID == canonicalSessionID(snapshot.sessionId),
               queued.epoch == sessionEpoch,
               queued.engineIdentity == handle.map(ObjectIdentifier.init) {
                // A queued envelope can be cancelled before it becomes a
                // separate executor or appends a user row. Its terminal proof
                // retires this admission even though it is not the live turn.
                retireQueuedAdmission(queued)
            }
            if Self.isTerminalRecoveryState(snapshot.state),
               let operation = cancellationOperation,
               operation.turnId == snapshot.turnId, operation.epoch == sessionEpoch,
               operation.sessionID == canonicalSessionID(snapshot.sessionId),
               operation.engineIdentity == handle.map(ObjectIdentifier.init) {
                terminalRecoveryStates[snapshot.turnId] = snapshot.state
            }
            let isCorrelated = snapshot.turnId == currentTurnId
                || snapshot.turnId == unresolvedRecoveryTurnID
                || snapshot.turnId == replayingTurnID
            if isCorrelated {
                replayProjectionState = snapshot.state
                if Self.isTerminalRecoveryState(snapshot.state) {
                    model.hasUnresolvedTurnRecovery = false
                }
            }
            switch snapshot.state {
            case .running:
                // ResumeTurn's acknowledgement is the point at which the
                // durable slot is live again. Clear the recovery gate only
                // for the correlated turn; a delayed state from an older
                // session must not unlock the composer.
                guard isCorrelated else { return }
                unownedExecutorObserved = false
                let isAttachSnapshot: Bool = {
                    guard case let .attaching(turnID) = durableRecoveryPhase else {
                        return false
                    }
                    return turnID == snapshot.turnId
                }()
                if isAttachSnapshot {
                    // AttachTurn can report Running while the executor is
                    // merely reconnected. ResumeTurn is still required;
                    // exposing this as active would let a send overwrite
                    // the sole durable checkpoint if ResumeTurn fails.
                    unresolvedRecoveryTurnID = snapshot.turnId
                    model.hasUnresolvedTurnRecovery = true
                    model.hasInactiveDurableRecovery = true
                    executorOwnedTurnID = nil
                    model.streaming = false
                    return
                }
                if case let .resuming(turnID) = durableRecoveryPhase,
                   turnID == snapshot.turnId {
                    durableRecoveryPhase = nil
                }
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    unresolvedRecoveryTurnID = nil
                    needsDurableForegroundRecoveryTurnID = nil
                    model.hasInactiveDurableRecovery = false
                    model.hasUnresolvedTurnRecovery = false
                }
                executorOwnedTurnID = snapshot.turnId
                currentTurnId = snapshot.turnId
                activeTurnEpoch = sessionEpoch
                model.activeTurnToken = ConversationTurnToken(
                    clientTurnId: snapshot.turnId,
                    sessionEpoch: sessionEpoch
                )
                model.streaming = true
            case .waitingForUser:
                // WaitingForUser is still a live durable checkpoint. Keep
                // it correlated and non-sendable until the engine reports
                // Running after the user resolves its question/permission.
                // A live executor-backed question remains an ordinary
                // active turn (Stop, not Discard). Only a post-reattach
                // executor-less checkpoint is inactive in the UI.
                guard isCorrelated else { return }
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    unresolvedRecoveryTurnID = snapshot.turnId
                    model.hasUnresolvedTurnRecovery = true
                    let hasLiveExecutor = executorOwnedTurnID == snapshot.turnId
                        && replayingTurnID != snapshot.turnId
                        && durableRecoveryTask == nil
                    model.hasInactiveDurableRecovery = !hasLiveExecutor
                    if durableRecoveryTask != nil {
                        // The attach chain has already attempted ResumeTurn;
                        // a returned WaitingForUser now needs explicit user
                        // input and must not be retried on every foreground.
                        needsDurableForegroundRecoveryTurnID = nil
                    }
                    if let token = activeConversationTurnToken {
                        resolvePauseAcknowledgements(
                            token: token,
                            result: .failure(PauseAcknowledgementError.recoveryState(snapshot.state))
                        )
                    }
                    if !hasLiveExecutor {
                        settleCorrelatedMainRun()
                    }
                    model.streaming = hasLiveExecutor
                }
                model.statusLine = String(localized: "chat_background_waiting_text")
            case .pausedRecoverable:
                guard isCorrelated else { return }
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    unresolvedRecoveryTurnID = snapshot.turnId
                    model.hasUnresolvedTurnRecovery = true
                    executorOwnedTurnID = nil
                    model.hasInactiveDurableRecovery = true
                    // If this is the warm-source pause acknowledgement there
                    // is no recovery chain yet, so allow the next foreground
                    // callback to issue one AttachTurn. An already-running
                    // attach keeps its id in the set until its ResumeTurn
                    // acknowledgement, preventing duplicate submissions.
                    if durableRecoveryTask == nil {
                        needsDurableForegroundRecoveryTurnID = snapshot.turnId
                        reattachedTurnIDs.remove(snapshot.turnId)
                    }
                    settleCorrelatedMainRun()
                }
                model.streaming = false
                model.statusLine = String(localized: "chat_background_paused_text")
                if let token = activeConversationTurnToken,
                   token.clientTurnId == snapshot.turnId {
                    resolvePauseAcknowledgements(token: token, result: .success(()))
                }
            case .completed:
                guard isCorrelated else { return }
                if cancellationOperation?.turnId == snapshot.turnId {
                    terminalRecoveryStates[snapshot.turnId] = snapshot.state
                }
                if snapshot.turnId == unresolvedRecoveryTurnID
                    || snapshot.turnId == currentTurnId
                    || snapshot.turnId == replayingTurnID {
                    model.hasInactiveDurableRecovery = false
                }
                executorOwnedTurnID = nil
                if let token = activeConversationTurnToken,
                   token.clientTurnId == snapshot.turnId {
                    resolvePauseAcknowledgements(
                        token: token,
                        result: .failure(PauseAcknowledgementError.recoveryState(snapshot.state))
                    )
                }
                if snapshot.turnId == unresolvedRecoveryTurnID {
                    unresolvedRecoveryTurnID = nil
                    needsDurableForegroundRecoveryTurnID = nil
                    model.hasUnresolvedTurnRecovery = false
                }
                model.streaming = false
                clearDurableCheckpoint(snapshot.turnId)
                reattachedTurnIDs.remove(snapshot.turnId)
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    clearTurnPointers(keepEpoch: false)
                }
            case .failed:
                guard isCorrelated else { return }
                if cancellationOperation?.turnId == snapshot.turnId {
                    terminalRecoveryStates[snapshot.turnId] = snapshot.state
                }
                if snapshot.turnId == unresolvedRecoveryTurnID
                    || snapshot.turnId == currentTurnId
                    || snapshot.turnId == replayingTurnID {
                    model.hasInactiveDurableRecovery = false
                }
                executorOwnedTurnID = nil
                if let token = activeConversationTurnToken,
                   token.clientTurnId == snapshot.turnId {
                    resolvePauseAcknowledgements(
                        token: token,
                        result: .failure(PauseAcknowledgementError.recoveryState(snapshot.state))
                    )
                }
                if snapshot.turnId == unresolvedRecoveryTurnID {
                    unresolvedRecoveryTurnID = nil
                    needsDurableForegroundRecoveryTurnID = nil
                    model.hasUnresolvedTurnRecovery = false
                }
                model.streaming = false
                clearDurableCheckpoint(snapshot.turnId)
                reattachedTurnIDs.remove(snapshot.turnId)
                model.error = ConversationError(
                    kind: .host,
                    message: snapshot.reason ?? String(localized: "chat_background_failed_text")
                )
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    clearTurnPointers(keepEpoch: false)
                }
            case .cancelled:
                guard isCorrelated else { return }
                if cancellationOperation?.turnId == snapshot.turnId {
                    terminalRecoveryStates[snapshot.turnId] = snapshot.state
                }
                if snapshot.turnId == unresolvedRecoveryTurnID
                    || snapshot.turnId == currentTurnId
                    || snapshot.turnId == replayingTurnID {
                    model.hasInactiveDurableRecovery = false
                }
                executorOwnedTurnID = nil
                if let token = activeConversationTurnToken,
                   token.clientTurnId == snapshot.turnId {
                    resolvePauseAcknowledgements(
                        token: token,
                        result: .failure(PauseAcknowledgementError.recoveryState(snapshot.state))
                    )
                }
                if snapshot.turnId == unresolvedRecoveryTurnID {
                    unresolvedRecoveryTurnID = nil
                    needsDurableForegroundRecoveryTurnID = nil
                    model.hasUnresolvedTurnRecovery = false
                }
                model.streaming = false
                model.notice = .cancelled
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    finishActiveRun(.cancelled)
                    publishActiveTurnCompletion(.cancelled)
                }
                clearDurableCheckpoint(snapshot.turnId)
                reattachedTurnIDs.remove(snapshot.turnId)
                if snapshot.turnId == currentTurnId || snapshot.turnId == replayingTurnID {
                    clearTurnPointers(keepEpoch: false)
                }
            @unknown default:
                break
            }

        case let .turnEventReplay(sessionId, turnId, sequence, eventJson):
            guard sessionId == model.activeSessionId else { return }
            // SessionResumed carries the authoritative terminal transcript.
            // Attach still replays from cursor zero after a cold launch, but
            // terminal envelopes must not project that same assistant/tool
            // content a second time. Nonterminal recovery keeps the retained
            // suffix so partial work remains visible.
            if replayingTurnID == turnId,
               replayProjectionState.map({ !Self.isTerminalRecoveryState($0) }) ?? true,
               case let .attaching(attachingID) = durableRecoveryPhase, attachingID == turnId,
               var cursor = retainedReplayCursor,
               cursor.sessionID == canonicalSessionID(sessionId),
               cursor.token == activeConversationTurnToken,
               sequence > cursor.sequence {
                applyRetainedTurnEvent(eventJson, turnID: turnId)
                cursor.sequence = sequence
                retainedReplayCursor = cursor
            }
            durableTurns?.updateSequence(turnID: turnId, sequence: sequence)

        case let .error(kind, message):
            let displayMessage = message.displayText
            if ConversationCompactionStatus.isTurnRejection(displayMessage) {
                model.compactRejectionID = UUID()
                if case .queued = model.compactionStatus {
                    model.compactionStatus = nil
                    model.slashCommandPending = false
                    pendingSlashRaw = nil
                    pendingSlashPrompt = nil
                }
                return
            }
            let accepted = acceptTurnEvent(event)
            if isSideChat {
                Self.turnLog.error("side turn failed accepted=\(accepted, privacy: .public)")
            } else {
                Self.turnLog.error(
                    "turn error turn=\(self.currentTurnId ?? 0, privacy: .public) kind=\(String(describing: kind), privacy: .public) accepted=\(accepted, privacy: .public) message=\(displayMessage, privacy: .private(mask: .hash))"
                )
                Self.turnLog.error(
                    "turn error details kind=\(String(describing: kind), privacy: .public) message=\(displayMessage, privacy: .public)"
                )
                print("[LingxiCode] turn error kind=\(kind) accepted=\(accepted) message=\(displayMessage)")
            }
            guard accepted else { return }
            if model.compactionStatus?.isActive == true,
               displayMessage.lowercased().hasPrefix("force_compact failed:") {
                let detail = displayMessage
                    .replacingOccurrences(
                        of: "^force_compact failed:\\s*", with: "",
                        options: [.regularExpression, .caseInsensitive]
                    )
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .replacingOccurrences(
                        of: "^handle action failed:\\s*",
                        with: "",
                        options: [.regularExpression, .caseInsensitive]
                    )
                model.compactionStatus = .failed(detail: detail.isEmpty ? displayMessage : detail)
            }
            // PR-4 item 4: a terminal error is a persistent, kind-aware banner.
            finishActiveRun(.failed)
            model.updateMainAgent(status: "failed", latestActivity: displayMessage)
            if isSideChat {
                if let token = activeConversationTurnToken, acceptedSidePrompts.contains(token) {
                    pendingSideInput = nil
                } else {
                    retainPendingSideInputAsUnconfirmed()
                }
            }
            fail(Self.kind(from: kind), displayMessage)

        case let .modelList(models, current, currentModelSource, details):
            // Out-of-band model catalog (SHIP-BLOCKER #2). Drive the picker off
            // these REAL engine ids and adopt the engine's reported active model
            // — not a branded mock default.
            model.availableModels = models
            model.availableModelDetails = Dictionary(
                uniqueKeysWithValues: details.map { ($0.reference, Self.lowerModelRuntimeDetails($0)) }
            )
            applyActiveModel(current, source: currentModelSource)

        case let .providerModelCatalog(providers):
            providerCatalogEntries = providers.map(Self.lowerProviderCatalogEntry)
            providerCatalogLoaded = true
            if Self.settingsOwner === self { ProviderRepository.shared.acceptCatalog(providerCatalogEntries) }
            let waiters = providerCatalogWaiters
            providerCatalogWaiters.removeAll()
            for waiter in waiters {
                waiter.resume(returning: providerCatalogEntries)
            }

        case let .modelChanged(model: newModel, modelSource: source):
            model.creditsExhausted = false
            // Reflect the authoritative model, including slash-command changes.
            applyActiveModel(newModel, source: source)

        case let .fastModeChanged(enabled):
            model.fastMode = enabled
            model.fastModePending = false
            model.fastModeError = nil

        case let .conversationControlsChanged(controls):
            applyControlsSnapshot(controls)

        case let .permissionModeChanged(mode: mode):
            // The engine is authoritative: auto may be downgraded by the
            // active model/provider/killswitch gate, and a rejected live
            // change must never leave the settings page claiming success.
            model.effectivePermissionMode = mode
            // Only the controls snapshot carries the requested value.

        case let .typescriptLspModeChanged(requested: requested, effective: effective, available: available):
            model.requestedTypescriptLspMode = requested
            model.effectiveTypescriptLspMode = effective
            model.typescriptLspAvailable = available

        case let .workspaceChanged(state):
            model.workspaceState = SessionWorkspaceState(sessionId: state.sessionId, cwd: state.cwd,
                projectRoot: state.projectRoot, additionalDirectories: state.additionalDirectories,
                transcriptPath: state.transcriptPath)

        case let .sessionList(sessions):
            // Out-of-band session catalog: map each lowered `SessionRowDto`
            // to the UI model (uuid/title/count + RFC 3339 → relative time).
            // An empty list represents an empty session catalog.
            let times = RelativeTime.Batch(locale: LocalizationManager.shared.effectiveLocale())
            model.engineSessions = sessions.map {
                let date = RelativeTime.parse($0.modifiedRfc3339)
                return EngineSession(id: $0.uuid,
                              title: $0.title,
                              mode: SessionMode(dto: $0.mode),
                              messageCount: Int($0.messageCount),
                              modifiedAt: date,
                              relativeTime: times.label(for: date, fallback: $0.modifiedRfc3339),
                              transcriptPath: $0.path, workspaceDirectory: $0.workspacePath,
                              hasUserTitle: $0.userTitle != nil)
            }
            // Publish the authoritative rows before flipping the loaded
            // bit. `ConversationProjectBridge` persists on the loaded
            // transition; reversing these assignments creates a crash
            // window where it can durably replace a valid index with an
            // intermediate empty value.
            model.engineSessionsLoaded = true

        case let .sessionAgentList(sessionId, agents):
            // Ignore a delayed listing from a previous session. The agent
            // picker is strictly scoped to the active session.
            guard sessionId == model.activeSessionId,
                  !model.sessionTransitionPending else { return }
            model.replaceAgentSummaries(agents.map { Self.agentSummary(from: $0) })

        case let .sessionAgentUpdated(sessionId, agent):
            guard sessionId == model.activeSessionId,
                  !model.sessionTransitionPending else { return }
            model.upsertAgentSummary(Self.agentSummary(from: agent))

        case let .sessionAgentTranscript(sessionId, agentId, messages, nextMessageIndex, revision):
            guard sessionId == model.activeSessionId,
                  !model.sessionTransitionPending else { return }
            applyAgentTranscript(
                sessionID: sessionId,
                agentId: agentId,
                rows: messages,
                nextMessageIndex: nextMessageIndex,
                revision: revision
            )

        case let .sessionAgentMessage(sessionId, agentId, row):
            guard sessionId == model.activeSessionId,
                  !model.sessionTransitionPending else { return }
            appendAgentMessage(agentId: agentId, row: row)

        case let .sessionAgentTombstone(sessionId, agentId, messageUuid, _):
            guard sessionId == model.activeSessionId, !model.sessionTransitionPending else { return }
            retractAgentMessage(agentId: agentId, uuid: messageUuid)

        case let .sessionStarted(sessionId, mode):
            if !isRemoteProjection, SessionMode(dto: mode) != config.sessionMode {
                if case let .resume(expected) = pendingSessionTransition,
                   canonicalSessionID(expected) != canonicalSessionID(sessionId) { return }
                if pendingSessionTransition == nil, !model.activeSessionId.isEmpty,
                   canonicalSessionID(model.activeSessionId) != canonicalSessionID(sessionId) { return }
                rejectSessionOwner("The session reported a conflicting fixed mode.")
                return
            }
            if isSideChat {
                model.activeSessionId = sessionId
                hasConfirmedSessionState = true
                return
            }
            model.promptSuggestion = nil
            model.promptSuggestionSourceCodeUnits = nil
            model.promptSuggestionUuid = nil
            // A fresh session began on the connection (1:1 with a successful
            // `NewSession`). Adopt it as active. Reset the transcript ONLY
            // when this is genuinely a new id AND no turn is streaming — so an
            // unexpected `SessionStarted` (e.g. one emitted for the initial
            // session at connect time) can never wipe a live conversation.
            // `startNewConversation` already reset locally for the user-driven
            // case; this confirms + adopts the engine-assigned id.
            let isSwitch = !sessionId.isEmpty && sessionId != model.activeSessionId
            let confirmedNewSession = pendingSessionTransition == .new
            let hadVisibleTranscript = !model.items.isEmpty || !model.messages.isEmpty
            // Resume is confirmed only by SessionResumed, because that event
            // atomically carries the replacement transcript. A bootstrap
            // SessionStarted must neither rebind the visible rows nor unblock
            // the composer while that replay is pending.
            if case .resume = pendingSessionTransition {
                return
            }
            // With no explicit NewSession transition, a different id is a
            // delayed/bootstrap event. Keep both the visible transcript and
            // its owning session id together instead of publishing mismatched
            // state (rows from A while commands target B).
            // The first send appends its optimistic user row before the lazy
            // engine reports its initial session. Adopt that first owner even
            // with visible rows, or widgets receive an empty session id and
            // incorrectly render as unavailable until history is reopened.
            let adoptingInitialSession = model.activeSessionId.isEmpty && !hasConfirmedSessionState
            if isSwitch && hadVisibleTranscript && !confirmedNewSession && !adoptingInitialSession {
                return
            }
            guard admitSessionOwner(sessionId) else { return }
            if isSwitch && !model.streaming
                && (confirmedNewSession || (!hadVisibleTranscript && !adoptingInitialSession)) {
                resetTranscriptForSessionSwitch(isNew: true)
            }
            if adoptingInitialSession && !hadVisibleTranscript && !model.streaming {
                model.isNew = true
            }
            model.storagePaused = false
            model.creditsExhausted = false
            failedAPITurn = nil
            model.pluginStatuses = []
            model.pluginToast = nil
            pluginToastTask?.cancel()
            model.activeSessionId = sessionId
            durableTurns?.bind(sessionID: sessionId)
            model.sessionMode = SessionMode(dto: mode)
            model.sessionModeKnown = true
            hasConfirmedSessionState = true
            setPendingSessionTransition(nil)
            refreshAudioSessionContext()
            if confirmedNewSession {
                model.sessionRefreshRevision &+= 1
            }
            refreshSessionAgentsAfterTransition()


        case let .sessionResumed(sessionId, mode, messages):
            guard pendingSessionTransition == .resume(sessionId) else { return }
            guard isRemoteProjection || SessionMode(dto: mode) == config.sessionMode else {
                rejectSessionOwner("The session reported a conflicting fixed mode.")
                return
            }
            model.promptSuggestion = nil
            model.promptSuggestionSourceCodeUnits = nil
            model.promptSuggestionUuid = nil
            // A prior session was resumed (1:1 with a successful
            // `ResumeSession`). Adopt it as active AND surface the restored
            // transcript the engine just hot-loaded into the running
            // orchestrator, so the scrollback shows the prior conversation
            // and the user can see exactly the context the next turn will
            // continue from. `messages` is OLDEST-FIRST and always present
            // (may be empty for a zero-message session). We clear the
            // placeholder transcript `resumeSession` left in place and append
            // each restored message as a completed bubble — the out-of-band
            // session-state sibling of `SessionList` / `SessionStarted`.
            guard admitSessionOwner(sessionId) else { return }
            invalidateTurnContext()
            model.storagePaused = false
            model.creditsExhausted = false
            failedAPITurn = nil
            model.pluginStatuses = []
            model.pluginToast = nil
            pluginToastTask?.cancel()
            replayProjectionState = nil
            model.clearAgentState()
            model.activeSessionId = sessionId
            durableTurns?.bind(sessionID: sessionId)
            model.sessionMode = SessionMode(dto: mode)
            model.sessionModeKnown = true
            hasConfirmedSessionState = true
            setPendingSessionTransition(nil)
            refreshAudioSessionContext()
            // BUG FIX: a restored message is NOT one render row. In the
            // Anthropic protocol a `tool_result` block lives in the USER
            // turn, so mapping each `MessageDto` to a single `.message`
            // rendered every restored tool result as a right-aligned user
            // bubble — and `MessageBubble`'s user branch draws only
            // `message.text`, never `detail`, so the payload was invisible
            // too. `restoredTranscript` interleaves instead: narrative
            // blocks stay a `.message`; tool calls and results are merged
            // into the ordered activities of the owning run.
            let restored = Self.restoredTranscript(
                from: messages,
                sessionID: sessionId
            )
            model.messages = restored.messages
            model.items = restored.items
            model.messageDetails = restored.details
            model.transcriptUUIDToolIDs = restored.transcriptUUIDToolIDs
            model.restoreTranscriptDisclosures()
            model.backgroundTasks = []
            model.planTasks = []
            model.isNew = messages.isEmpty
            model.streaming = false
            model.turnCompletion = nil
            model.statusLine = nil
            model.notice = nil
            // Refresh the catalog after confirming the resumed session.
            model.sessionRefreshRevision &+= 1
            refreshSessionAgentsAfterTransition()
            refreshBackgroundTasks()
            prepareDurableSessionRecovery(sessionID: sessionId)

        case .sessionEnded:
            model.contextUsage = nil
            model.accountUsage = []
            model.storagePaused = false
            model.creditsExhausted = false
            failedAPITurn = nil
            model.pluginStatuses = []
            model.pluginToast = nil
            pluginToastTask?.cancel()
            model.promptSuggestion = nil
            model.promptSuggestionSourceCodeUnits = nil
            model.promptSuggestionUuid = nil
            // The current session ended (e.g. cleared). Drop the active id;
            // the next `SessionStarted`/`SessionResumed` re-establishes one.
            model.activeSessionId = ""
            hasConfirmedSessionState = false
            model.clearAgentState()
            model.backgroundTasks = []
            setPendingSessionTransition(nil)
            invalidateTurnContext()
            model.turnCompletion = nil
            // A pending questionnaire belongs to the ended session; its
            // request id can never be answered now.
            model.pendingQuestions = []
            // The plan belonged to that session too.
            model.planTasks = []

        case let .mcpServers(servers):
            // Out-of-band MCP listing → the UI `MCPServer` model. The wire
            // intentionally carries health/name/transport only; endpoint
            // and command details are merged from the real config file by
            // the settings host, never fabricated here.
            model.mcpServers = servers.map { dto in
                let status: ConnStatus
                switch dto.status {
                case .connected: status = .connected
                case .disconnected: status = .idle
                case .error: status = .error
                @unknown default: status = .idle
                }
                return MCPServer(id: dto.name, name: dto.name, url: nil, command: "",
                                 args: [], env: [:], headers: [:], tools: nil,
                                 status: status, enabled: status == .connected,
                                 transport: MCPServer.normalizedTransport(dto.transport))
            }
            model.mcpServersLoaded = true

        case let .slashCommandCatalog(commands), let .commandsChanged(commands):
            applySlashCommandCatalog(commands)

        default:
            // Cost / message-boundary / other listing events are not rendered
            // in this surface; ignored without breaking the stream.
            break
        }
    }

    /// Test seam (the iOS analog of Android's `reduceSessionEvent`): drive one
    /// inbound `ClientEvent` through the same `apply` reducer the live listener
    /// uses, so a unit test can assert the out-of-band session-state mapping
    /// (notably `SessionResumed` → restored transcript) without standing up the
    /// engine. `internal` so `@testable import LingxiCode` reaches it; the live
    /// path still goes through `apply` directly.
    func applyForTesting(_ event: ClientEvent) {
        apply(event)
    }

    /// Construct the real callback adapter for ordering tests without
    /// building a MobileEngineHandle.
    func makeEventListenerForTesting() -> EngineListener {
        EngineListener(source: self)
    }

    /// Establish the same correlation guard as a submitted ResumeSession
    /// without constructing an engine handle. Restored-transcript tests use
    /// this before injecting the authoritative SessionResumed reply.
    func expectSessionResumeForTesting(_ sessionID: String) {
        _ = beginSessionTransition(.resume(sessionID))
    }

    private func applySlashCommandCatalog(_ commands: [SlashCommandDto]) {
        let sideNameUnits = Array("side".utf16)
        let sideChatBuiltinNameUnits = ["help", "model", "compact"].map { Array($0.utf16) }
        model.slashCommands = commands.filter { command in
            if !FusionAvailability.enabled && Self.displayText(command.name).lowercased() == "fusion" { return false }
            let nameUnits = command.name.codeUnits
            return !isSideChat || (
                nameUnits != sideNameUnits
                    && (command.source != "builtin" || sideChatBuiltinNameUnits.contains(nameUnits))
            )
        }.map { command in
            ConversationSlashCommand(
                name: Self.displayText(command.name),
                sourceNameCodeUnits: command.name.codeUnits,
                description: Self.displayText(command.description),
                aliases: command.aliases.map(Self.displayText),
                sourceAliasCodeUnits: command.aliases.map(\.codeUnits),
                argumentHint: command.argumentHint.map(Self.displayText),
                argumentNames: command.argumentNames.map(Self.displayText),
                menuDescription: command.menuDescription,
                source: command.source,
                hidden: command.hidden
            )
        }
        if !isSideChat && !commands.contains(where: { $0.name.codeUnits == sideNameUnits }) {
            model.slashCommands.append(ConversationSlashCommand(name: "side", description: String(localized: "side_chat_start_description"), aliases: [], argumentHint: "[input]", menuDescription: nil, source: "builtin", hidden: false))
        }
        model.slashCommandsLoaded = true
    }

    func beginTurnForTesting(turnId: UInt64 = 1, sessionId: String = "test-session") {
        model.activeSessionId = sessionId
        model.streaming = true
        model.turnCompletion = nil
        model.activeTurnToken = ConversationTurnToken(
            clientTurnId: turnId,
            sessionEpoch: sessionEpoch
        )
        turnSpeechSequence = 0
        currentTurnId = turnId
        executorOwnedTurnID = turnId
        activeTurnEpoch = sessionEpoch
        nextTurnId = turnId == UInt64.max ? 1 : turnId + 1
    }

    func beginDurableTurnForTesting(turnId: UInt64, sessionId: String) async throws {
        try await durableTurns?.begin(sessionID: sessionId, turnID: turnId, workspace: model.workspaceState?.cwd)
        durableCheckpointOwners[turnId] = canonicalSessionID(sessionId)
    }

    func recordDurableSequenceForTesting(turnId: UInt64, sequence: UInt64) {
        durableTurns?.updateSequence(turnID: turnId, sequence: sequence)
    }

    func durableAttachCursorForTesting() async throws -> UInt64? {
        try await durableTurns?.load()?.lastSequence
    }

    func waitForDurableCleanupForTesting() async {
        while let pending = queuedAdmissionRetirements.values.first { await pending.value }
        while let pending = durableCleanupTasks.values.first { await pending.value }
    }

    func waitForDurableRecoveryForTesting() async {
        let attempt = await waitForQueuedAdmissionRestore()
        finishQueuedAdmissionRestore(attempt)
        await durableRecoveryTask?.value
        await queuedRecoveryTask?.value
        await durableRecoveryTask?.value
    }

    func setTurnAdmissionQueryForTesting(_ query: ((String, [UInt64]) async throws -> [MobileTurnAdmissionDto])?) {
        testTurnAdmissionQuery = query
    }

    func setQueuedWithdrawalForTesting(_ withdraw: @escaping (String, UInt64) async throws -> Bool) {
        testQueuedWithdrawal = withdraw
    }

    func cancelForTesting() {
        guard model.streaming, currentTurnId != nil else { return }
        promptAdmissionGeneration = UUID()
        model.isCancelling = true
        model.statusLine = String(localized: "chat_stopping")
    }

    func setCommandSubmitterForTesting(_ submitter: ((ClientCommand) async throws -> Void)?) {
        testCommandSubmitter = submitter
    }

    #if DEBUG
    func setPromptDispatchBarrierForTesting(_ barrier: (() async -> Void)?) {
        promptDispatchBarrierForTesting = barrier
    }

    func setDurableLoadWillStartForTesting(_ observer: (() -> Void)?) {
        durableLoadWillStartForTesting = observer
    }

    func setNoAdmissionProofObserverForTesting(_ observer: ((ConversationTurnToken) -> Void)?) {
        noAdmissionProofObserverForTesting = observer
    }

    func setPromptFailureHandledForTesting(_ observer: ((ConversationTurnToken) -> Void)?) {
        promptFailureHandledForTesting = observer
    }

    func setCancelSubmissionObserverForTesting(_ observer: ((UInt64) -> Void)?) {
        cancelSubmissionObserverForTesting = observer
    }

    func setSideOwnerForTesting(parentSessionID: String, sideID: String, parentEpoch: UInt64 = 1) {
        sideParentSessionID = canonicalSessionID(parentSessionID)
        sideParentSessionEpoch = parentEpoch
        self.sideID = sideID
    }

    func setSideHandleForTesting(_ handle: MobileEngineHandle) {
        precondition(isSideChat)
        self.handle = handle
        self.mediaHostSessionEngine = handle
    }
    #endif

    func setResumeSubmitterForTesting(_ submitter: ((String, String) async throws -> Void)?) {
        testResumeSubmitter = submitter
    }

    func setBypassPermissionsConfirmerForTesting(
        _ confirmer: (() async throws -> Void)?
    ) {
        testBypassPermissionsConfirmer = confirmer
    }

    /// Append streamed text into the in-flight assistant message, creating it
    /// on the first delta of a turn.
    ///
    /// PR-4 item 1 guard: only append when a turn is actually in flight. After
    /// a cancel/turn-end we drop `streaming`/`streamingIndex`, so a late delta
    /// arriving from the engine must NOT resurrect or corrupt a message.
    private func appendDelta(_ delta: ClientTextDto, allowInactiveReplay: Bool = false) -> UUID? {
        guard model.streaming || allowInactiveReplay else { return nil }
        if let i = streamingIndex,
           model.messages.indices.contains(i),
           activeRunEndsWithBoundary(for: model.messages[i].id) {
            let row = model.messages[i].id
            let buffer = streamingTextBuffer.flatMap { $0.row == row ? $0.text : nil }
                ?? ClientTextBuffer(model.messages[i].text)
            streamingTextBuffer = (row, buffer)
            let updated = Message(role: .ai,
                                  tag: model.messages[i].tag,
                                  text: buffer.append(delta.codeUnits))
            replaceStreamingMessage(updated, preservingTextBuffer: true)
            return model.messages[i].id
        } else {
            let buffer = ClientTextBuffer()
            var opened = Message(role: .ai, text: buffer.append(delta.codeUnits))
            if !allowInactiveReplay { opened.sentAtMs = Int64(Date().timeIntervalSince1970 * 1_000) }
            opened.streamed = true
            opened.servedModel = serverFallbackModel
            appendMessage(opened)
            streamingIndex = model.messages.count - 1
            streamingTextBuffer = (opened.id, buffer)
            streamingItemIndex = model.items.count - 1
            currentResponseMessageIDs.append(opened.id)
            if let blockKey = currentAssistantBlockKey { assistantRowsByBlock[blockKey, default: []].insert(opened.id) }
            return opened.id
        }
    }

    private func bindTranscriptUUID(_ uuid: UUID, to rowIDs: Set<UUID>) {
        for rowID in rowIDs {
            guard let index = model.indexOfMessage(id: rowID) else { continue }
            var message = model.messages[index]
            message.transcriptUUID = uuid
            model.messages[index] = message
            if let itemIndex = model.indexOfMessageItem(id: rowID) { model.items[itemIndex] = .message(message) }
        }
    }

    private func activeRunEndsWithBoundary(for messageID: UUID) -> Bool {
        guard let itemIndex = activeRunItemIndex,
              model.items.indices.contains(itemIndex),
              case let .run(run) = model.items[itemIndex],
              case let .textBoundary(_, boundaryMessageID) = run.activities.last
        else { return false }
        return boundaryMessageID == messageID
    }

    private func publishTurnSpeechDelta(_ delta: String) {
        guard !delta.isEmpty, let token = activeConversationTurnToken, failedAPITurn != token else { return }
        turnSpeechSequence &+= 1
        model.turnSpeechUpdates.send(ConversationTurnSpeechUpdate(
            token: token,
            sequence: turnSpeechSequence,
            delta: delta
        ))
    }

    // MARK: restored-transcript lowering (live ResumeSession)

    /// Map one restored `MessageDto` (the engine's lowered transcript line,
    /// `SessionResumed.messages`) onto the UI `Message` the scrollback renders.
    ///
    /// The engine roles are `"user" | "assistant" | "system"`; the iOS
    /// `Message.role` is the binary user/AI split, so non-user roles render on
    /// the AI side. Voice consumes the plain-text summary. The complete typed
    /// block list is retained in `ConversationMessageDetail`
    /// so restored reasoning, tool and compaction blocks keep their identity.
    fileprivate struct RenderedMessage {
        let message: Message
        let detail: ConversationMessageDetail?
    }

    // MARK: engine-derived tool presentation (lowering)
    //
    // Straight field-for-field lowering of the additive wire DTOs onto the
    // FFI-independent mirrors the views render. NOTHING here re-parses
    // `input_json` / `result_json`: the engine already derived all of it,
    // and a second derivation on this side is exactly the drift the wire
    // fields exist to delete.

    fileprivate static func toolHeader(from dto: ToolHeaderDto) -> ConversationToolHeader {
        ConversationToolHeader(
            verb: toolVerb(from: dto.verb),
            icon: dto.icon.map(toolIcon(from:)),
            label: dto.label,
            primary: dto.primary,
            qualifier: dto.qualifier,
            count: dto.count,
            subLine: dto.subLine.map {
                ConversationToolSubLine(prefix: $0.prefix, text: $0.text)
            },
            title: dto.title
        )
    }

    private static func toolVerb(from dto: ToolVerbDto) -> ConversationToolVerb {
        switch dto {
        case .update: return .update
        case .create: return .create
        case .read: return .read
        case .search: return .search
        case .shell: return .shell
        case .output: return .output
        case .kill: return .kill
        case .fetch: return .fetch
        case .task: return .task
        case .todo: return .todo
        case .skill: return .skill
        case .generic: return .generic
        @unknown default:
            // `#[non_exhaustive]`: a verb this build does not know still
            // renders — as the engine's English label, via `.generic`.
            return .generic
        }
    }

    private static func toolIcon(from dto: ToolIconDto) -> ConversationToolIcon {
        switch dto {
        case .read: return .read
        case .search: return .search
        case .list: return .list
        case .edit: return .edit
        case .terminal: return .terminal
        case .globe: return .globe
        case .agent: return .agent
        case .listChecks: return .listChecks
        case .sparkles: return .sparkles
        case .plug: return .plug
        case .output: return .output
        case .stop: return .stop
        case .wrench: return .wrench
        @unknown default: return .wrench
        }
    }

    fileprivate static func resultDisplay(
        from dto: ToolResultDisplayDto
    ) -> ConversationToolResultDisplay {
        ConversationToolResultDisplay(
            headline: dto.headline,
            headlineKind: dto.headlineKind.map(headlineKind(from:)),
            headlineArgs: dto.headlineArgs,
            diff: dto.diff.map(structuredDiff(from:)),
            body: dto.body,
            bodyLines: dto.bodyLines,
            bodyTruncated: dto.bodyTruncated,
            collapsed: dto.collapsed
        )
    }

    private static func headlineKind(
        from dto: HeadlineKindDto
    ) -> ConversationResultHeadlineKind {
        switch dto {
        case .added: return .added
        case .removed: return .removed
        case .addedRemoved: return .addedRemoved
        case .linesRead: return .linesRead
        case .linesReadPartial: return .linesReadPartial
        case .filesFound: return .filesFound
        case .filesFoundTruncated: return .filesFoundTruncated
        case .linesFound: return .linesFound
        case .matchesFound: return .matchesFound
        case .interrupted: return .interrupted
        case .noContent: return .noContent
        case .failed: return .failed
        case .plain: return .plain
        @unknown default:
            // An unknown kind falls back to the engine's own English
            // `headline` string, which `.plain` renders verbatim.
            return .plain
        }
    }

    private static func structuredDiff(
        from dto: StructuredDiffDto
    ) -> ConversationStructuredDiff {
        ConversationStructuredDiff(
            filePath: dto.filePath,
            language: dto.language,
            gutterWidth: dto.gutterWidth,
            additions: dto.additions,
            removals: dto.removals,
            truncatedRows: dto.truncatedRows,
            rows: dto.rows.map(diffRow(from:))
        )
    }

    private static func diffRow(from dto: DiffRowDto) -> ConversationDiffRow {
        ConversationDiffRow(
            kind: diffLineKind(from: dto.kind),
            lineNo: dto.lineNo,
            hunk: dto.hunk,
            wordDiffed: dto.wordDiffed,
            segments: dto.segments.map(codeSegment(from:))
        )
    }

    private static func diffLineKind(
        from dto: DiffLineKindDto
    ) -> ConversationDiffLineKind {
        switch dto {
        case .add: return .add
        case .remove: return .remove
        case .context: return .context
        @unknown default: return .context
        }
    }

    private static func codeSegment(from dto: CodeSegmentDto) -> ConversationCodeSegment {
        ConversationCodeSegment(
            text: dto.text,
            // `class` is a Swift keyword; the generated property is backticked.
            syntax: syntaxClass(from: dto.`class`),
            rgb: dto.rgb,
            bold: dto.bold,
            italic: dto.italic,
            underline: dto.underline,
            emph: dto.emph
        )
    }

    private static func syntaxClass(from dto: SyntaxClassDto) -> ConversationSyntaxClass {
        switch dto {
        case .plain: return .plain
        case .keyword: return .keyword
        case .typeName: return .typeName
        case .function: return .function
        case .stringLit: return .stringLit
        case .number: return .number
        case .comment: return .comment
        case .punctuation: return .punctuation
        // `operator` is a Swift keyword; the generated case is backticked.
        case .`operator`: return .op
        case .variable: return .variable
        case .constant: return .constant
        case .attribute: return .attribute
        @unknown default: return .plain
        }
    }

    fileprivate static func planTask(from dto: PlanTaskDto) -> ConversationPlanTask {
        ConversationPlanTask(
            taskId: dto.id,
            subject: dto.subject,
            activeForm: dto.activeForm,
            state: planTaskState(from: dto.state)
        )
    }

    private static func planTaskState(
        from dto: PlanTaskStateDto
    ) -> ConversationPlanTaskState {
        switch dto {
        case .pending: return .pending
        case .inProgress: return .inProgress
        case .completed: return .completed
        @unknown default: return .pending
        }
    }

    /// Lower one wire `AskUserQuestionRequestDto` onto the FFI-independent
    /// model the chat surface renders.
    fileprivate static func pendingQuestion(
        from dto: AskUserQuestionRequestDto
    ) -> ConversationPendingQuestion {
        ConversationPendingQuestion(
            requestId: dto.requestId,
            questions: dto.questions.map { question in
                ConversationAskQuestion(
                    question: question.question.displayText,
                    header: question.header.displayText,
                    options: question.options.map { option in
                        ConversationAskOption(
                            label: option.label.displayText,
                            description: option.description.displayText,
                            preview: option.preview?.displayText,
                            sourceLabelCodeUnits: option.label.codeUnits
                        )
                    },
                    multiSelect: question.multiSelect,
                    sourceQuestionCodeUnits: question.question.codeUnits
                )
            },
            timeoutSecs: dto.timeoutSecs
        )
    }

    /// Split an assistant response at tool/reasoning boundaries. The run
    /// ledger owns those activities; message bubbles retain only narrative
    /// text and compact-boundary content.
    private static func narrativeSegments(from dto: MessageDto) -> [RenderedMessage] {
        let role: Role = (dto.role == "user") ? .user : .ai
        var segments: [RenderedMessage] = []
        var narrative: [ConversationMessageBlock] = []
        var hasResponseText = false
        var attachedImages = false

        func flush() {
            guard !narrative.isEmpty else { return }
            let detail = ConversationMessageDetail(blocks: narrative)
            var message = Message(
                role: role,
                text: text(from: narrative),
                images: attachedImages ? [] : uiMessageImages(from: dto.images),
                isNotice: role == .ai && (dto.role != "assistant" || !hasResponseText)
            )
            message.sentAtMs = dto.sentAtMs
            message.skillName = role == .user ? dto.skillName : nil
            message.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
            if role == .user, !attachedImages { message.visualizationContext = visualizationChip(from: dto) }
            segments.append(RenderedMessage(message: message, detail: detail))
            attachedImages = true
            narrative = []
            hasResponseText = false
        }

        for block in dto.blocks {
            switch block {
            case .text, .compactBoundary, .page:
                if let lowered = messageBlock(from: block) {
                    if case .text = block { hasResponseText = true }
                    narrative.append(lowered)
                }
            case let .visualization(reference):
                flush()
                var slot = visualizationMessage(reference: reference)
                slot.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
                segments.append(RenderedMessage(message: slot, detail: nil))
            case .thinking, .redactedThinking, .toolUse, .toolResult:
                flush()
            }
        }
        flush()
        if !dto.images.isEmpty && !attachedImages {
            var imageMessage = Message(role: role, text: "", images: uiMessageImages(from: dto.images))
            imageMessage.sentAtMs = dto.sentAtMs
            imageMessage.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
            segments.append(RenderedMessage(message: imageMessage, detail: nil))
        }
        return segments
    }

    /// A restored widget row: `ready` with a reference, otherwise the
    /// revision is gone and the card says so.
    fileprivate static func visualizationMessage(reference: VisualizationRefDto?, id: UUID = UUID()) -> Message {
        var message = Message(id: id, role: .ai, text: "")
        message.visualization = reference.map {
            MessageVisualization(status: .ready, id: $0.id, revision: $0.revision)
        } ?? MessageVisualization(status: .unavailable)
        return message
    }

    fileprivate static func visualizationChip(from dto: MessageDto) -> VisualizationContextChip? {
        guard dto.role == "user", let context = dto.visualizationContext else { return nil }
        return VisualizationContextChip(id: context.id, revision: context.revision, title: context.title)
    }

    /// Lower ONE wire block. `nil` for a block with nothing to show (blank
    /// text) or one this build does not understand.
    private static func messageBlock(
        from block: MessageBlockDto
    ) -> ConversationMessageBlock? {
        switch block {
        case let .text(text):
            let displayText = text.displayText
            return displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : .text(displayText)
        case let .thinking(thinking, signature):
            return thinking.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil :
                .thinking(text: thinking, signature: signature)
        case .redactedThinking:
            return .redactedThinking
        case .visualization:
            // Widgets are their own rows, never part of a bubble.
            return nil
        case .page:
            // Private pages stay on their publishing computer.
            return .text(String(localized: "private_page_unavailable"))
        case let .compactBoundary(messagesBefore, messagesAfter, summary):
            return .compactBoundary(
                messagesBefore: Int(messagesBefore),
                messagesAfter: Int(messagesAfter),
                summary: summary
            )
        case let .toolUse(id, tool, inputJson, header):
            return .toolUse(
                id: id,
                tool: tool,
                inputJson: inputJson,
                header: toolHeader(from: header)
            )
        case let .toolResult(id, tool, resultJson, isError, display):
            return .toolResult(
                id: id,
                tool: tool,
                isError: isError,
                resultJson: resultJson,
                display: resultDisplay(from: display)
            )
        @unknown default:
            return nil
        }
    }

    // MARK: restored-transcript rebuild (BUG FIX)

    /// The interleaved render list a resumed session produces.
    fileprivate struct RestoredTranscript {
        var remoteLeadingTurn: RemoteLeadingTurn?
        var messages: [Message] = []
        var items: [ConversationRenderItem] = []
        var details: [UUID: ConversationMessageDetail] = [:]
        var transcriptUUIDToolIDs: [UUID: String] = [:]
    }

    /// Canonicalize the current ToolResultDisplayDto for restored-message
    /// identity. Its string fields are encoded as UTF-16 code units so display
    /// text and diff paths are not normalized or lossy-rendered.
    private static func toolResultDisplaySignature(_ dto: ToolResultDisplayDto) -> String {
        func text(_ value: String?) -> String {
            guard let value else { return "n;" }
            let units = Array(value.utf16)
            let hex = units.map { unit -> String in
                let digits = String(unit, radix: 16)
                return String(repeating: "0", count: max(0, 4 - digits.count)) + digits
            }
            return "s\(units.count):\(hex.joined(separator: ","));"
        }

        func headlineKind(_ kind: HeadlineKindDto?) -> String? {
            guard let kind else { return nil }
            switch kind {
            case .added: return "added"
            case .removed: return "removed"
            case .addedRemoved: return "added_removed"
            case .linesRead: return "lines_read"
            case .linesReadPartial: return "lines_read_partial"
            case .filesFound: return "files_found"
            case .filesFoundTruncated: return "files_found_truncated"
            case .linesFound: return "lines_found"
            case .matchesFound: return "matches_found"
            case .interrupted: return "interrupted"
            case .noContent: return "no_content"
            case .failed: return "failed"
            case .plain: return "plain"
            @unknown default: return "unknown"
            }
        }

        func diffLineKind(_ kind: DiffLineKindDto) -> String {
            switch kind {
            case .add: return "add"
            case .remove: return "remove"
            case .context: return "context"
            @unknown default: return "unknown"
            }
        }

        func syntaxClass(_ kind: SyntaxClassDto) -> String {
            switch kind {
            case .plain: return "plain"
            case .keyword: return "keyword"
            case .typeName: return "type_name"
            case .function: return "function"
            case .stringLit: return "string_lit"
            case .number: return "number"
            case .comment: return "comment"
            case .punctuation: return "punctuation"
            case .`operator`: return "operator"
            case .variable: return "variable"
            case .constant: return "constant"
            case .attribute: return "attribute"
            @unknown default: return "unknown"
            }
        }

        let diff: String
        if let structured = dto.diff {
            let rows = structured.rows.map { row in
                let segments = row.segments.map { segment in
                    [
                        text(segment.text),
                        text(syntaxClass(segment.`class`)),
                        text(segment.rgb.map { String($0) }),
                        text(segment.bold ? "1" : "0"),
                        text(segment.italic ? "1" : "0"),
                        text(segment.underline ? "1" : "0"),
                        text(segment.emph ? "1" : "0"),
                    ].joined()
                }.joined()
                return [
                    text(diffLineKind(row.kind)),
                    text(String(row.lineNo)),
                    text(String(row.hunk)),
                    text(row.wordDiffed ? "1" : "0"),
                    text(String(row.segments.count)),
                    segments,
                ].joined()
            }.joined()
            diff = [
                "diff:some;",
                text(structured.filePath),
                text(structured.language),
                text(String(structured.gutterWidth)),
                text(String(structured.additions)),
                text(String(structured.removals)),
                text(String(structured.truncatedRows)),
                text(String(structured.rows.count)),
                rows,
            ].joined()
        } else {
            diff = "diff:none;"
        }

        return [
            "display:some;",
            text(dto.headline),
            text(headlineKind(dto.headlineKind)),
            text(String(dto.headlineArgs.count)),
            dto.headlineArgs.map { text(String($0)) }.joined(),
            diff,
            text(dto.body),
            text(String(dto.bodyLines)),
            text(dto.bodyTruncated ? "1" : "0"),
            text(dto.collapsed ? "1" : "0"),
        ].joined()
    }

    /// Distinguish temporary main-session rows before a durable UUID exists.
    static func messageSignature(_ dto: MessageDto) -> String {
        func field(_ value: String) -> String { "\(value.utf8.count):\(value)" }
        func field(_ value: ClientTextDto) -> String {
            let units = value.codeUnits.map { String($0, radix: 16) }.joined(separator: "-")
            return "utf16|\(value.codeUnits.count):\(units)"
        }
        let blocks = dto.blocks.map { block -> String in
            switch block {
            case let .text(text): return "text|\(field(text))"
            case let .thinking(thinking, signature):
                return "thinking|\(field(thinking))|\(field(signature ?? ""))"
            case let .redactedThinking(data): return "redacted|\(field(data))"
            case let .compactBoundary(before, after, summary):
                return "compact|\(before)|\(after)|\(field(summary))"
            case let .toolUse(id, tool, inputJson, _):
                return "tool-use|\(field(id))|\(field(tool))|\(field(inputJson))"
            case let .toolResult(id, tool, resultJson, isError, display):
                return [
                    "tool-result",
                    field(id),
                    field(tool),
                    field(resultJson),
                    String(isError),
                    field(toolResultDisplaySignature(display)),
                ].joined(separator: "|")
            case let .visualization(reference):
                return "visualization|\(field(reference?.id ?? ""))|\(reference?.revision ?? 0)"
            @unknown default: return "unknown"
            }
        }.joined(separator: "|")
        let images = dto.images.map { "image|\(field($0.mediaType))|\(field($0.url))" }.joined(separator: "|")
        let wakeup = dto.loopWakeup.map {
            "|loop|\(field($0.message))|\(field($0.companion ?? ""))|\($0.streak)|\($0.sinceMs)"
        } ?? ""
        return "role|\(field(dto.role))|blocks|\(field(blocks))|images|\(field(images))" + wakeup
    }

    /// Stable UUID for a message occurrence. FNV-1a with two independent
    /// lanes is sufficient here: the result is only a UI identity, not a
    /// security token, and remains deterministic across process launches.
    private static func stableUUID(_ key: String) -> UUID {
        var first: UInt64 = 14_695_981_039_346_656_037
        var second: UInt64 = 10_995_116_282_111
        for byte in key.utf8 {
            first ^= UInt64(byte)
            first &*= 1_099_511_628_211
            second ^= UInt64(byte) &+ 0x9d
            second &*= 1_099_511_628_211
        }
        let bytes: uuid_t = (
            UInt8(truncatingIfNeeded: first >> 56),
            UInt8(truncatingIfNeeded: first >> 48),
            UInt8(truncatingIfNeeded: first >> 40),
            UInt8(truncatingIfNeeded: first >> 32),
            UInt8(truncatingIfNeeded: first >> 24),
            UInt8(truncatingIfNeeded: first >> 16),
            UInt8(truncatingIfNeeded: first >> 8),
            UInt8(truncatingIfNeeded: first),
            UInt8(truncatingIfNeeded: second >> 56),
            UInt8(truncatingIfNeeded: second >> 48),
            UInt8(truncatingIfNeeded: second >> 40),
            UInt8(truncatingIfNeeded: second >> 32),
            UInt8(truncatingIfNeeded: second >> 24),
            UInt8(truncatingIfNeeded: second >> 16),
            UInt8(truncatingIfNeeded: second >> 8),
            UInt8(truncatingIfNeeded: second)
        )
        return UUID(uuid: bytes)
    }

    /// Rebuild the scrollback from `SessionResumed.messages`.
    ///
    /// One `MessageDto` is NOT one row. In the Anthropic protocol a
    /// `tool_result` block lives in the USER turn, so a 1:1 mapping put every
    /// restored tool result inside a right-aligned user bubble whose renderer
    /// only ever draws `message.text` — the result payload was both misplaced
    /// and invisible. Here, narrative blocks (text / thinking / compaction)
    /// accumulate into a `.message`, and a whole user-initiated turn becomes
    /// one terminal `.run` row anchored after its final assistant message.
    ///
    /// The pair spans two turns, so a `toolResult` MERGES onto the row its
    /// `toolUse` opened (matched by tool-use id) rather than adding a second
    /// run. An orphan result — the assistant turn was compacted away — still
    /// gets a terminal run of its own.
    fileprivate static func restoredTranscript(
        from dtos: [MessageDto],
        sessionID: String,
        identityPrefix: String? = nil,
        agentRows: [SessionAgentMessageRowDto]? = nil,
        finalizeOrphans: Bool = true,
        remoteFirstIndex: UInt64? = nil
    ) -> RestoredTranscript {
        var out = RestoredTranscript()
        let identityPrefix = identityPrefix ?? sessionID
        var occurrenceCounts: [String: Int] = [:]
        var pendingRun: ConversationExecutionRun?
        var pendingRunAnchorMessageID: UUID?
        var restoredRunSequence = 0
        var pendingRunIDHint: String?

        func ensurePendingRun() {
            guard pendingRun == nil else { return }
            restoredRunSequence += 1
            let runIdentity = pendingRunIDHint
                ?? "\(identityPrefix)|run|\(restoredRunSequence)"
            pendingRun = ConversationExecutionRun(
                id: "restored-\(stableUUID(runIdentity).uuidString)",
                sessionId: sessionID,
                turnId: nil,
                status: .restored
            )
        }

        func appendActivity(_ activity: ConversationExecutionActivity) {
            pendingRun?.activities.append(activity)
        }

        func finishPendingRun(before index: Int) {
            defer {
                if remoteFirstIndex != nil, out.remoteLeadingTurn == nil {
                    out.remoteLeadingTurn = RemoteLeadingTurn(rows: Array(dtos.prefix(index)),
                        messageCount: out.messages.count, itemCount: out.items.count)
                }
            }
            guard var run = pendingRun else { return }
            // A resumed session has no live turn owner. A call without a
            // persisted result is terminally incomplete, never live work in
            // this process.
            if finalizeOrphans && run.tools.contains(where: { $0.status == .running }) {
                for index in run.tools.indices where run.tools[index].status == .running {
                    run.tools[index].status = .unknown
                }
            }
            // MessageDto does not carry the turn outcome. Do not promote a
            // failed/cancelled tool into the whole Agent result: an Agent can
            // recover and finish after either. The run is only known to be a
            // settled history row; individual tool colors retain the facts
            // that are actually present on the wire.
            run.status = finalizeOrphans
                ? .restored
                : (run.tools.contains(where: { $0.status == .running }) ? .running : .completed)

            if let pendingRunAnchorMessageID,
               let anchorIndex = out.items.firstIndex(where: { item in
                   guard case let .message(message) = item else { return false }
                   return message.id == pendingRunAnchorMessageID
               }) {
                // The run starts when the assistant turn starts, so keep
                // the activity before its narrative message: user → run
                // activity → assistant. This avoids moving a completed run
                // to the tail and preserves wire order after resume.
                out.items.insert(.run(run), at: anchorIndex)
            } else {
                out.items.append(.run(run))
            }
            pendingRun = nil
            pendingRunAnchorMessageID = nil
        }

        for (dtoIndex, dto) in dtos.enumerated() {
            let messageIdentity: String
            if let agentRows {
                messageIdentity = "\(identityPrefix)|row|\(agentRows[dtoIndex].messageUuid)"
            } else if let remoteFirstIndex {
                // Absolute wire positions keep repeated, UUID-less rows stable
                // when identical messages are loaded before the visible anchor.
                let index = remoteFirstIndex &+ UInt64(dtoIndex)
                messageIdentity = dto.transcriptUuid ?? "\(identityPrefix)|message-index|\(index)"
            } else {
                if let uuid = dto.transcriptUuid {
                    messageIdentity = uuid
                } else {
                    // Main-session transient projections have no durable row UUID.
                    let signature = messageSignature(dto)
                    let occurrence = occurrenceCounts[signature, default: 0]
                    occurrenceCounts[signature] = occurrence + 1
                    messageIdentity = "\(identityPrefix)|message|\(signature)|occurrence|\(occurrence)"
                }
            }
            if let fire = dto.loopWakeup {
                finishPendingRun(before: dtoIndex)
                var wakeup = Message(id: stableUUID(messageIdentity), role: .ai, text: fire.message)
                wakeup.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
                wakeup.loopWakeupStreak = fire.streak
                if fire.streak > 0, let start = out.items.lastIndex(where: { item in
                    if case let .message(message) = item { return message.loopWakeupStreak != nil }
                    return false
                }) {
                    wakeup.loopFoldedItemIDs = Set(out.items[start...].map(\.id))
                }
                out.messages.append(wakeup)
                out.items.append(.message(wakeup))
                if let companion = fire.companion {
                    var row = Message(id: stableUUID(messageIdentity + "|companion"), role: .ai, text: companion, isNotice: true)
                    row.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
                    out.messages.append(row)
                    out.items.append(.message(row))
                }
                continue
            }
            if let uuid = dto.transcriptUuid.flatMap(UUID.init(uuidString:)), let toolID = dto.blocks.compactMap({ block -> String? in
                switch block {
                case let .toolUse(id, _, _, _): return id
                case let .toolResult(toolUseId, _, _, _, _): return toolUseId
                default: return nil
                }
            }).first { out.transcriptUUIDToolIDs[uuid] = toolID }
            pendingRunIDHint = messageIdentity
            let role: Role = (dto.role == "user") ? .user : .ai
            let isAssistant = dto.role == "assistant"
            let containsToolResult = dto.blocks.contains { block in
                if case .toolResult = block { return true }
                return false
            }
            let startsNewUserTurn = dto.role == "user"
                && dto.skillName == nil
                && !containsToolResult
                && dto.blocks.contains { messageBlock(from: $0) != nil }
            if startsNewUserTurn {
                finishPendingRun(before: dtoIndex)
            }
            if isAssistant {
                ensurePendingRun()
            }
            var narrative: [ConversationMessageBlock] = []
            var hasResponseText = false
            var narrativeSequence = 0
            var reasoningSequence = 0
            let dtoImages = uiMessageImages(from: dto.images)
            var attachedImages = false

            func flushNarrative() {
                guard !narrative.isEmpty else { return }
                let detail = ConversationMessageDetail(blocks: narrative)
                var message = Message(
                    id: stableUUID("\(messageIdentity)|narrative|\(narrativeSequence)"),
                    role: role,
                    text: text(from: narrative),
                    images: attachedImages ? [] : dtoImages,
                    isNotice: role == .ai && (!isAssistant || !hasResponseText)
                )
                message.sentAtMs = dto.sentAtMs
                message.skillName = role == .user ? dto.skillName : nil
                message.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
                if role == .user, !attachedImages { message.visualizationContext = visualizationChip(from: dto) }
                attachedImages = true
                narrativeSequence += 1
                out.messages.append(message)
                out.items.append(.message(message))
                out.details[message.id] = detail
                if isAssistant {
                    pendingRunAnchorMessageID = message.id
                    appendActivity(.textBoundary(
                        id: "boundary-\(messageIdentity)-\(narrativeSequence)",
                        messageID: message.id
                    ))
                }
                narrative = []
                hasResponseText = false
            }

            for block in dto.blocks {
                switch block {
                case let .visualization(reference):
                    flushNarrative()
                    var slot = visualizationMessage(
                        reference: reference,
                        id: stableUUID("\(messageIdentity)|visualization|\(narrativeSequence)")
                    )
                    slot.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
                    narrativeSequence += 1
                    out.messages.append(slot)
                    out.items.append(.message(slot))
                    if isAssistant {
                        pendingRunAnchorMessageID = slot.id
                    }
                case let .toolUse(id, tool, inputJson, header):
                    flushNarrative()
                    ensurePendingRun()
                    appendActivity(.tool(id: id))
                    let lowered = toolHeader(from: header)
                    let trace = ConversationToolTrace(
                        planDocument: PlanDocument.tool(tool, json: inputJson),
                        id: id,
                        tool: tool,
                        // Temporarily running until the matching result is
                        // seen; finalization marks an orphan as failed.
                        status: .running,
                        inputSummary: nil,
                        elapsedMs: nil,
                        header: lowered,
                        display: nil
                    )
                    if let index = pendingRun?.tools.firstIndex(where: { $0.id == id }) {
                        pendingRun?.tools[index] = trace
                    } else {
                        pendingRun?.tools.append(trace)
                    }

                case let .toolResult(id, tool, resultJson, isError, display):
                    flushNarrative()
                    ensurePendingRun()
                    if pendingRun?.activities.contains(where: {
                        if case let .tool(existing) = $0 { return existing == id }
                        return false
                    }) != true {
                        appendActivity(.tool(id: id))
                    }
                    let lowered = resultDisplay(from: display)
                    let status: ConversationToolStatus =
                        ConversationExecutionParsing.isCancellationResult(resultJson)
                            ? .cancelled
                            : (isError ? .failed : .completed)
                    if let index = pendingRun?.tools.firstIndex(where: { $0.id == id }),
                       let existing = pendingRun?.tools[index] {
                        var merged = existing
                        merged.status = status
                        merged.display = lowered
                        merged.questionAnswers = isError ? nil : ConversationAnsweredQuestion.parse(tool: tool, json: resultJson)
                        merged.localApp = isError ? nil : PublishedLocalApp.parse(tool: tool, json: resultJson)
                        merged.images = status == .completed ? ToolImages.parse(tool: existing.tool, json: resultJson) : []
                        merged.spawnedAgentID = ConversationExecutionParsing.spawnedAgentID(tool: tool, resultJson: resultJson)
                        pendingRun?.tools[index] = merged
                    } else {
                        let trace = ConversationToolTrace(
                            id: id,
                            tool: tool,
                            status: status,
                            inputSummary: nil,
                            elapsedMs: nil,
                            header: nil,
                            display: lowered,
                            spawnedAgentID: ConversationExecutionParsing.spawnedAgentID(tool: tool, resultJson: resultJson),
                            questionAnswers: isError ? nil : ConversationAnsweredQuestion.parse(tool: tool, json: resultJson),
                            localApp: isError ? nil : PublishedLocalApp.parse(tool: tool, json: resultJson),
                            images: status == .completed ? ToolImages.parse(tool: tool, json: resultJson) : []
                        )
                        pendingRun?.tools.append(trace)
                    }

                default:
                    if let lowered = messageBlock(from: block) {
                        if isAssistant,
                           case let .thinking(text, _) = lowered {
                            flushNarrative()
                            if let index = pendingRun?.activities.indices.last,
                               case let .reasoning(id, current) = pendingRun?.activities[index] {
                                pendingRun?.activities[index] = .reasoning(id: id, text: current + text)
                            } else {
                                reasoningSequence += 1
                                appendActivity(.reasoning(
                                    id: "reasoning-\(messageIdentity)-\(reasoningSequence)",
                                    text: text
                                ))
                            }
                            pendingRun?.reasoning += text
                        } else if isAssistant, case .redactedThinking = lowered {
                            flushNarrative()
                            let text = String(localized: "chat_redacted_thinking")
                            reasoningSequence += 1
                            appendActivity(.reasoning(
                                id: "reasoning-\(messageIdentity)-\(reasoningSequence)-redacted",
                                text: text
                            ))
                            pendingRun?.reasoning += text
                        } else {
                            if case .text = block { hasResponseText = true }
                            narrative.append(lowered)
                        }
                    }
                }
            }
            flushNarrative()
            if !dtoImages.isEmpty && !attachedImages {
                var message = Message(
                    id: stableUUID("\(messageIdentity)|images"),
                    role: role,
                    text: "",
                    images: dtoImages
                )
                message.sentAtMs = dto.sentAtMs
                message.transcriptUUID = dto.transcriptUuid.flatMap(UUID.init(uuidString:))
                out.messages.append(message)
                out.items.append(.message(message))
            }
        }
        finishPendingRun(before: dtos.count)
        return out
    }

    /// Flatten structured blocks into the plain transcript text the rest of
    /// the app still consumes. The chat renderer itself uses the structured
    /// blocks for display.
    private static func text(from blocks: [ConversationMessageBlock]) -> String {
        blocks.compactMap { block -> String? in
            switch block {
            case let .text(text):
                return text
            case let .thinking(text, _):
                return text
            case .redactedThinking:
                return String(localized: "chat_redacted_thinking")
            case .compactBoundary:
                return String(localized: "chat_compacted_label")
            case let .toolUse(_, _, _, header):
                // The voice summary uses the same structured title as the transcript.
                return ToolDisplayText.title(header)
            case let .toolResult(_, _, isError, _, display):
                let body = ToolDisplayText.headline(display)
                    ?? String(localized: isError ? "chat_tool_result_failed" : "chat_tool_result_completed")
                return isError ? body : String(localized: "chat_tool_result_summary \(body)")
            }
        }
        .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        .joined(separator: "\n\n")
    }

    /// Map the lowered `ErrorKindDto` onto the UI-facing `ConversationError.Kind`.
    private static func kind(from dto: ErrorKindDto) -> ConversationError.Kind {
        switch dto {
        case .transport: return .transport
        case .protocol: return .protocol
        case .server: return .server
        case .maxTurns: return .maxTurns
        case .rejected: return .rejected
        case .internal: return .internal
        @unknown default: return .internal
        }
    }

    private func fail(_ kind: ConversationError.Kind, _ message: String, clearDurable: Bool = true) {
        if let cancellationOperation,
           cancellationOperation.turnId == currentTurnId {
            // An engine error racing Cancel is not terminal ownership
            // proof. Keep the durable record and correlator so the caller
            // can retry Stop (or receive the later matching recovery
            // snapshot) instead of silently opening a second turn.
            model.error = ConversationError(kind: kind, message: message)
            if unresolvedRecoveryTurnID != cancellationOperation.turnId {
                model.streaming = true
            }
            model.statusLine = nil
            return
        }
        let settledTurn = currentTurnId != nil
        if let currentTurnId {
            if clearDurable { clearDurableCheckpoint(currentTurnId) }
            else if let owner = durableCheckpointOwners[currentTurnId] {
                durableUnconfirmedOwners.insert(owner)
            }
            if unresolvedRecoveryTurnID == currentTurnId {
                unresolvedRecoveryTurnID = nil
                needsDurableForegroundRecoveryTurnID = nil
            }
            reattachedTurnIDs.remove(currentTurnId)
            model.hasInactiveDurableRecovery = false
            model.hasUnresolvedTurnRecovery = false
            executorOwnedTurnID = nil
        }
        if let raw = pendingSlashRaw, !SlashMessagePlacement.echoesRequest(raw) {
            model.commandResult = ConversationCommandOutput(id: "slash-error-\(currentTurnId ?? 0)", command: raw, text: message, isError: true)
            model.error = nil
        } else {
            model.error = ConversationError(kind: kind, message: message)
        }
        model.streaming = false
        model.statusLine = nil
        publishActiveTurnCompletion(.failed)
        // Permission requests are engine-scoped, not owned by this main turn.
        // A background task can still be parked after the visible turn
        // fails, so only an explicit approve/deny (or engine teardown) may
        // remove its request from the queue.
        clearTurnPointers(keepEpoch: false)
        if settledTurn {
            requestSessionCatalogRefreshAfterSettledTurn()
        }
    }

    private func retainPendingSideInputAsUnconfirmed() {
        guard isSideChat, let pendingSideInput else { return }
        unconfirmedSideInputs.append(pendingSideInput)
        self.pendingSideInput = nil
    }

    private func restoreFailedSideSubmission() {
        guard isSideChat, let pendingSideInput else { return }
        self.pendingSideInput = nil
        failedSideInput = pendingSideInput
        deliverFailedSideSubmission()
    }

    private func deliverFailedSideSubmission() {
        guard let failedSideInput, let onSideSubmissionFailure else { return }
        self.failedSideInput = nil
        onSideSubmissionFailure(failedSideInput.text, failedSideInput.sourceCodeUnits, failedSideInput.images)
    }

    // MARK: model selection (SHIP-BLOCKER #2)

    /// Reflect the engine's active model without saving a new preference.
    /// Boot, listings, and resumed sessions can also report a model; only a
    /// successful explicit switch in the shared engine owns persistence.
    private func applyActiveModel(_ id: String, source: ClientTextDto? = nil) {
        guard !id.isEmpty else { return }
        if model.activeModelId != id { model.proactivity = nil }
        model.activeModelId = id
        model.activeModelSource = source.map(Self.displayText)
        refreshAudioSessionContext()
    }

    /// Keep the model chip on the confirmed selection until ModelChanged
    /// arrives. A failed control command must not terminate the active reply.
    func setModel(_ id: String) {
        guard !changingSessionAccount, !id.isEmpty, id != model.activeModelId else { return }
        model.controlsError = nil
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.submitCommand(.setModel(model: id.clientTextDto))
            } catch {
                self.model.controlsError = String(localized: "chat_switch_model_failed \(error)")
            }
        }
    }

    func changeProactivity(_ action: ConversationProactivity.Action) {
        guard let control = model.proactivity, !isSideChat, !model.planActive,
              pendingPlanMode == nil, !model.controlsPending, !model.streaming,
              !model.slashCommandPending, !model.sessionTransitionPending,
              !hasActiveRealtimeAudio, isAvailableForPrompts else { return }
        let command: ClientCommand
        switch action {
        case .enable(let enabled):
            guard enabled != control.optedIn, !enabled || control.optInAvailable else { return }
            command = .initializeProactivity(proactivity: enabled, reinitialize: nil)
        case .select(let level):
            guard control.optedIn, control.selectorGate, control.level != level,
                  ["ask", "default", "proactive"].contains(level) else { return }
            // A previous full-access confirmation must not elevate a later level change.
            command = .setProactivityLevel(level: level, offerBypass: false)
        }
        let epoch = sessionEpoch
        model.controlsPending = true
        model.controlsError = nil
        Task { [weak self] in
            guard let self, self.sessionEpoch == epoch else { return }
            defer { if self.sessionEpoch == epoch { self.model.controlsPending = false } }
            guard self.model.proactivity == control, !self.model.sessionTransitionPending,
                  !self.model.planActive, self.isAvailableForPrompts else { return }
            do {
                try await self.submitCommand(command, expectedSessionEpoch: epoch)
            } catch {
                if self.sessionEpoch == epoch { self.model.controlsError = error.localizedDescription }
            }
        }
    }

    func setPlanMode(_ enabled: Bool) {
        guard supportsPlanMode, enabled != model.planActive, pendingPlanMode == nil, !model.controlsPending,
              !model.streaming, !model.slashCommandPending, !model.sessionTransitionPending,
              !hasActiveRealtimeAudio, isAvailableForPrompts else { return }
        let request = PlanModeRequest(epoch: sessionEpoch, enabled: enabled)
        pendingPlanMode = request
        model.controlsError = nil
        Task { [weak self] in
            guard let self, self.pendingPlanMode?.id == request.id else { return }
            do {
                // Only the engine's controls snapshot confirms a transition.
                try await self.submitCommand(.setPlanMode(enabled: enabled), expectedSessionEpoch: request.epoch)
            } catch {
                guard self.sessionEpoch == request.epoch, self.pendingPlanMode?.id == request.id else { return }
                self.pendingPlanMode = nil
                self.model.controlsError = error.localizedDescription
            }
        }
    }

    func setPermissionMode(_ mode: String) {
        guard mode != "bypassPermissions" else {
            model.controlsError = "Confirm Full Access from the conversation controls."
            return
        }
        let previous = model.requestedPermissionMode
        model.requestedPermissionMode = mode
        model.controlsPending = true
        model.controlsError = nil
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.submitCommand(.setPermissionMode(mode: mode))
                self.model.controlsPending = false
            } catch {
                self.model.requestedPermissionMode = previous
                self.model.controlsPending = false
                self.model.controlsError = error.localizedDescription
            }
        }
    }

    func confirmAndSetBypassPermissions(suppressWarning: Bool) {
        let previous = model.requestedPermissionMode
        model.requestedPermissionMode = "bypassPermissions"
        model.controlsPending = true
        model.controlsError = nil
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.confirmBypassPermissionsForCurrentSession()
                try await self.submitCommand(.setPermissionMode(mode: "bypassPermissions"))
                if suppressWarning && !self.isSideChat {
                    self.permissionModeRepository.setBypassWarningSuppressed(true)
                    self.model.bypassPermissionsWarningSuppressed = true
                }
                self.model.controlsPending = false
            } catch {
                self.model.requestedPermissionMode = previous
                self.model.controlsPending = false
                self.model.controlsError = error.localizedDescription
            }
        }
    }

    func setFastMode(_ enabled: Bool) {
        guard !model.fastModePending, enabled != model.fastMode else { return }
        model.fastModePending = true
        model.fastModeError = nil
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.submitCommand(.setFastMode(enabled: enabled))
            } catch {
                self.model.fastModePending = false
                self.model.fastModeError = error.localizedDescription
            }
        }
    }

    func setReasoningSelection(_ selection: String) {
        guard !model.controlsPending else { return }
        let previous = model.controls
        model.controlsPending = true
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.submitCommand(.setReasoningSelection(
                    selection: Self.reasoningSelectionDto(selection)
                ))
            } catch {
                self.model.controls = previous
                self.model.controlsPending = false
                self.model.controlsError = error.localizedDescription
            }
        }
    }

    private static func reasoningSelectionDto(_ value: String) -> ReasoningSelectionDto {
        switch value {
        case "automatic": return .automatic
        case "disabled": return .disabled
        case "enabled": return .enabled
        case let budget where budget.hasPrefix("budget:"):
            let tokens = UInt64(budget.dropFirst("budget:".count)) ?? 0
            return .tokenBudget(tokens: tokens)
        default: return .level(id: value)
        }
    }

    // MARK: session + lifecycle

    /// Switch the active conversation to another session (iOS analog of
    /// Android `ChatViewModel.openSession`). Cancels the in-flight turn first,
    /// retaining the old transcript and correlator until the host confirms
    /// release. Only then is the transcript reset for the selected session.
    func openSession(_ session: SessionRef) {
        guard !isSideChat, authoringOwner == nil, !model.authoringBindingPending, model.withdrawingQueuedPrompt == nil else { return }
        guard unresolvedRecoveryTurnID == nil,
              pauseAcknowledgements.isEmpty
        else { return }
        let turnIdToCancel = inFlightTurnForSessionSwitch()
        submitSessionCancellation(turnIdToCancel, isNew: false)
    }


    func changeWorkspace(_ path: String, expectedSessionID: String) {
        do { try beginWorkspaceMutation() }
        catch { fail(.host, error.localizedDescription); return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.workspaceMutationsInFlight -= 1 }
            do {
                try await performWorkspaceChange(path, expectedSessionID: expectedSessionID)
            } catch { fail(.host, error.localizedDescription) }
        }
    }

    func setWorkspaceDirectory(_ path: String, expectedSessionID: String) async throws {
        try beginWorkspaceMutation()
        defer { workspaceMutationsInFlight -= 1 }
        try await performWorkspaceChange(path, expectedSessionID: expectedSessionID)
    }

    var acceptsForegroundSurface: Bool {
        handle != nil && listener != nil && !isSideChat && !isRemoteProjection && isAvailableForPrompts
            && model.sessionModeKnown && !model.activeSessionId.isEmpty && !model.sessionTransitionPending
    }

    func attachForegroundSurface(_ surface: MobileUISurface) {
        guard acceptsForegroundSurface, let handle else { return }
        surface.attach { [weak self, weak handle] command in
            guard let handle else { return }
            if case .uiAttach = command {
                guard let self, self.handle === handle, self.acceptsForegroundSurface else { return }
            }
            try await handle.submit(command: command)
        }
    }

    func prepareSessionMetadata(sessionID: String, transcriptPath: String, mode: SessionMode) async throws -> SessionMetadataEdit {
        let handle = try await ensureHandle()
        guard !isRetiredForReconnect, isAvailableForPrompts, !model.sessionTransitionPending else {
            throw SessionHost.OwnershipError.sourceIdentityMismatch
        }
        let receipt = try await handle.captureWorkspaceMetadata(sessionId: sessionID, transcriptPath: transcriptPath, mode: mode.dto)
        return { [weak self] title in
            guard let self, self.handle === handle, !self.isRetiredForReconnect,
                  self.isAvailableForPrompts, !self.model.sessionTransitionPending else {
                throw SessionHost.OwnershipError.sourceIdentityMismatch
            }
            if let title {
                try await handle.renameWorkspaceSession(receipt: receipt, title: title)
            } else {
                try await handle.touchWorkspaceSession(receipt: receipt)
            }
        }
    }

    private func beginWorkspaceMutation() throws {
        guard isAvailableForPrompts else { throw LocalAppServiceFailure("AUTHORING_PENDING", "Wait for the app authoring binding to finish.") }
        workspaceMutationsInFlight += 1
    }

    private func performWorkspaceChange(_ path: String, expectedSessionID: String) async throws {
        let handle = try await ensureHandle()
        guard isAvailableForPrompts else {
            throw LocalAppServiceFailure("AUTHORING_PENDING", "Wait for the app authoring binding to finish.")
        }
        try await handle.changeWorkspace(path: path, expectedSessionId: expectedSessionID)
        listSessions()
    }

    func authenticatedWorkspaceState(sessionID: String, mode: SessionMode) async -> SessionWorkspaceState? {
        let identity = canonicalSessionID(sessionID)
        guard !identity.isEmpty, let handle else { return nil }
        for _ in 0..<2 {
            guard self.handle === handle, !isRetiredForReconnect,
                  !model.sessionTransitionPending, model.sessionModeKnown,
                  config.sessionMode == mode, model.sessionMode == mode,
                  canonicalSessionID(model.activeSessionId) == identity else { return nil }
            let epoch = sessionEpoch
            let state = await handle.workspaceState()
            guard self.handle === handle, !isRetiredForReconnect,
                  !model.sessionTransitionPending, model.sessionModeKnown,
                  config.sessionMode == mode, model.sessionMode == mode,
                  canonicalSessionID(model.activeSessionId) == identity,
                  canonicalSessionID(state.sessionId) == identity,
                  !state.transcriptPath.isEmpty, (state.transcriptPath as NSString).isAbsolutePath else { return nil }
            // A same-owner turn cancellation can advance the epoch while the
            // native read is in flight. Query once more rather than persisting
            // that stale snapshot or silently losing the workspace update.
            if sessionEpoch != epoch { continue }
            return SessionWorkspaceState(sessionId: state.sessionId, cwd: state.cwd,
                projectRoot: state.projectRoot, additionalDirectories: state.additionalDirectories,
                transcriptPath: state.transcriptPath)
        }
        return nil
    }

    func addWorkspaceDirectory(_ path: String, expectedSessionID: String) {
        do { try beginWorkspaceMutation() }
        catch { fail(.host, error.localizedDescription); return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.workspaceMutationsInFlight -= 1 }
            do {
                let handle = try await ensureHandle()
                guard isAvailableForPrompts else {
                    throw LocalAppServiceFailure("AUTHORING_PENDING", "Wait for the app authoring binding to finish.")
                }
                try await handle.addWorkspaceDirectory(path: path, expectedSessionId: expectedSessionID)
                listSessions()
            } catch { fail(.host, error.localizedDescription) }
        }
    }

    func resumeSession(_ uuid: String) {
        guard !isSideChat, authoringOwner == nil, !model.authoringBindingPending, model.withdrawingQueuedPrompt == nil else { return }
        guard !uuid.isEmpty,
              unresolvedRecoveryTurnID == nil,
              pauseAcknowledgements.isEmpty
        else { return }
        if uuid == model.activeSessionId,
           pendingSessionTransition == nil,
           (!model.items.isEmpty || !model.messages.isEmpty || hasConfirmedSessionState) {
            return
        }
        let matches = model.engineSessions.filter { canonicalSessionID($0.id) == canonicalSessionID(uuid) }
        guard matches.count == 1, let selected = matches.first, selected.mode == config.sessionMode,
              let path = selected.transcriptPath, !path.isEmpty, (path as NSString).isAbsolutePath else {
            model.sessionTransitionFailure = SessionTransitionFailure(requestedSessionID: uuid)
            model.error = ConversationError(kind: .host, message: ProjectRepositoryError.missingSessionTranscriptPath.localizedDescription)
            return
        }
        durableTurns?.bind(sessionID: uuid)
        let turnIdToCancel = inFlightTurnForSessionSwitch()
        model.sessionTransitionFailure = nil
        let transitionOperationID = beginSessionTransition(.resume(uuid))
        let cancellation = prepareSessionTransition(cancelling: turnIdToCancel, isNew: false)
        submitSessionTransition(
            cancellation: cancellation,
            submission: .resumeSelected(sessionID: uuid, transcriptPath: path),
            failurePrefix: String(localized: "chat_resume_session_failed"),
            transitionOperationID: transitionOperationID,
            resumeTargetID: uuid,
            isNew: false
        )
    }

    private func reattachDurableTurnIfNeeded(sessionID: String, expectedTurnID: UInt64? = nil) {
        guard durableRecoveryTask == nil, let durableTurns else { return }
        let owner = canonicalSessionID(sessionID), epoch = sessionEpoch
        let engineIdentity = handle.map(ObjectIdentifier.init)
        guard !owner.isEmpty else { return }
        durableLookupPending = true
        let recoveryTask = Task { @MainActor [weak self] in
            defer {
                if self?.sessionEpoch == epoch, self?.handle.map(ObjectIdentifier.init) == engineIdentity {
                    self?.replayingTurnID = nil
                    self?.retainedReplayCursor = nil
                    self?.durableRecoveryPhase = nil
                    self?.durableRecoveryTask = nil
                    self?.durableLookupPending = false
                    self?.recoverQueuedTurnIfIdle(sessionID: owner)
                }
            }
            guard let self else { return }
            let cleanup = self.durableCleanupTasks.filter { self.durableCheckpointOwners[$0.key] == owner }
            for task in cleanup.values { await task.value }
            guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                  canonicalSessionID(self.model.activeSessionId) == owner else { return }
            let record: DurableConversationTurnRecord
            do {
                guard let found = try await durableTurns.load() else {
                    if expectedTurnID != nil { throw DurableConversationRecoveryError.invalidStore }
                    return
                }
                guard expectedTurnID == nil || found.turnID == expectedTurnID else { throw DurableConversationRecoveryError.invalidStore }
                record = found
            } catch {
                guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(self.model.activeSessionId) == owner else { return }
                self.durableUnconfirmedOwners.insert(owner)
                self.model.error = ConversationError(kind: .host, message: "The conversation recovery record could not be read: \(error)")
                return
            }
            guard self.sessionEpoch == epoch, canonicalSessionID(self.model.activeSessionId) == owner,
                  self.handle.map(ObjectIdentifier.init) == engineIdentity,
                  canonicalSessionID(record.sessionID) == owner,
                  self.currentTurnId == nil || self.currentTurnId == record.turnID,
                  self.reattachedTurnIDs.insert(record.turnID).inserted else { return }
            self.durableLookupPending = false
            self.durableCheckpointOwners[record.turnID] = owner
            self.acceptedQueuedTurns.removeValue(forKey: record.turnID)
            self.removeQueuedEditor(record.turnID)
            self.unconfirmedQueuedTurnIDs.remove(record.turnID)
            self.currentTurnId = record.turnID
            self.activeTurnEpoch = epoch
            self.unresolvedRecoveryTurnID = record.turnID
            self.model.hasUnresolvedTurnRecovery = true
            self.model.hasInactiveDurableRecovery = true
            self.executorOwnedTurnID = nil
            let token = ConversationTurnToken(clientTurnId: record.turnID, sessionEpoch: epoch)
            self.model.activeTurnToken = token
            self.model.streaming = false
            do {
                if let facts = try await self.queryTurnAdmissions(sessionID: owner, turnIDs: [record.turnID]) {
                    guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                          canonicalSessionID(self.model.activeSessionId) == owner,
                          self.currentTurnId == record.turnID else { return }
                    if let fact = facts.first, fact.executorActive, !fact.settled,
                       let snapshot = fact.recovery, snapshot.turnId == record.turnID {
                        self.adoptVerifiedLiveExecutor(snapshot)
                        return
                    }
                }
                self.replayingTurnID = record.turnID
                self.durableRecoveryPhase = .attaching(turnID: record.turnID)
                self.replayProjectionState = nil
                self.retainedReplayCursor = (owner, token, record.lastSequence)
                try await self.submitCommand(.attachTurn(
                    turnId: record.turnID,
                    afterSequence: record.lastSequence
                ), expectedSessionEpoch: epoch)
                // `onEvent` must return before the engine constructor or
                // command submission can continue, so the callback only
                // enqueues. Wait until the single listener pump has applied
                // the recovery snapshot and every retained envelope before
                // allowing live ResumeTurn events to be projected.
                await self.listener?.waitUntilIdle()
                try Task.checkCancellation()
                guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(self.model.activeSessionId) == owner,
                      self.currentTurnId == record.turnID,
                      self.replayProjectionState.map({ !Self.isTerminalRecoveryState($0) }) ?? true else { return }
                if let facts = try await self.queryTurnAdmissions(sessionID: owner, turnIDs: [record.turnID]) {
                    guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                          canonicalSessionID(self.model.activeSessionId) == owner,
                          self.currentTurnId == record.turnID else { return }
                    if let fact = facts.first, fact.executorActive,
                       let snapshot = fact.recovery, snapshot.turnId == record.turnID, !fact.settled {
                        // Attach's Running snapshot alone can be a stale cold
                        // checkpoint. Only this native slot proof establishes
                        // a current executor, for which Resume would be busy.
                        self.adoptVerifiedLiveExecutor(snapshot)
                        return
                    }
                    if let fact = facts.first, fact.settled {
                        await self.listener?.waitUntilIdle()
                        guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                              canonicalSessionID(self.model.activeSessionId) == owner,
                              self.currentTurnId == record.turnID else { return }
                        if let snapshot = fact.recovery, snapshot.turnId == record.turnID {
                            self.apply(.turnRecoveryState(snapshot: snapshot))
                        }
                        return
                    }
                }
                // Attach's retained suffix has drained. Resume emits live
                // raw payloads followed by their acknowledgement envelopes;
                // those envelopes must not project the raw payload twice.
                self.replayingTurnID = nil
                self.retainedReplayCursor = nil
                self.durableRecoveryPhase = .resuming(turnID: record.turnID)
                try await self.submitCommand(.resumeTurn(turnId: record.turnID), expectedSessionEpoch: epoch)
                // ResumeTurn emits its own recovery state before any new
                // live envelopes. Drain that FIFO as well so a foreground
                // call cannot race the first resumed delta.
                await self.listener?.waitUntilIdle()
            } catch {
                guard self.sessionEpoch == epoch, self.handle.map(ObjectIdentifier.init) == engineIdentity,
                      canonicalSessionID(self.model.activeSessionId) == owner,
                      self.currentTurnId == record.turnID else { return }
                self.restoreFailedDurableRecovery(record: record, error: error)
            }
        }
        durableRecoveryTask = recoveryTask
    }

    private func restoreFailedDurableRecovery(
        record: DurableConversationTurnRecord,
        error: Error
    ) {
        durableRecoveryPhase = nil
        reattachedTurnIDs.remove(record.turnID)
        guard model.activeSessionId == record.sessionID else { return }
        currentTurnId = record.turnID
        activeTurnEpoch = sessionEpoch
        unresolvedRecoveryTurnID = record.turnID
        needsDurableForegroundRecoveryTurnID = record.turnID
        model.activeTurnToken = ConversationTurnToken(
            clientTurnId: record.turnID,
            sessionEpoch: sessionEpoch
        )
        model.hasUnresolvedTurnRecovery = true
        model.hasInactiveDurableRecovery = true
        executorOwnedTurnID = nil
        settleCorrelatedMainRun()
        model.streaming = false
        model.statusLine = nil
        model.error = ConversationError(
            kind: .host,
            message: String(describing: error)
        )
    }

    private static func accountUsage(provider: String, id: String, generation: UInt64,
                                     counts: [UInt64], nanoUSD: UInt64) -> ChatAccountUsage? {
        var tokens: UInt64 = 0
        for count in counts {
            let (sum, overflow) = tokens.addingReportingOverflow(count)
            guard !overflow else { return nil }
            tokens = sum
        }
        return ChatAccountUsage(provider: provider, id: id, generation: generation, tokens: tokens, nanoUSD: nanoUSD)
    }

    private struct RetainedCost: Decodable {
        struct Key: Decodable {
            let providerId, accountId, authKind: String
            let identityGeneration: UInt64
        }
        struct Row: Decodable {
            let attribution: Key?
            let totalNanoUsd, inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, reasoningTokens: UInt64
        }
        let formatted: String
        let byAccount: [Row]
    }

    private func applyRetainedTurnEvent(_ eventJSON: String, turnID: UInt64) {
        guard currentTurnId == turnID else { return }
        // Foundation rejects JSON strings containing isolated UTF-16 units.
        // Reuse the protocol's exact parser before entering display-only JSON.
        if let text = retainedTextDelta(eventJson: eventJSON) {
            if !text.codeUnits.isEmpty {
                _ = ensureActiveRun(status: .restored)
                if let messageID = appendDelta(text, allowInactiveReplay: true) {
                    appendTextBoundaryActivity(messageID: messageID)
                }
            }
            return
        }
        guard
            let data = eventJSON.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let type = object["type"] as? String
        else { return }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        switch type {
        case "usage_update":
            struct Usage: Decodable {
                let isSnapshot: Bool?
                let inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens: UInt64
            }
            guard let usage = try? decoder.decode(Usage.self, from: data),
                  usage.isSnapshot == true || usage.inputTokens > 0 || usage.outputTokens > 0 ||
                    usage.cacheReadTokens > 0 || usage.cacheCreationTokens > 0 else { return }
            _ = ensureActiveRun(status: .restored)
            apply(.usageUpdate(isSnapshot: usage.isSnapshot, inputTokens: usage.inputTokens,
                               outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
                               cacheCreationTokens: usage.cacheCreationTokens))
        case "api_retry":
            struct Retry: Decodable {
                let message: String
                let attempt, maxRetries: UInt32
                let delayMs: UInt64
            }
            guard let retry = try? decoder.decode(Retry.self, from: data) else { return }
            _ = ensureActiveRun(status: .restored)
            apply(.apiRetry(message: retry.message, attempt: retry.attempt,
                            maxRetries: retry.maxRetries, delayMs: retry.delayMs))
        case "cost_update":
            guard let cost = try? decoder.decode(RetainedCost.self, from: data) else { return }
            _ = ensureActiveRun(status: .restored)
            model.accountUsage = cost.byAccount.compactMap { row in
                guard let key = row.attribution, key.authKind == "api_key" else { return nil }
                return Self.accountUsage(provider: key.providerId, id: key.accountId, generation: key.identityGeneration,
                    counts: [row.inputTokens, row.cacheReadInputTokens, row.cacheCreationInputTokens,
                             row.outputTokens, row.reasoningTokens], nanoUSD: row.totalNanoUsd)
            }
            updateActiveRun { $0.costFormatted = cost.formatted }
        case "compaction_status":
            guard let phase = object["phase"] as? String, !phase.isEmpty else { return }
            apply(.compactionStatus(phase: phase, error: object["error"] as? String))
        case "compaction_completed":
            struct Completed: Decodable {
                let messagesBefore, messagesAfter: UInt32
                let bytesSaved: UInt64
                let summary: String
            }
            guard let result = try? decoder.decode(Completed.self, from: data) else { return }
            _ = ensureActiveRun(status: .restored)
            apply(.compactionCompleted(messagesBefore: result.messagesBefore, messagesAfter: result.messagesAfter,
                                       bytesSaved: result.bytesSaved, summary: result.summary.clientTextDto))
        case "coordinator_status":
            struct Coordinator: Decodable {
                let activeWorkers: UInt32
                let team: String?
            }
            guard let status = try? decoder.decode(Coordinator.self, from: data) else { return }
            _ = ensureActiveRun(status: .restored)
            apply(.coordinatorStatus(activeWorkers: status.activeWorkers, team: status.team))
        case "ui_log":
            guard let plugin = object["plugin"] as? String, let text = object["text"] as? String else { return }
            _ = ensureActiveRun(status: .restored)
            apply(.uiLog(plugin: plugin, text: text.clientTextDto))
        case "page_block":
            guard let status = object["status"] as? String, status == "ready" || status == "unavailable" else { return }
            _ = ensureActiveRun(status: .restored)
            apply(.pageBlock(status: status == "ready" ? .ready : .unavailable, reference: nil))
        case "visualization_block":
            let status: VisualizationBlockStatusDto
            switch object["status"] as? String {
            case "pending": status = .pending
            case "ready": status = .ready
            case "unavailable": status = .unavailable
            case "discarded": status = .discarded
            default: return
            }
            let reference = Self.retainedReference(object["reference"])
            guard status != .ready || reference != nil else { return }
            apply(.visualizationBlock(status: status, reference: reference))
        case "message_complete":
            let message = retainedMessage(object["message"])
            apply(.messageComplete(stopReason: object["stop_reason"] as? String, message: message))
        case "message_identity", "message_retracted":
            guard let id = object["message_id"] as? String, !id.isEmpty else { return }
            apply(type == "message_identity" ? .messageIdentity(messageId: id) : .messageRetracted(messageId: id))
        case "query_model_change":
            guard let model = object["to_model"] as? String else { return }
            apply(.queryModelChange(toModel: model))
        case "terminal_api_error":
            struct Failure: Decodable {
                let apiErrorStatus: UInt16?
                let terminalReason, stopReason: String
            }
            guard let failure = try? decoder.decode(Failure.self, from: data) else { return }
            apply(.terminalApiError(apiErrorStatus: failure.apiErrorStatus, terminalReason: failure.terminalReason,
                                    stopReason: failure.stopReason))
        case "tool_use_started":
            if let id = object["id"] as? String,
               let tool = object["tool"] as? String,
               let inputJSON = object["input_json"] as? String,
               let header = retainedToolHeader(object["header"]) {
                _ = ensureActiveRun(status: .restored)
                apply(.toolUseStarted(
                    id: id,
                    tool: tool,
                    inputJson: inputJSON,
                    header: header
                ))
            }
        case "tool_heartbeat":
            if let id = object["id"] as? String,
               let tool = object["tool"] as? String,
               let elapsed = object["elapsed_ms"] as? NSNumber {
                _ = ensureActiveRun(status: .restored)
                apply(.toolHeartbeat(
                    id: id,
                    tool: tool,
                    elapsedMs: elapsed.uint64Value
                ))
            }
        case "tool_use_result":
            if let id = object["id"] as? String,
               let tool = object["tool"] as? String,
               let resultJSON = object["result_json"] as? String,
               let isError = object["is_error"] as? Bool,
               let display = retainedToolResultDisplay(object["display"]) {
                _ = ensureActiveRun(status: .restored)
                apply(.toolUseResult(
                    id: id,
                    tool: tool,
                    resultJson: resultJSON,
                    isError: isError,
                    display: display
                ))
            }
        // The engine journals every forwarded live-turn event verbatim
        // (`serde_json::to_string(&event)` in `TurnLifecycleListener`), and
        // `is_live_turn_payload` explicitly includes `SystemNotice` and
        // `ThinkingDelta`. Dropping them here meant a turn that reasoned or
        // emitted notices while the app was backgrounded came back with no
        // reasoning trace and no notices at all, while Android's
        // `retainedTurnEventToReply` projected both.
        case "thinking_delta":
            if let thinking = object["thinking"] as? String {
                if !thinking.isEmpty || object["signature"] is String {
                    _ = ensureActiveRun(status: .restored)
                }
                apply(.thinkingDelta(
                    thinking: thinking,
                    signature: object["signature"] as? String
                ))
            }
        case "system_notice":
            if let message = object["message"] as? String, !message.isEmpty {
                _ = ensureActiveRun(status: .restored)
                apply(.systemNotice(
                    message: message.clientTextDto,
                    isError: object["is_error"] as? Bool ?? false
                ))
            }
        // `turn_started`, `turn_ended` and `error` are deliberately NOT
        // projected. Unlike Android, whose `ReplyEvent` cases only append to
        // a transcript, the iOS handlers for these three mutate
        // durable-recovery OWNERSHIP, and projecting one mid-replay destroys
        // the checkpoint the replay is reading from:
        //   - `.turnStarted` sets `executorOwnedTurnID` and
        //     `model.streaming = true`, which shows Stop for a parked turn.
        //   - `.turnEnded` calls `durableTurns?.clear(turnID:)` plus
        //     `clearTurnPointers`.
        //   - `.error` reaches `fail(...)`, which likewise calls
        //     `durableTurns?.clear(turnID:)`, drops `hasUnresolvedTurnRecovery`
        //     and nils `currentTurnId` via `clearTurnPointers(keepEpoch:false)`.
        // Once the checkpoint is gone, `applyRetainedTurnEvent`'s
        // `currentTurnId == turnID` guard silently rejects every REMAINING
        // event in the same replay suffix — strictly worse than the silence
        // it would replace.
        //
        // Do NOT restate the old rationale that the engine "transitions the
        // checkpoint to a terminal state alongside journalling them", which
        // would make this rule look redundant. It is false for the case that
        // matters: `host.rs`'s `TurnOutcomeDto::Cancelled => return None`
        // (and the `_ => return None` beside it) journal the event with NO
        // transition at all, so a non-terminal snapshot really can be
        // followed by these events in the replayed suffix. Surfacing a
        // replayed failure needs a path that does not clear the checkpoint,
        // not an entry in this switch.
        default:
            break
        }
    }

    private static func retainedReference(_ raw: Any?) -> VisualizationRefDto? {
        guard let ref = raw as? [String: Any], let id = ref["id"] as? String,
              let value = ref["revision"], let revision = retainedUInt32(value) else { return nil }
        return VisualizationRefDto(id: id, revision: revision)
    }

    private func retainedMessage(_ raw: Any?) -> MessageDto? {
        guard let object = raw as? [String: Any], let role = object["role"] as? String,
              let blocks = object["blocks"] as? [[String: Any]] else { return nil }
        var parsed: [MessageBlockDto] = []
        for block in blocks {
            switch block["type"] as? String {
            case "text":
                guard let text = block["text"] as? String else { return nil }
                parsed.append(.text(text: text.clientTextDto))
            case "thinking":
                guard let thinking = block["thinking"] as? String else { return nil }
                parsed.append(.thinking(thinking: thinking, signature: block["signature"] as? String))
            case "redacted_thinking":
                guard let data = block["data"] as? String else { return nil }
                parsed.append(.redactedThinking(data: data))
            case "compact_boundary":
                guard let before = block["messages_before"].flatMap(Self.retainedUInt32),
                      let after = block["messages_after"].flatMap(Self.retainedUInt32),
                      let summary = block["summary"] as? String else { return nil }
                parsed.append(.compactBoundary(messagesBefore: before, messagesAfter: after, summary: summary))
            case "tool_use":
                guard let id = block["id"] as? String, let tool = block["tool"] as? String,
                      let input = block["input_json"] as? String,
                      let header = retainedToolHeader(block["header"]) else { return nil }
                parsed.append(.toolUse(id: id, tool: tool, inputJson: input, header: header))
            case "tool_result":
                guard let id = block["id"] as? String, let tool = block["tool"] as? String,
                      let result = block["result_json"] as? String, let error = Self.retainedBool(block["is_error"]),
                      let display = retainedToolResultDisplay(block["display"]) else { return nil }
                parsed.append(.toolResult(id: id, tool: tool, resultJson: result, isError: error, display: display))
            case "visualization":
                parsed.append(.visualization(reference: Self.retainedReference(block["reference"])))
            case "page":
                let ref = Self.retainedReference(block["reference"])
                parsed.append(.page(reference: ref.map { PageRefDto(id: $0.id, revision: $0.revision) }))
            default: return nil
            }
        }
        var images: [MessageImageDto] = []
        for image in object["images"] as? [[String: Any]] ?? [] {
            guard let type = image["media_type"] as? String, let url = image["url"] as? String else { return nil }
            images.append(MessageImageDto(mediaType: type, url: url))
        }
        return MessageDto(transcriptUuid: object["transcript_uuid"] as? String, role: role, blocks: parsed,
                          images: images, sentAtMs: object["sent_at_ms"] as? Int64, skillName: object["skill_name"] as? String)
    }

    /// Durable turn rows contain the original serialized `ClientEvent`, not a
    /// reduced/core event. Rebuild the current required carrier from its JSON
    /// object so replay has the same presentation data as the live path.
    private func retainedToolHeader(_ value: Any?) -> ToolHeaderDto? {
        guard let object = value as? [String: Any],
              let verbName = object["verb"] as? String,
              let verb = Self.toolVerbDto(verbName),
              let label = object["label"] as? String,
              let title = object["title"] as? String
        else { return nil }

        let icon: ToolIconDto?
        if let iconName = object["icon"] as? String {
            guard let parsed = Self.toolIconDto(iconName) else { return nil }
            icon = parsed
        } else {
            icon = nil
        }
        let primary: String?
        if let raw = object["primary"] {
            guard let parsed = raw as? String else { return nil }
            primary = parsed
        } else { primary = nil }
        let qualifier: String?
        if let raw = object["qualifier"] {
            guard let parsed = raw as? String else { return nil }
            qualifier = parsed
        } else { qualifier = nil }
        let count: UInt32?
        if let raw = object["count"] {
            guard let parsed = Self.retainedUInt32(raw) else { return nil }
            count = parsed
        } else { count = nil }
        let subLine: ToolSubLineDto?
        if let raw = object["sub_line"] {
            guard let line = raw as? [String: Any],
                  let prefix = line["prefix"] as? String,
                  let text = line["text"] as? String
            else { return nil }
            subLine = ToolSubLineDto(prefix: prefix, text: text)
        } else { subLine = nil }

        return ToolHeaderDto(
            verb: verb,
            icon: icon,
            label: label,
            primary: primary,
            qualifier: qualifier,
            count: count,
            subLine: subLine,
            title: title
        )
    }

    private func retainedToolResultDisplay(_ value: Any?) -> ToolResultDisplayDto? {
        guard let object = value as? [String: Any],
              let rawBodyLines = object["body_lines"],
              let bodyLines = Self.retainedUInt32(rawBodyLines)
        else { return nil }

        let headline: String?
        if let raw = object["headline"] {
            guard let parsed = raw as? String else { return nil }
            headline = parsed
        } else { headline = nil }
        let headlineKind: HeadlineKindDto?
        if let raw = object["headline_kind"] as? String {
            guard let parsed = Self.headlineKindDto(raw) else { return nil }
            headlineKind = parsed
        } else if object["headline_kind"] == nil {
            headlineKind = nil
        } else { return nil }
        let headlineArgs: [UInt32]
        if let values = object["headline_args"] as? [Any] {
            var parsed: [UInt32] = []
            for value in values {
                guard let number = Self.retainedUInt32(value) else { return nil }
                parsed.append(number)
            }
            headlineArgs = parsed
        } else if object["headline_args"] == nil {
            headlineArgs = []
        } else { return nil }
        let diff: StructuredDiffDto?
        if let raw = object["diff"] {
            guard let parsed = Self.retainedStructuredDiff(raw) else { return nil }
            diff = parsed
        } else { diff = nil }
        let body: String?
        if let raw = object["body"] {
            guard let parsed = raw as? String else { return nil }
            body = parsed
        } else { body = nil }
        let bodyTruncated = Self.retainedBool(object["body_truncated"]) ?? false
        if object["body_truncated"] != nil && Self.retainedBool(object["body_truncated"]) == nil { return nil }
        let collapsed = Self.retainedBool(object["collapsed"]) ?? false
        if object["collapsed"] != nil && Self.retainedBool(object["collapsed"]) == nil { return nil }

        return ToolResultDisplayDto(
            headline: headline,
            headlineKind: headlineKind,
            headlineArgs: headlineArgs,
            diff: diff,
            body: body,
            bodyLines: bodyLines,
            bodyTruncated: bodyTruncated,
            collapsed: collapsed
        )
    }

    private static func retainedStructuredDiff(_ value: Any) -> StructuredDiffDto? {
        guard let object = value as? [String: Any],
              let rawGutter = object["gutter_width"], let gutter = retainedUInt32(rawGutter),
              let rawAdditions = object["additions"], let additions = retainedUInt32(rawAdditions),
              let rawRemovals = object["removals"], let removals = retainedUInt32(rawRemovals),
              let rawTruncatedRows = object["truncated_rows"], let truncatedRows = retainedUInt32(rawTruncatedRows),
              let rowValues = object["rows"] as? [Any]
        else { return nil }
        let filePath: String?
        if let raw = object["file_path"] {
            guard let parsed = raw as? String else { return nil }
            filePath = parsed
        } else { filePath = nil }
        let language: String?
        if let raw = object["language"] {
            guard let parsed = raw as? String else { return nil }
            language = parsed
        } else { language = nil }

        var rows: [DiffRowDto] = []
        for value in rowValues {
            guard let row = value as? [String: Any],
                  let kindName = row["kind"] as? String,
                  let kind = Self.diffLineKindDto(kindName),
                  let rawLineNo = row["line_no"], let lineNo = retainedUInt32(rawLineNo),
                  let rawHunk = row["hunk"], let hunk = retainedUInt32(rawHunk),
                  let segmentValues = row["segments"] as? [Any]
            else { return nil }
            let wordDiffed: Bool
            if let raw = row["word_diffed"] {
                guard let parsed = Self.retainedBool(raw) else { return nil }
                wordDiffed = parsed
            } else { wordDiffed = false }
            var segments: [CodeSegmentDto] = []
            for value in segmentValues {
                guard let segment = value as? [String: Any],
                      let text = segment["text"] as? String,
                      let className = segment["class"] as? String,
                      let syntax = Self.syntaxClassDto(className)
                else { return nil }
                let rgb: UInt32?
                if let raw = segment["rgb"] {
                    guard let parsed = Self.retainedUInt32(raw) else { return nil }
                    rgb = parsed
                } else { rgb = nil }
                let bold = Self.retainedBool(segment["bold"]) ?? false
                if segment["bold"] != nil && Self.retainedBool(segment["bold"]) == nil { return nil }
                let italic = Self.retainedBool(segment["italic"]) ?? false
                if segment["italic"] != nil && Self.retainedBool(segment["italic"]) == nil { return nil }
                let underline = Self.retainedBool(segment["underline"]) ?? false
                if segment["underline"] != nil && Self.retainedBool(segment["underline"]) == nil { return nil }
                let emph = Self.retainedBool(segment["emph"]) ?? false
                if segment["emph"] != nil && Self.retainedBool(segment["emph"]) == nil { return nil }
                segments.append(CodeSegmentDto(
                    text: text, class: syntax, rgb: rgb, bold: bold,
                    italic: italic, underline: underline, emph: emph
                ))
            }
            rows.append(DiffRowDto(
                kind: kind, lineNo: lineNo, hunk: hunk,
                wordDiffed: wordDiffed, segments: segments
            ))
        }
        return StructuredDiffDto(
            filePath: filePath, language: language, gutterWidth: gutter,
            additions: additions, removals: removals,
            truncatedRows: truncatedRows, rows: rows
        )
    }

    private static func retainedUInt32(_ value: Any) -> UInt32? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite,
              number.doubleValue.rounded(.towardZero) == number.doubleValue,
              number.doubleValue >= 0,
              number.doubleValue <= Double(UInt32.max)
        else { return nil }
        return number.uint32Value
    }

    private static func retainedBool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID()
        else { return nil }
        return number.boolValue
    }

    private static func toolVerbDto(_ name: String) -> ToolVerbDto? {
        switch name {
        case "update": return .update
        case "create": return .create
        case "read": return .read
        case "search": return .search
        case "shell": return .shell
        case "output": return .output
        case "kill": return .kill
        case "fetch": return .fetch
        case "task": return .task
        case "todo": return .todo
        case "skill": return .skill
        case "generic": return .generic
        default: return nil
        }
    }

    private static func toolIconDto(_ name: String) -> ToolIconDto? {
        switch name {
        case "read": return .read
        case "search": return .search
        case "list": return .list
        case "edit": return .edit
        case "terminal": return .terminal
        case "globe": return .globe
        case "agent": return .agent
        case "list_checks": return .listChecks
        case "sparkles": return .sparkles
        case "plug": return .plug
        case "output": return .output
        case "stop": return .stop
        case "wrench": return .wrench
        default: return nil
        }
    }

    private static func headlineKindDto(_ name: String) -> HeadlineKindDto? {
        switch name {
        case "added": return .added
        case "removed": return .removed
        case "added_removed": return .addedRemoved
        case "lines_read": return .linesRead
        case "lines_read_partial": return .linesReadPartial
        case "files_found": return .filesFound
        case "files_found_truncated": return .filesFoundTruncated
        case "lines_found": return .linesFound
        case "matches_found": return .matchesFound
        case "interrupted": return .interrupted
        case "no_content": return .noContent
        case "failed": return .failed
        case "plain": return .plain
        default: return nil
        }
    }

    private static func diffLineKindDto(_ name: String) -> DiffLineKindDto? {
        switch name {
        case "add": return .add
        case "remove": return .remove
        case "context": return .context
        default: return nil
        }
    }

    private static func syntaxClassDto(_ name: String) -> SyntaxClassDto? {
        switch name {
        case "plain": return .plain
        case "keyword": return .keyword
        case "type_name": return .typeName
        case "function": return .function
        case "string_lit": return .stringLit
        case "number": return .number
        case "comment": return .comment
        case "punctuation": return .punctuation
        case "operator": return .operator
        case "variable": return .variable
        case "constant": return .constant
        case "attribute": return .attribute
        default: return nil
        }
    }

    // MARK: permission gating (SHIP-BLOCKER #3)

    /// Enqueue one outbound permission request (called on the main actor by the
    /// sink). De-dupes by `requestId` so a re-delivered request can't stack two
    /// prompts. Requests are engine-scoped: a background agent can
    /// ask after the main conversation turn has ended, so main-turn streaming
    /// and cancellation state must not decide whether the request is retained.
    func enqueuePermission(_ request: PermissionRequest) {
        guard !sideEnded else { return }
        guard !model.pendingPermissions.contains(where: { $0.requestId == request.requestId })
        else { return }
        model.pendingPermissions.append(PendingPermission(request: request))
    }

    /// Resolve the head request by approving it (allow-once / allow-always):
    /// submit `ApprovePermission` and pop it so the next request surfaces.
    func approvePermission(_ requestId: UInt64, _ response: PermissionResponseDto) {
        resolve(requestId, command: .approvePermission(requestId: requestId, response: response))
    }

    /// Resolve the head request by denying it: submit `DenyPermission` and pop it.
    func denyPermission(_ requestId: UInt64) {
        resolve(requestId, command: .denyPermission(requestId: requestId))
    }

    /// Shared resolution path: optimistically pop the prompt (the gate's oneshot
    /// fires from the submitted command) and submit the resolving command on the
    /// engine runtime. If delivery fails, restore the exact request at its prior
    /// queue position so the still-parked engine gate remains actionable.
    private func resolve(_ requestId: UInt64, command: ClientCommand) {
        let removedIndex = model.pendingPermissions.firstIndex { $0.requestId == requestId }
        let removedPermission = removedIndex.map { model.pendingPermissions.remove(at: $0) }
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.submitCommand(command)
            } catch {
                if let removedPermission,
                   !self.model.pendingPermissions.contains(where: {
                       $0.requestId == removedPermission.requestId
                   })
                {
                    let index = min(removedIndex ?? 0, self.model.pendingPermissions.count)
                    self.model.pendingPermissions.insert(removedPermission, at: index)
                }
                self.fail(.host, String(localized: "chat_permission_response_failed \(error)"))
            }
        }
    }
}
#endif
