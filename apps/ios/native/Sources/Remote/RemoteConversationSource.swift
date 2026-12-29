import Foundation
import ImageIO
import Observation
import UIKit

#if canImport(harness_runtimeFFI)
struct RemoteUnsentPrompt: Identifiable, Equatable {
    let id: UUID
    let text: String
    let sourceCodeUnits: [UInt16]?
    let images: [ImageRefDto]
}

/// Owns the composer's current draft separately from a rejected submission.
struct RemoteConversationDraft {
    var text = ""
    var sourceCodeUnits: [UInt16]?
    var attachment: ComposerAttachment?

    mutating func restore(_ prompt: RemoteUnsentPrompt) -> Bool {
        guard text.isEmpty, sourceCodeUnits == nil, attachment == nil, prompt.images.count <= 1 else { return false }
        var restoredAttachment: ComposerAttachment?
        if let imageRef = prompt.images.first {
            guard let data = Data(base64Encoded: imageRef.base64), let image = UIImage(data: data) else { return false }
            restoredAttachment = ComposerAttachment(image: image, width: Int(image.size.width), height: Int(image.size.height),
                                                     mediaType: imageRef.mediaType, base64: imageRef.base64)
        }
        text = prompt.text
        sourceCodeUnits = prompt.sourceCodeUnits
        attachment = restoredAttachment
        return true
    }
}

@MainActor @Observable
final class RemoteDraftOwner {
    private(set) var draftRevision: UInt64 = 0
    var draft = RemoteConversationDraft() {
        didSet {
            if !draft.text.utf16.elementsEqual(oldValue.text.utf16)
                || draft.sourceCodeUnits != oldValue.sourceCodeUnits
                || draft.attachment != oldValue.attachment {
                draftRevision &+= 1
            }
        }
    }
    var unsentPrompts: [RemoteUnsentPrompt] = []
}

/// A remote session has no local engine handle, durable-turn checkpoint, or
/// side chat. Its transcript is projected by the same reducer as local chat.
@MainActor
@Observable
final class RemoteConversationSource: ConversationSource {
    let hostID: String
    let sessionID: String
    let uid: String
    var sessionMode: SessionMode { model.sessionMode }
    private(set) var previewMode: SessionMode?
    var isApprovalCapability: Bool { RemoteApprovalCapability.accepts(sessionID) }
    let isTemporaryConversation = true
    var model: ConversationModel { projection.model }
    private(set) var phase: RemoteSessionPhaseFfi = .loading
    private(set) var outgoing: [RemoteOutgoingPromptFfi] = []
    private(set) var hasOlder = false
    private(set) var loadingOlder = false
    private(set) var computerAccessPending = false
    private(set) var answeredElsewhere = false
    private(set) var hasOmittedContent = false
    private(set) var sending = false
    let draftOwner: RemoteDraftOwner
    var unsentPrompts: [RemoteUnsentPrompt] { draftOwner.unsentPrompts }
    @ObservationIgnored private let manager: RemoteControlManager
    @ObservationIgnored private let projection: EngineConversationSource
    @ObservationIgnored private let remotePromptSender: ((String, [RemotePromptImageFfi]) async throws -> Void)?
    @ObservationIgnored private let remotePermissionResponder: ((UInt64, Bool) async throws -> Void)?
    @ObservationIgnored private let remoteProviderAccountSender: ((String, String?) async throws -> String)?
    @ObservationIgnored private var modeAdmission = RemoteModeAdmission<RemoteSessionUpdateFfi>()
    @ObservationIgnored private var approvalFailed = false
    @ObservationIgnored private var approvalOutcomeUncertain = false
    @ObservationIgnored private var approvalAdmission = RemoteApprovalAdmission()
    @ObservationIgnored private var accountEpoch: UInt64 = 0
    // Pages arrive newest first. Flatten only when a discontinuity requires replay.
    @ObservationIgnored private var historyPages: [[MessageDto]] = []
    @ObservationIgnored private var firstHistoryIndex: UInt64 = 0
    @ObservationIgnored private var records: [RemoteSeqRecordFfi] = []
    @ObservationIgnored private var lastSequence: UInt64?
    private let imageScope = UUID().uuidString
    private var imageEpoch: UInt64 = 0
    @ObservationIgnored private var promptBotNames = RemotePromptBotNames()
    @ObservationIgnored private var valid = true
    @ObservationIgnored private var nextSendID: UInt64 = 1

    init(
        hostID: String,
        sessionID: String,
        uid: String,
        manager: RemoteControlManager? = nil,
        mediaHostComposition: IOSNativeMediaHostComposition? = nil,
        mediaHostInitializationError: String? = nil,
        remotePromptSender: ((String, [RemotePromptImageFfi]) async throws -> Void)? = nil,
        remotePermissionResponder: ((UInt64, Bool) async throws -> Void)? = nil,
        remoteProviderAccountSender: ((String, String?) async throws -> String)? = nil
    ) {
        self.hostID = hostID
        self.sessionID = sessionID
        self.uid = uid
        self.remotePromptSender = remotePromptSender
        self.remotePermissionResponder = remotePermissionResponder
        self.remoteProviderAccountSender = remoteProviderAccountSender
        let manager = manager ?? RemoteControlManager(
            mediaHostComposition: mediaHostComposition,
            mediaHostInitializationError: mediaHostInitializationError
        )
        self.manager = manager
        self.draftOwner = manager.draftOwner(hostID: hostID, sessionID: sessionID, uid: uid)
        projection = EngineConversationSource(config: EngineConfig(
            apiBase: "", model: "", appSandboxRoot: "", projectCwd: nil,
            sessionMode: .code, visionDelegationEnabled: false), remoteProjection: true)
        projection.replaceRemoteTranscript([], sessionID: sessionID)
        model.slashCommandsLoaded = true
    }

    func start() async {
        guard valid else { return }
        do {
            if manager.uid != uid { await manager.configure(uid: uid) }
            guard valid, !Task.isCancelled else { return }
            try await manager.follow(self)
        } catch is CancellationError { }
        catch { if valid { model.error = ConversationError(kind: .host, message: String(localized: "remote_err_generic")) } }
    }

    @ObservationIgnored private var voiceStops: [UUID: (stream: AsyncStream<Void>, end: AsyncStream<Void>.Continuation)] = [:]

    private func retainVoice() -> () -> Void {
        let id = UUID()
        let (events, end) = AsyncStream<Void>.makeStream()
        voiceStops[id] = (events, end)
        return { [weak self] in
            self?.voiceStops[id] = nil
            end.finish()
        }
    }

    func stop() async {
        // Fence pending account replies before detaching, which may wait for
        // already-admitted requests to finish.
        accountEpoch &+= 1
        // Keep the original binding alive until device.stop and the bounded
        // receipt attempt complete. A timeout never substitutes for a receipt.
        if !voiceStops.isEmpty {
            let pending = Array(voiceStops.values)
            let deadline = Task {
                do { try await Task.sleep(for: .seconds(7)) } catch { return }
                for item in pending { item.end.finish() }
            }
            for item in pending {
                for await _ in item.stream {}
            }
            deadline.cancel()
        }
        setPhase(.offline)
        await manager.unfollow(self)
    }

    /// A transient background disconnect preserves the transcript and the view's draft for reattachment.
    func suspendConnection() {
        guard valid else { return }
        imageEpoch &+= 1
        phase = .offline
    }

    func invalidate() {
        valid = false
        imageEpoch &+= 1
        promptBotNames.removeAll()
        modeAdmission.invalidate()
        historyPages = []
        records = []
        outgoing = []
        projection.replaceRemoteTranscript([], sessionID: sessionID)
        accountEpoch &+= 1
        setPhase(.closed)
    }

    private func client() throws -> IosRemoteControlClient {
        guard valid, manager.connectionTicket(hostID: hostID, uid: uid) != nil else { throw RemoteFfiError.NotConnected }
        return try manager.activeClient()
    }

    func receive(_ update: RemoteSessionUpdateFfi) {
        guard valid, update.sessionId == sessionID else { return }
        if !isApprovalCapability, !model.sessionModeKnown, update.phase == .loading, update.replace {
            previewMode = update.messages.isEmpty ? nil : update.sessionMode.map { SessionMode(dto: $0) }
            projection.replaceRemoteTranscript(previewMode == nil ? [] : update.messages, sessionID: sessionID)
            setPhase(.loading)
            return
        }
        if previewMode != nil, update.phase != .loading {
            previewMode = nil
            if !update.replace { projection.replaceRemoteTranscript([], sessionID: sessionID) }
        }
        if let code = update.error?.code,
           code == "SESSION_MODE_OVERFLOW" || code == "SESSION_MODE_MISMATCH" {
            // The native client may reject while withholding Loading records;
            // no later update can make that incomplete projection trustworthy.
            modeAdmission.invalidate()
            approvalFailed = true
            failModeAdmission()
            return
        }
        if isApprovalCapability {
            receiveApproval(update)
            return
        }
        var announcedModes = Set<SessionMode>()
        if let mode = update.sessionMode { announcedModes.insert(SessionMode(dto: mode)) }
        for entry in update.records {
            guard case let .event(event, _) = entry.record else { continue }
            switch event {
            case let .sessionStarted(id, mode), let .sessionResumed(id, mode, _):
                if canonicalSessionID(id) == canonicalSessionID(sessionID) {
                    announcedModes.insert(SessionMode(dto: mode))
                }
            default: break
            }
        }
        switch modeAdmission.receive(update, announcedModes: announcedModes,
                                     estimatedBytes: { RemoteUpdateMemoryEstimate.bytes(of: update) }) {
        case .waiting:
            // A LIVE partial update alone does not identify Chat or Code.
            setPhase(update.phase == .live ? .loading : update.phase)
            if let error = update.error { model.error = ConversationError(kind: .host, message: error.message) }
        case let .replay(mode, updates):
            guard projection.confirmRemoteSessionMode(mode, sessionID: sessionID) else {
                modeAdmission.invalidate()
                failModeAdmission()
                return
            }
            for accepted in updates { applyUpdate(accepted) }
        case let .apply(accepted):
            applyUpdate(accepted)
        case .failed:
            failModeAdmission()
        }
    }

    private func receiveApproval(_ update: RemoteSessionUpdateFfi) {
        guard !approvalFailed, update.sessionMode == nil,
              update.messages.isEmpty, update.olderMessages.isEmpty, update.records.isEmpty,
              update.controls == nil, update.outgoing.isEmpty,
              update.pending.questions.isEmpty, update.pending.computerAccess.isEmpty,
              !update.turn.running, update.turn.turnId == nil,
              update.firstMessageIndex == 0, !update.hasOlder, !update.loadingOlder else {
            approvalFailed = true
            model.pendingPermissions.removeAll()
            failModeAdmission()
            return
        }
        setPhase(update.phase)
        projection.reconcileRemoteState(update)
        if approvalAdmission.delivered { model.pendingPermissions.removeAll() }
        if let error = update.error { model.error = ConversationError(kind: .host, message: error.message) }
        else if update.phase == .live && !approvalOutcomeUncertain { model.error = nil }
    }

    private func failModeAdmission() {
        if isApprovalCapability { model.pendingPermissions.removeAll() }
        setPhase(.error)
        model.error = ConversationError(kind: .host, message: String(localized: "remote_err_generic"))
    }

    private func setPhase(_ next: RemoteSessionPhaseFfi) {
        if phase != next { imageEpoch &+= 1 }
        if phase == .live && next != .live { accountEpoch &+= 1 }
        phase = next
    }

    private(set) var voiceRevision = 0
    private(set) var voiceWaiting = false
    private(set) var voiceRunning = false
    var voiceScope: String { "\(uid):\(hostID):\(sessionID):\(imageEpoch)" }

    func voicePort(bot: String) -> BotVoicePort {
        let scope = voiceScope
        let valid = { [weak self] in
            guard let self else { return false }
            return self.voiceScope == scope && self.canControl && !self.isApprovalCapability && self.hasReadyConnection
                && self.manager.botOfThread(self.sessionID) == bot
        }
        return BotVoicePort(current: valid, busy: voiceWaiting || voiceRunning || sending, revision: .remote(voiceRevision),
            submit: { [weak self] text in
                guard let self, valid(), !self.voiceWaiting, !self.voiceRunning, !self.sending else { throw CancellationError() }
                return String(try await self.client().submitVoice(sessionId: self.sessionID, text: text))
            }, cancel: { [weak self] id in
                guard let self, valid(), let turn = UInt64(id) else { throw CancellationError() }
                try await self.client().cancelVoice(sessionId: self.sessionID, turnId: turn)
            }, read: { [weak self] id in
                guard let self, valid(), let turn = UInt64(id) else { throw CancellationError() }
                guard let text = try self.client().voiceResult(sessionId: self.sessionID, turnId: turn) else {
                    return self.voiceWaiting ? .approval : .thinking
                }
                return text.isEmpty ? .finished : .personal(text)
            }, raw: { [weak self] command in
                guard let self, valid() else { throw CancellationError() }
                return try await self.client().botVoice(sessionId: self.sessionID, commandJson: command)
            }, retainUntilStopped: { [weak self] in self?.retainVoice() ?? {} })
    }

    private func applyUpdate(_ update: RemoteSessionUpdateFfi) {
        let waiting = !update.pending.permissions.isEmpty || !update.pending.questions.isEmpty || !update.pending.computerAccess.isEmpty
        let finished = update.records.contains { entry in
            if case .event(.turnEnded, _) = entry.record { return true }
            return false
        }
        if update.replace || finished || voiceRunning != update.turn.running || waiting != voiceWaiting {
            voiceRevision &+= 1
            voiceRunning = update.turn.running
            voiceWaiting = waiting
        }
        let becameLive = phase != .live && update.phase == .live
        setPhase(update.phase)
        hasOlder = update.hasOlder
        loadingOlder = update.loadingOlder
        outgoing = update.outgoing
        answeredElsewhere = update.answeredElsewhere
        computerAccessPending = !update.pending.computerAccess.isEmpty
        if update.replace {
            imageEpoch &+= 1
            hasOmittedContent = false
            historyPages = [update.messages]
            firstHistoryIndex = update.firstMessageIndex
            records = update.records
            lastSequence = update.records.last?.seq
            promptBotNames.removeAll()
            rebuild()
        } else {
            let appended = update.records.filter { lastSequence == nil || $0.seq > lastSequence! }
            records.append(contentsOf: appended)
            if let seq = appended.last?.seq { lastSequence = seq }
            if !update.olderMessages.isEmpty {
                let first = update.firstMessageIndex
                let contiguous = first < firstHistoryIndex && firstHistoryIndex - first == UInt64(update.olderMessages.count)
                historyPages.append(update.olderMessages)
                firstHistoryIndex = first
                if !contiguous || !projection.prependRemoteTranscript(update.olderMessages, firstIndex: first) {
                    rebuild()
                } else {
                    for record in appended { apply(record) }
                }
            } else {
                for record in appended { apply(record) }
            }
        }
        projection.reconcileRemoteState(update)
        if let error = update.error { model.error = ConversationError(kind: .host, message: error.message) }
        if becameLive {
            model.error = nil
            perform { client in
                let models = try await client.listModels()
                guard self.valid else { return }
                self.projection.applyRemoteEvent(.modelList(models: models.models, current: models.current,
                    currentModelSource: nil, details: models.details))
            }
        }
    }

    private func rebuild() {
        let messages = historyPages.count == 1 ? historyPages[0] : historyPages.reversed().flatMap { $0 }
        projection.replaceRemoteTranscript(messages, sessionID: sessionID, firstIndex: firstHistoryIndex)
        for record in records { apply(record) }
    }

    private func apply(_ entry: RemoteSeqRecordFfi) {
        switch entry.record {
        case let .event(event, truncated):
            projection.applyRemoteEvent(event)
            if truncated { hasOmittedContent = true }
        case let .prompt(turnID, text, images, origin, deviceName):
            // A Bot's prompt reads as scheduled in its record; the client knows which Bot sent it.
            let label = RemotePromptOriginLabel.text(for: origin, deviceName: deviceName) {
                promptBotNames.name(forTurn: turnID) {
                    (try? client())?.promptOriginBotName(sessionId: sessionID, turnId: turnID)
                }
            }
            projection.appendRemotePrompt(turnID: turnID, text: text,
                images: images.map { MessageImage(mediaType: $0.mediaType, url: $0.imageRef) }, origin: label)
        case .permissionRequest: break // The complete pending set below is authoritative.
        case .computerAccessRequest: computerAccessPending = true
        case .omitted, .unsupported: hasOmittedContent = true
        }
    }

    var sessionImageLoader: SessionImageLoader {
        let epoch = imageEpoch
        return SessionImageLoader(cacheKey: "\(imageScope):\(epoch)", sessionID: sessionID) { [weak self] reference, thumbnail in
            guard let self else { throw RemoteFfiError.NotConnected }
            return try await self.loadSessionImage(reference, thumbnail: thumbnail, epoch: epoch)
        }
    }

    private func loadSessionImage(_ reference: String, thumbnail: Bool, epoch: UInt64) async throws -> Data {
        guard canControl, epoch == imageEpoch, reference.hasPrefix(sessionID + ":"),
              let ticket = manager.connectionTicket(hostID: hostID, uid: uid)
        else { throw RemoteFfiError.NotConnected }
        let image = try await manager.withSessionClient(hostID: hostID, uid: uid, ticket: ticket) {
            try await $0.fetchImageVariant(sessionId: sessionID, imageRef: reference, thumbnail: thumbnail)
        }
        try Task.checkCancellation()
        guard canControl, epoch == imageEpoch else { throw RemoteFfiError.NotConnected }
        return image.bytes
    }

    private var canControl: Bool { valid && model.sessionModeKnown && phase == .live }
    var hasReadyConnection: Bool { valid && manager.connectionTicket(hostID: hostID, uid: uid) != nil }
    var isAvailableForPrompts: Bool {
        canControl && !sending && (remotePromptSender != nil || hasReadyConnection)
    }

    private func perform(requiresLive: Bool = true, allowApproval: Bool = false,
                         _ operation: @escaping (IosRemoteControlClient) async throws -> Void) {
        let canApprove = isApprovalCapability && !approvalFailed && phase == .live
        guard valid, !requiresLive || canControl || (allowApproval && canApprove) else { return }
        guard let ticket = manager.connectionTicket(hostID: hostID, uid: uid),
              let client = try? manager.admitSessionRequest(hostID: hostID, uid: uid, ticket: ticket) else { return }
        Task { [self] in
            defer { manager.finishSessionRequest() }
            do { try await operation(client) }
            catch { if valid { model.error = ConversationError(kind: .host, message: String(localized: "remote_err_generic")) } }
        }
    }

    func startNewConversation() {}
    func openSession(_ session: SessionRef) {}
    func dismissError() { model.error = nil }
    func warmUp() {}
    func setFastMode(_ enabled: Bool) {}
    func confirmAndSetBypassPermissions(suppressWarning: Bool) {
        model.error = ConversationError(kind: .rejected, message: String(localized: "remote_bypass_desktop_only"))
    }

    @discardableResult
    func send(_ text: String) async -> ConversationTurnToken? { await send(text, images: []) }
    @discardableResult
    func send(_ text: String, images: [ImageRefDto]) async -> ConversationTurnToken? {
        guard !Task.isCancelled else { return nil }
        return await submit(text, sourceCodeUnits: nil, images: images)
    }

    private var sharingRoute: AISharingRoute { AISharingRoute(remoteHost: hostID, model: model.activeModelId) }

    private func submit(_ text: String, sourceCodeUnits: [UInt16]?, images: [ImageRefDto]) async -> ConversationTurnToken? {
        let route = sharingRoute
        if remotePromptSender == nil {
            guard await SafetyConsent.shared.request(route), route == sharingRoute else { return nil }
        }
        guard canControl, !sending, (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty) else { return nil }
        guard !(model.streaming && !images.isEmpty) else {
            model.error = ConversationError(kind: .rejected, message: String(localized: "remote_images_only_when_idle")); return nil
        }
        let client: IosRemoteControlClient?
        if remotePromptSender != nil {
            client = nil
        } else if let ticket = manager.connectionTicket(hostID: hostID, uid: uid),
                  let admitted = try? manager.admitSessionRequest(hostID: hostID, uid: uid, ticket: ticket) {
            client = admitted
        } else {
            return nil
        }
        sending = true
        let token = ConversationTurnToken(clientTurnId: nextSendID, sessionEpoch: 0)
        nextSendID &+= 1
        let unsent = RemoteUnsentPrompt(id: UUID(), text: text, sourceCodeUnits: sourceCodeUnits, images: images)
        // A synchronous submission has been accepted by the composer. Keep
        // its owner alive until FFI admission succeeds or its draft is saved.
        Task { [self] in
            defer {
                sending = false
                if client != nil { manager.finishSessionRequest() }
            }
            do {
                // Image decoding/compression is CPU work; it owns immutable DTO
                // copies and runs off the UI actor. All UI state stays here.
                let prepared = try await Task.detached(priority: .userInitiated) {
                    try RemoteImageCompressor.prepare(images)
                }.value
                let submittedText = sourceCodeUnits.map { String(decoding: $0, as: UTF16.self) } ?? text
                if let remotePromptSender {
                    try await remotePromptSender(submittedText, prepared)
                } else if let client {
                    guard route == sharingRoute, SafetyConsent.shared.permits(route),
                          uid == FirebaseAccount.shared.user?.uid else { throw CancellationError() }
                    try await client.sendPrompt(sessionId: sessionID, text: submittedText, images: prepared)
                }
            } catch {
                if valid || manager.uid == uid { draftOwner.unsentPrompts.append(unsent) }
                if valid { model.error = ConversationError(kind: .host, message: String(localized: "remote_send_failed")) }
            }
        }
        return token
    }
    func send(_ text: String, sourceCodeUnits: [UInt16]?, images: [ImageRefDto], selectedSlashCommand: ConversationSlashCommand?) async -> ConversationTurnToken? {
        guard !Task.isCancelled else { return nil }
        return await submit(text, sourceCodeUnits: sourceCodeUnits, images: images)
    }
    func removeUnsentPrompt(_ id: UUID) { draftOwner.unsentPrompts.removeAll { $0.id == id } }
    func cancel() { perform { try await $0.cancelTurn(sessionId: self.sessionID) } }
    func cancelAndWait() async throws {
        guard canControl, let ticket = manager.connectionTicket(hostID: hostID, uid: uid) else { throw RemoteFfiError.NotConnected }
        try await manager.withSessionClient(hostID: hostID, uid: uid, ticket: ticket) {
            try await $0.cancelTurn(sessionId: sessionID)
        }
    }
    func setModel(_ id: String) { perform { try await $0.setModel(sessionId: self.sessionID, model: id) } }
    func setPermissionMode(_ mode: String) {
        let modes: [String: RemotePermissionModeFfi] = ["default": .default, "acceptEdits": .acceptEdits, "auto": .auto, "dontAsk": .dontAsk]
        guard let value = modes[mode] else { confirmAndSetBypassPermissions(suppressWarning: false); return }
        perform { try await $0.setPermissionMode(sessionId: self.sessionID, mode: value) }
    }
    func setReasoningSelection(_ selection: String) {
        let value: ReasoningSelectionDto
        switch selection {
        case "automatic": value = .automatic
        case "disabled": value = .disabled
        case "enabled": value = .enabled
        default:
            if selection.hasPrefix("budget:"), let tokens = UInt64(selection.dropFirst(7)) { value = .tokenBudget(tokens: tokens) }
            else { value = .level(id: selection) }
        }
        perform { try await $0.setReasoning(sessionId: self.sessionID, selection: value) }
    }
    func approvePermission(_ requestId: UInt64, _ response: PermissionResponseDto) {
        guard response == .allowOnce else { return }
        respondPermission(requestId, allow: true)
    }
    func denyPermission(_ requestId: UInt64) {
        respondPermission(requestId, allow: false)
    }
    private func canSharePermission(_ requestId: UInt64, allow: Bool, epoch: UInt64) async -> Bool {
        guard allow else { return true }
        let route = AISharingRoute(remoteHost: hostID, model: model.activeModelId,
                                   approvalScope: isApprovalCapability ? sessionID : nil)
        guard valid, accountEpoch == epoch, phase == .live,
              model.pendingPermissions.contains(where: { $0.requestId == requestId }),
              await SafetyConsent.shared.request(route), !Task.isCancelled,
              valid, accountEpoch == epoch, phase == .live, !approvalFailed,
              remotePermissionResponder != nil || uid == FirebaseAccount.shared.user?.uid,
              model.pendingPermissions.contains(where: { $0.requestId == requestId }),
              route == AISharingRoute(remoteHost: hostID, model: model.activeModelId,
                                      approvalScope: isApprovalCapability ? sessionID : nil)
        else { return false }
        return SafetyConsent.shared.permits(route)
    }

    private func respondPermission(_ requestId: UInt64, allow: Bool) {
        let epoch = accountEpoch
        let canApprove = isApprovalCapability && !approvalFailed && phase == .live
        guard valid, canControl || canApprove else { return }
        if isApprovalCapability {
            guard canApprove, approvalAdmission.begin(isPending: model.pendingPermissions.contains { $0.requestId == requestId }) else { return }
            let admitted: IosRemoteControlClient?
            if remotePermissionResponder != nil {
                admitted = nil
            } else if let ticket = manager.connectionTicket(hostID: hostID, uid: uid),
                      let client = try? manager.admitSessionRequest(hostID: hostID, uid: uid, ticket: ticket) {
                admitted = client
            } else {
                approvalAdmission.finish(delivered: false)
                return
            }
            Task { [self] in
                defer { if admitted != nil { manager.finishSessionRequest() } }
                guard await canSharePermission(requestId, allow: allow, epoch: epoch) else {
                    // No delivery was attempted. Keep the pending request available for denial.
                    approvalAdmission.finish(delivered: false)
                    return
                }
                do {
                    if let remotePermissionResponder {
                        try await remotePermissionResponder(requestId, allow)
                    } else if let admitted {
                        try await admitted.respondPermission(sessionId: sessionID, requestId: requestId, allow: allow)
                    }
                    approvalAdmission.finish(delivered: true)
                    model.pendingPermissions.removeAll()
                } catch RemoteFfiError.Rpc(let code, _) where code == "not_pending" {
                    approvalAdmission.finish(delivered: true)
                    model.pendingPermissions.removeAll()
                    answeredElsewhere = true
                } catch RemoteFfiError.NotConnected {
                    finishApprovalFailure(uncertain: false)
                } catch RemoteFfiError.InvalidArgument {
                    finishApprovalFailure(uncertain: false)
                } catch RemoteFfiError.Rpc(let code, _) where ["not_approved", "capacity", "invalid_params", "unknown_session", "not_remote_enabled", "forbidden", "upgrade_required"].contains(code) {
                    finishApprovalFailure(uncertain: false)
                } catch {
                    // Unknown errors, cancellation and lost connections do not
                    // prove that the host failed to apply the first decision.
                    finishApprovalFailure(uncertain: true)
                }
            }
            return
        }
        if let remotePermissionResponder {
            Task { [weak self] in
                guard let self, await canSharePermission(requestId, allow: allow, epoch: epoch) else { return }
                do { try await remotePermissionResponder(requestId, allow) }
                catch { if valid { model.error = ConversationError(kind: .host, message: String(localized: "remote_err_generic")) } }
            }
        } else {
            perform(allowApproval: true) { client in
                guard await self.canSharePermission(requestId, allow: allow, epoch: epoch) else { return }
                try await client.respondPermission(sessionId: self.sessionID, requestId: requestId, allow: allow)
            }
        }
    }
    private func finishApprovalFailure(uncertain: Bool) {
        approvalAdmission.finish(delivered: uncertain)
        if uncertain {
            approvalOutcomeUncertain = true
            model.pendingPermissions.removeAll()
        }
        if valid { model.error = ConversationError(kind: .host, message: String(localized: "remote_err_generic")) }
    }
    func submitEngineCommand(_ command: ClientCommand) async throws {
        guard canControl, let ticket = manager.connectionTicket(hostID: hostID, uid: uid) else { throw RemoteFfiError.NotConnected }
        switch command {
        case let .answerAskUserQuestion(id, answers):
            let route = sharingRoute
            guard await SafetyConsent.shared.request(route), route == sharingRoute else { throw CancellationError() }
            var values: [String: String] = [:]
            for pair in answers.pairs { values[pair.question.displayText] = pair.answer.displayText }
            try await manager.withSessionClient(hostID: hostID, uid: uid, ticket: ticket) {
                try await $0.answerQuestion(sessionId: sessionID, requestId: id, answers: values)
            }
        case let .cancelAskUserQuestion(id):
            try await manager.withSessionClient(hostID: hostID, uid: uid, ticket: ticket) {
                try await $0.cancelQuestion(sessionId: sessionID, requestId: id)
            }
        default: throw RemoteFfiError.Rpc(code: "forbidden", detail: String(localized: "remote_err_forbidden"))
        }
    }

    func providerAccountsSnapshot() async throws -> String {
        try await providerAccountCommand(requestJSON: ProviderAccountCommand(action: "list").encoded(), credential: nil)
    }

    func providerAccountCommand(requestJSON: String, credential: String?) async throws -> String {
        guard canControl, !isApprovalCapability else {
            throw RemoteFfiError.Rpc(code: "forbidden", detail: String(localized: "remote_err_forbidden"))
        }
        let epoch = accountEpoch
        if let remoteProviderAccountSender {
            let result = try await remoteProviderAccountSender(requestJSON, credential)
            guard canControl, !isApprovalCapability, accountEpoch == epoch, !Task.isCancelled else { throw CancellationError() }
            return result
        }
        guard let ticket = manager.connectionTicket(hostID: hostID, uid: uid) else { throw RemoteFfiError.NotConnected }
        let result = try await manager.withSessionClient(hostID: hostID, uid: uid, ticket: ticket) {
            try await $0.providerAccountCommand(requestJson: requestJSON, credential: credential)
        }
        guard canControl, !isApprovalCapability, accountEpoch == epoch, !Task.isCancelled,
              manager.connectionTicket(hostID: hostID, uid: uid) == ticket else { throw CancellationError() }
        return result
    }
    func loadOlder() { perform { try await $0.loadOlderMessages(sessionId: self.sessionID) } }
    func retryPrompt(_ id: String) {
        perform { client in
            let route = self.sharingRoute
            guard await SafetyConsent.shared.request(route), route == self.sharingRoute, self.canControl else { return }
            try await client.retryPrompt(sessionId: self.sessionID, promptId: id)
        }
    }
    func dismissPrompt(_ id: String) { perform { try await $0.dismissPrompt(sessionId: self.sessionID, promptId: id) } }
    func handleBackground() { perform(requiresLive: false) { try await $0.setSessionForeground(sessionId: self.sessionID, foreground: false) } }
    func handleForeground() {
        Task { await manager.nudge() }
        perform(requiresLive: false) { try await $0.setSessionForeground(sessionId: self.sessionID, foreground: true) }
    }
}

enum RemoteImageCompressor {
    static func prepare(_ images: [ImageRefDto]) throws -> [RemotePromptImageFfi] {
        guard images.count <= 4 else { throw RemoteFfiError.InvalidArgument(message: "At most four images") }
        return try images.map { image in
            guard let data = Data(base64Encoded: image.base64),
                  let source = CGImageSourceCreateWithData(data as CFData, nil) else {
                throw RemoteFfiError.InvalidArgument(message: "Invalid image")
            }
            for side in [2048, 1536, 1024, 768] {
                let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: side]
                guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { continue }
                if let jpeg = UIImage(cgImage: thumbnail).jpegData(compressionQuality: 0.82), jpeg.count <= 2 * 1024 * 1024 {
                    return RemotePromptImageFfi(mediaType: "image/jpeg", bytes: jpeg)
                }
            }
            throw RemoteFfiError.InvalidArgument(message: "Image too large")
        }
    }
}
#endif
