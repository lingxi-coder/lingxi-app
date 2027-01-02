import Foundation
import Observation

/// A trusted, native session identity. Audio never infers a profile from a
/// chat-model suffix or substitutes the repository's default profile.
struct IOSAudioSessionContext: Equatable, Sendable {
    let sessionId: String
    let profileId: String
    let accountScope: String?
    /// Must come from a separate trusted engine-attachment binding. A matching
    /// value copied from an operation DTO is not sufficient.
    let engineAttachmentIdentity: IOSMediaAttachmentIdentity?
}

/// Per-engine follow-session contexts. The attachment identity is the map key;
/// equal logical session IDs from distinct engines never replace one another.
struct IOSAudioAttachmentSessionRoutes {
    private struct Entry: Equatable {
        let ownerID: String
        var context: IOSAudioSessionContext?
        var requestedProfileID: String?
        // An external switch, including A → B → A, invalidates outstanding calls.
        // Binding the first selected account within this route is not a switch.
        var version = UUID()
    }

    private var entries: [IOSMediaAttachmentIdentity: Entry] = [:]
    private var insertionOrder: [IOSMediaAttachmentIdentity] = []

    mutating func register(attachment: IOSMediaAttachmentIdentity, ownerID: String) -> Bool {
        if let current = entries[attachment] {
            return current.ownerID == ownerID
        }
        entries[attachment] = Entry(ownerID: ownerID, context: nil, requestedProfileID: nil)
        insertionOrder.append(attachment)
        return true
    }

    mutating func update(
        attachment: IOSMediaAttachmentIdentity,
        ownerID: String,
        context: IOSAudioSessionContext?
    ) -> Bool {
        guard var current = entries[attachment], current.ownerID == ownerID else { return false }
        if let context,
           context.sessionId.isEmpty || context.engineAttachmentIdentity != attachment {
            return false
        }
        if let context, context.accountScope == "unbound",
           let previous = current.context, previous.sessionId == context.sessionId,
           previous.accountScope != nil, previous.accountScope != "unbound",
           current.requestedProfileID == context.profileId {
            return true
        }
        if current.context != context { current.version = UUID() }
        current.context = context
        current.requestedProfileID = context?.profileId
        entries[attachment] = current
        return true
    }

    mutating func bindSelected(owner: IOSAudioOwner?, expectedProfileID: String, profileID: String, accountScope: String) {
        guard case let .attached(attachment, .session(sessionID))? = owner,
              var entry = entries[attachment], let context = entry.context,
              context.sessionId == sessionID,
              context.accountScope == "unbound", context.profileId == expectedProfileID,
              !profileID.isEmpty, !accountScope.isEmpty, accountScope != "unbound" else { return }
        entry.context = IOSAudioSessionContext(sessionId: sessionID, profileId: profileID,
            accountScope: accountScope, engineAttachmentIdentity: attachment)
        entries[attachment] = entry
    }

    @discardableResult
    mutating func remove(attachment: IOSMediaAttachmentIdentity, ownerID: String) -> Bool {
        guard entries[attachment]?.ownerID == ownerID else { return false }
        entries.removeValue(forKey: attachment)
        insertionOrder.removeAll { $0 == attachment }
        return true
    }

    /// A host-issued confirmed-drain receipt authorizes removal by identity
    /// alone; no DTO-provided owner field participates in this cleanup.
    @discardableResult
    mutating func removeConfirmed(attachment: IOSMediaAttachmentIdentity) -> String? {
        guard let entry = entries.removeValue(forKey: attachment) else { return nil }
        insertionOrder.removeAll { $0 == attachment }
        return entry.ownerID
    }

    mutating func removeAll(ownerID: String) -> [IOSMediaAttachmentIdentity] {
        let removed = entries.compactMap { identity, entry in
            entry.ownerID == ownerID ? identity : nil
        }
        for identity in removed { entries.removeValue(forKey: identity) }
        insertionOrder.removeAll { entries[$0] == nil }
        return removed
    }

    func ownerID(for attachment: IOSMediaAttachmentIdentity) -> String? {
        entries[attachment]?.ownerID
    }

    func context(for attachment: IOSMediaAttachmentIdentity) -> IOSAudioSessionContext? {
        entries[attachment]?.context
    }

    func version(for owner: IOSAudioOwner?) -> UUID? {
        guard case let .attached(attachment, _)? = owner, context(for: owner) != nil else { return nil }
        return entries[attachment]?.version
    }

    func context(for owner: IOSAudioOwner?) -> IOSAudioSessionContext? {
        guard let owner,
              case let .attached(attachment, logicalOwner) = owner,
              case let .session(sessionID) = logicalOwner,
              let context = entries[attachment]?.context,
              context.sessionId == sessionID,
              context.engineAttachmentIdentity == attachment else { return nil }
        return context
    }

    func latestAttachment(ownerID: String) -> IOSMediaAttachmentIdentity? {
        insertionOrder.reversed().first { entries[$0]?.ownerID == ownerID }
    }
}

@MainActor
protocol IOSAudioProviderHostDriving: AnyObject {
    func capabilities(requestJson: String) async throws -> String
    func transcribe(requestJson: String, audio: Data, mimeType: String) async throws -> String
    func synthesize(requestJson: String, text: String) async throws -> String
    func cancel(operationId: String) async throws
}

struct IOSCloudTranscript {
    let text: String
    let language: String?
    let confidence: Float?
}

struct IOSAudioUsageRecord: Equatable {
    let operationID: String
    let profileID: String
    let accountScope: String
    let modelID: String?
    let usageJSON: String
    var turnID: String? = nil
}

struct IOSRealtimeCapability {
    let supportsTruncation: Bool
    let supported: Bool
    let readiness: String
    let reason: String?
    let modelID: String?
    let models: [String?]
    let voices: [String]
    var accountIssue: AudioAccountIssue? = nil
    var accountScope: String? = nil
}

struct IOSAudioCloudCapability {
    let maxDurationSeconds: UInt32?
    let route: AudioProviderCapability
    let voices: [String]
    let reason: String?
    var accountIssue: AudioAccountIssue? = nil
    var accountScope: String? = nil

    var availableRoute: AudioProviderCapability {
        guard accountIssue != nil else { return route }
        return AudioProviderCapability(profileId: route.profileId, providerId: route.providerId, kind: route.kind,
                                       supported: route.supported, readiness: "unavailable",
                                       defaultModelId: route.defaultModelId, modelIds: route.modelIds)
    }
}

@Observable
@MainActor
final class IOSAudioProviderService {
    static let shared = IOSAudioProviderService(accounts: { ProviderAccountRepository.shared.snapshot })
    private let accounts: @MainActor () -> ProviderAccountSnapshot

    init(accounts: @escaping @MainActor () -> ProviderAccountSnapshot = { .empty }) {
        self.accounts = accounts
    }

    struct Credential: Equatable {
        let store: String
        let id: String
        let generation: UInt64

        func matches(_ row: ProviderAccount) -> Bool {
            row.enabled && row.accountId == id && row.identityGeneration == generation
        }
    }

    /// No account is inferred for a provider pool. A pinned voice account is
    /// independent of the chat account, including on credential rotation.
    func account(for binding: AudioCloudBinding, owner: IOSAudioOwner?) -> (key: Credential, name: String)? {
        let snapshot = accounts()
        guard !snapshot.storeScope.isEmpty else { return nil }
        let id: String
        var expectedGeneration: UInt64?
        if binding.binding == "explicit_profile", let profile = binding.profileId, profile.hasPrefix("account.") {
            id = String(profile.dropFirst("account.".count))
        } else if binding.binding == "follow_session",
                  let scope = sessionRoutes.context(for: owner)?.accountScope,
                  let fields = try? JSONSerialization.jsonObject(with: Data(scope.utf8)) as? [String: Any],
                  fields["store_scope"] as? String == snapshot.storeScope,
                  let identifier = fields["account_id"] as? String,
                  let generation = fields["identity_generation"] as? UInt64 {
            id = identifier
            expectedGeneration = generation
        } else { return nil }
        guard let account = snapshot.accounts.first(where: { $0.accountId == id && $0.enabled }),
              expectedGeneration == nil || expectedGeneration == account.identityGeneration else { return nil }
        return (Credential(store: snapshot.storeScope, id: id, generation: account.identityGeneration), account.displayName)
    }

    // Opaque scopes belong to hosts without a managed account directory.
    func acceptsScope(_ scope: String?, profile: String? = nil) -> Bool {
        guard let scope, scope != "unbound" else { return true }
        let snapshot = accounts()
        guard !snapshot.storeScope.isEmpty else { return true }
        guard let fields = try? JSONSerialization.jsonObject(with: Data(scope.utf8)) as? [String: Any] else {
            return profile?.hasPrefix("account.") != true && !scope.hasPrefix("{")
        }
        guard fields["store_scope"] as? String == snapshot.storeScope,
              let id = fields["account_id"] as? String,
              let generation = fields["identity_generation"] as? UInt64,
              profile?.hasPrefix("account.") != true || profile == "account." + id else { return false }
        return snapshot.accounts.contains(where: Credential(store: snapshot.storeScope, id: id, generation: generation).matches)
    }

    private func health(_ credential: Credential) -> ProviderAccountHealth? {
        let snapshot = accounts()
        guard snapshot.storeScope == credential.store else { return nil }
        return snapshot.health.filter { $0.accountId == credential.id && $0.identityGeneration == credential.generation }
            .max { $0.healthRevision < $1.healthRevision }
    }

    private static func exhausted(_ health: ProviderAccountHealth?) -> Bool {
        guard let health, health.status == "quota_exhausted" else { return false }
        return health.cooldownUntilMs.map { $0 > UInt64(Date.now.timeIntervalSince1970 * 1_000) } ?? true
    }

    func exhausted(_ credential: Credential) -> Bool { Self.exhausted(health(credential)) }

    typealias HostBuilder = (String, String) throws -> any IOSAudioProviderHostDriving

    /// A provider can fail before its directory entry is updated. Track the
    /// evidence for this one notice, not the revision of the entire directory.
    @MainActor
    final class QuotaNotice {
        let account: Credential
        let name: String
        private var revision: UInt64?
        private var confirmed: Bool
        private var retired = false

        init(account: Credential, name: String, health: ProviderAccountHealth?) {
            self.account = account
            self.name = name
            revision = health?.healthRevision
            confirmed = IOSAudioProviderService.exhausted(health)
        }

        func remainsBlocked(by health: ProviderAccountHealth?) -> Bool {
            guard !retired else { return false }
            if let health, let revision, health.healthRevision < revision { return true }
            if IOSAudioProviderService.exhausted(health) {
                revision = health?.healthRevision
                confirmed = true
                return true
            }
            // An old ready snapshot, another account's refresh, or a missing
            // health record alone cannot disprove a provider's direct failure.
            let recovered = health.map { row in
                (row.status == "ready" || row.status == "quota_exhausted")
                    && (revision.map { row.healthRevision > $0 } ?? true)
            } ?? false
            if confirmed || recovered { retired = true }
            return !retired
        }
    }

    func quotaNotice(bindings: [AudioCloudBinding], owner: IOSAudioOwner?, knownOnly: Bool) -> QuotaNotice? {
        let selected = bindings.compactMap { account(for: $0, owner: owner) }
        if knownOnly {
            guard let row = selected.first(where: { exhausted($0.key) }) else { return nil }
            return QuotaNotice(account: row.key, name: row.name, health: health(row.key))
        }
        guard selected.count == bindings.count, let row = selected.first,
              selected.allSatisfy({ $0.key == row.key }) else { return nil }
        return QuotaNotice(account: row.key, name: row.name, health: health(row.key))
    }

    func isCurrent(_ notice: QuotaNotice, bindings: [AudioCloudBinding], owner: IOSAudioOwner?) -> Bool {
        bindings.contains { account(for: $0, owner: owner)?.key == notice.account }
            && notice.remainsBlocked(by: health(notice.account))
    }

    /// Per-frame validation must stay cheap. Never parse profiles, hash or read
    /// defaults on the microphone or playback loop.
    struct SharingApproval {
        let owner: String?
        let revocation: UUID
        let providerRevision: Int
        let region: String?
    }

    struct Route {
        let owner: IOSAudioOwner?
        let version: UUID?
        var context: IOSAudioSessionContext?
        let revision: UInt64
        var explicitScope: String?
        var credential: Credential?
        var sharing: SharingApproval?
    }

    struct PinnedOperation {
        var id: String
        let host: any IOSAudioProviderHostDriving
        var requestJSON: String
        var profileID: String
        let modelID: String?
        var maxDurationSeconds: UInt32? = nil
        var owner: IOSAudioOwner? = nil
        var route: Route? = nil

        func captureBudgetMs(_ requested: UInt64?) -> UInt64? {
            guard let seconds = maxDurationSeconds, seconds > 0 else { return requested }
            return min(requested ?? UInt64.max, UInt64(seconds) * 1_000)
        }
    }

    @MainActor
    private final class WeakSessionEngine {
        weak var value: MobileEngineHandle?

        init(_ value: MobileEngineHandle) {
            self.value = value
        }
    }

    private var hostBuilder: HostBuilder? = { try IOSAudioProviderHost(profilesJSON: $0, region: $1) }
    private var sessionHostBuilder: (MobileEngineHandle) -> any IOSAudioProviderHostDriving = { IOSAudioProviderHost(engine: $0) }
    private var host: (any IOSAudioProviderHostDriving)?
    private var sessionRoutes = IOSAudioAttachmentSessionRoutes()
    private var sessionEngines: [IOSMediaAttachmentIdentity: WeakSessionEngine] = [:]
    private var hostRegion: String?
    private var profilesJSON: String?
    private var sessionContextOwnerID: String?
    private var selectedSessionAttachmentIdentity: IOSMediaAttachmentIdentity?
    private var contextRegion: String?
    private var refreshEpoch: UInt64 = 0
    private var latestConfiguration: AudioConfigurationSnapshot?
    private var latestConfigurationRevision: UInt64? { latestConfiguration?.revision }
    private var observedRevision: UInt64 = 0
    private var generation: UInt64 = 0
    private(set) var usageRecords: [IOSAudioUsageRecord] = []
    private(set) var sessionContext: IOSAudioSessionContext?
    private(set) var capabilities: [AudioProviderKind: IOSAudioCloudCapability] = [:]
    private(set) var realtimeCapability: IOSRealtimeCapability?
    private(set) var capabilityErrors: [AudioProviderKind: String] = [:]
    var lastError: String? { capabilityErrors[.recognition] ?? capabilityErrors[.speech] }

    func installHostBuilder(_ builder: @escaping HostBuilder) {
        hostBuilder = builder
        host = nil
        profilesJSON = nil
        invalidateCapabilities()
    }

    #if DEBUG
    func installSessionHostBuilderForTesting(_ builder: @escaping (MobileEngineHandle) -> any IOSAudioProviderHostDriving) {
        sessionHostBuilder = builder
    }

    private var sharingDecisionForTesting: ((AISharingRoute) -> Bool)?

    func installSharingDecisionForTesting(_ decision: @escaping (AISharingRoute) -> Bool) {
        precondition(self !== Self.shared)
        sharingDecisionForTesting = decision
    }
    #endif

    func claimSessionContext(ownerID: String) {
        guard sessionContextOwnerID != ownerID else { return }
        sessionContextOwnerID = ownerID
        selectLatestSessionRoute(ownerID: ownerID)
        contextRegion = nil
        invalidateCapabilities()
    }

    /// Deselect the settings UI without revoking this engine's callback route.
    /// Engine routes outlive a settings panel and are removed only for their
    /// host-issued attachment after confirmed teardown.
    func releaseSessionContextSelection(ownerID: String) {
        guard sessionContextOwnerID == ownerID else { return }
        sessionContextOwnerID = nil
        selectedSessionAttachmentIdentity = nil
        sessionContext = nil
        contextRegion = nil
        invalidateCapabilities()
    }

    func clearSessionContext(ownerID: String) {
        let removed = sessionRoutes.removeAll(ownerID: ownerID)
        for identity in removed {
            sessionEngines.removeValue(forKey: identity)
        }
        if sessionContextOwnerID == ownerID {
            sessionContextOwnerID = nil
            selectedSessionAttachmentIdentity = nil
            sessionContext = nil
            contextRegion = nil
            invalidateCapabilities()
        }
    }

    @discardableResult
    func clearSessionRouteContext(
        attachment: IOSMediaAttachmentIdentity,
        ownerID: String,
        engine: MobileEngineHandle
    ) -> Bool {
        guard sessionRoutes.ownerID(for: attachment) == ownerID,
              sessionEngines[attachment]?.value === engine else { return false }
        guard sessionRoutes.update(attachment: attachment, ownerID: ownerID, context: nil) else { return false }
        if sessionContextOwnerID == ownerID, selectedSessionAttachmentIdentity == attachment {
            sessionContext = nil
            invalidateCapabilities()
        }
        return true
    }

    /// Consume a host-issued confirmed-drain receipt and remove only that
    /// attachment's Swift route and weak engine entry.
    @discardableResult
    func removeConfirmedSessionRoute(attachment: IOSMediaAttachmentIdentity) -> Bool {
        guard let ownerID = sessionRoutes.removeConfirmed(attachment: attachment) else { return false }
        sessionEngines.removeValue(forKey: attachment)
        if sessionContextOwnerID == ownerID, selectedSessionAttachmentIdentity == attachment {
            selectLatestSessionRoute(ownerID: ownerID)
            invalidateCapabilities()
        }
        return true
    }

    /// Bind the exact native engine attachment supplying follow-session calls.
    /// `engineAttachmentIdentity` must be obtained independently from the
    /// engine/host binding, never copied from an incoming owner DTO.
    @discardableResult
    func attach(
        engine: MobileEngineHandle,
        ownerID: String,
        engineAttachmentIdentity: IOSMediaAttachmentIdentity
    ) -> Bool {
        guard !ownerID.isEmpty,
              sessionRoutes.register(attachment: engineAttachmentIdentity, ownerID: ownerID) else { return false }
        if let existing = sessionEngines[engineAttachmentIdentity] {
            return existing.value === engine
        }
        sessionEngines[engineAttachmentIdentity] = WeakSessionEngine(engine)
        if sessionContextOwnerID == ownerID {
            selectedSessionAttachmentIdentity = engineAttachmentIdentity
            sessionContext = sessionRoutes.context(for: engineAttachmentIdentity)
        }
        invalidateCapabilities()
        return true
    }

    @discardableResult
    func setSessionContext(
        sessionID: String?,
        profileID: String?,
        accountScope: String? = nil,
        region: String? = nil,
        ownerID: String? = nil,
        engineAttachmentIdentity: IOSMediaAttachmentIdentity? = nil,
        engine: MobileEngineHandle? = nil
    ) -> Bool {
        let next: IOSAudioSessionContext?
        if let sessionID, !sessionID.isEmpty, let profileID, !profileID.isEmpty {
            next = IOSAudioSessionContext(
                sessionId: sessionID,
                profileId: profileID,
                accountScope: accountScope,
                engineAttachmentIdentity: engineAttachmentIdentity
            )
        } else { next = nil }
        if let ownerID {
            guard let engineAttachmentIdentity,
                  let engine,
                  sessionRoutes.ownerID(for: engineAttachmentIdentity) == ownerID,
                  sessionEngines[engineAttachmentIdentity]?.value === engine,
                  sessionRoutes.update(attachment: engineAttachmentIdentity, ownerID: ownerID, context: next) else {
                // Repeated identity or owner collisions fail closed without
                // mutating the bucket already registered for that identity.
                return false
            }
            if sessionContextOwnerID == ownerID {
                selectedSessionAttachmentIdentity = engineAttachmentIdentity
                sessionContext = sessionRoutes.context(for: engineAttachmentIdentity)
                if let region, contextRegion != region {
                    contextRegion = region
                    host = nil
                    profilesJSON = nil
                }
                invalidateCapabilities()
            }
            return true
        }
        if let region, contextRegion != region {
            contextRegion = region
            host = nil
            profilesJSON = nil
            invalidateCapabilities()
        }
        guard next != sessionContext else { return true }
        sessionContext = next
        invalidateCapabilities()
        return true
    }

    var routeContext: AudioProviderContext? {
        sessionContext.map { AudioProviderContext(profileId: $0.profileId) }
    }

    func sessionContextIfOwned(ownerID: String) -> IOSAudioSessionContext? {
        guard sessionContextOwnerID == ownerID else { return nil }
        return sessionContext
    }

    func sessionContext(for owner: IOSAudioOwner?) -> IOSAudioSessionContext? {
        sessionRoutes.context(for: owner)
    }

    /// An admitted realtime start must stay bound to the engine and route
    /// that supplied the user's action, even after another session is shown.
    func ownsSessionRoute(_ owner: IOSAudioOwner, ownerID: String, engine: MobileEngineHandle) -> Bool {
        guard case let .attached(attachment, _) = owner,
              sessionRoutes.ownerID(for: attachment) == ownerID,
              sessionEngines[attachment]?.value === engine else { return false }
        return sessionRoutes.context(for: owner) != nil
    }

    var routeCapabilities: [AudioProviderCapability] { capabilities.values.map(\.availableRoute) }

    func profileID(for binding: AudioCloudBinding) -> String? {
        switch binding.binding {
        case "follow_session": sessionContext?.profileId
        case "explicit_profile": binding.profileId
        default: nil
        }
    }

    private func profileID(for binding: AudioCloudBinding, owner: IOSAudioOwner?) -> String? {
        guard binding.binding == "follow_session" else { return profileID(for: binding) }
        return sessionRoutes.context(for: owner)?.profileId
    }

    // Automatic never reuses a profile or model left over from a previous manual selection.
    static func binding(for kind: AudioProviderKind, configuration: AudioConfigurationV4) -> AudioCloudBinding {
        switch kind {
        case .recognition:
            configuration.recognition.source == .automatic ? AudioCloudBinding() : configuration.recognition.cloud
        case .speech:
            configuration.speech.source == .automatic ? AudioCloudBinding() : configuration.speech.cloud
        }
    }

    func refresh(snapshot: AudioConfigurationSnapshot) async {
        let bindings = [Self.binding(for: .recognition, configuration: snapshot.configuration),
                        Self.binding(for: .speech, configuration: snapshot.configuration), snapshot.configuration.conversation.cloud]
        if bindings.contains(where: { $0.binding == "explicit_profile" }) {
            // Refresh repository identity before allocating this request epoch.
            // A broken explicit preview must not block the engine-bound route.
            _ = try? obtainHost()
        }
        guard snapshot.revision >= observedRevision else { return }
        observedRevision = snapshot.revision
        if latestConfigurationRevision != snapshot.revision {
            capabilities.removeAll()
            capabilityErrors.removeAll()
            realtimeCapability = nil
        }
        latestConfiguration = snapshot
        refreshEpoch &+= 1
        let epoch = refreshEpoch
        let version = generation
        // Each operation publishes its own result without waiting for a sibling
        // credential check. Revisions still fence late responses after a switch.
        async let input: Void = refreshOperation(.recognition, snapshot: snapshot, epoch: epoch, version: version)
        async let output: Void = refreshOperation(.speech, snapshot: snapshot, epoch: epoch, version: version)
        async let live: Void = refreshRealtime(snapshot: snapshot, epoch: epoch, version: version)
        _ = await (input, output, live)
    }

    /// Look up an explicit Bot speech selection without publishing it as the app's current route.
    func speechCatalog(for snapshot: AudioConfigurationSnapshot) async throws -> IOSAudioCloudCapability {
        let binding = snapshot.configuration.speech.cloud
        guard snapshot.configuration.speech.source == .provider, binding.binding == "explicit_profile",
              let profile = binding.profileId, !profile.isEmpty else { throw AudioServiceFailure.unavailable }
        let host = try obtainHost(binding: binding)
        let route = try route(for: binding, owner: nil, revision: snapshot.revision)
        let revision = ProviderRepository.shared.syncRevision
        let request = try requestJSON(binding: binding, kind: "speech", operationID: UUID().uuidString.lowercased(),
                                      snapshot: snapshot, timeoutBudgetMs: 5_000)
        let response = try await preview(host: host, request: request, route: route)
        guard revision == ProviderRepository.shared.syncRevision else { throw CancellationError() }
        return try Self.parseCapability(response, kind: .speech, profileID: profile, request: request)
    }

    private func refreshOperation(_ kind: AudioProviderKind, snapshot: AudioConfigurationSnapshot, epoch: UInt64, version: UInt64) async {
        let binding = Self.binding(for: kind, configuration: snapshot.configuration)
        let profileID = profileID(for: binding)
        do {
            let request = try requestJSON(binding: binding, kind: kind.rawValue, operationID: UUID().uuidString.lowercased(), snapshot: snapshot)
            let host = try obtainHost(binding: binding)
            let response = try await host.capabilities(requestJson: request)
            guard version == generation, epoch == refreshEpoch, latestConfigurationRevision == snapshot.revision else { return }
            capabilities[kind] = try Self.parseCapability(response, kind: kind, profileID: profileID, request: request)
            capabilityErrors.removeValue(forKey: kind)
        } catch {
            guard version == generation, epoch == refreshEpoch, latestConfigurationRevision == snapshot.revision else { return }
            capabilities.removeValue(forKey: kind)
            capabilityErrors[kind] = error.localizedDescription
        }
        IOSAudioService.shared.publishCapabilitySnapshot()
    }

    private func refreshRealtime(snapshot: AudioConfigurationSnapshot, epoch: UInt64, version: UInt64) async {
        do {
            let request = try requestJSON(binding: snapshot.configuration.conversation.cloud, kind: "realtime", operationID: UUID().uuidString.lowercased(), snapshot: snapshot, voice: snapshot.configuration.conversation.voice?.id)
            let host = try obtainHost(binding: snapshot.configuration.conversation.cloud)
            let response = try Self.object(try await host.capabilities(requestJson: request), request: request)
            guard version == generation, epoch == refreshEpoch, latestConfigurationRevision == snapshot.revision else { return }
            realtimeCapability = Self.parseRealtimeCapability(response)
        } catch {
            guard version == generation, epoch == refreshEpoch, latestConfigurationRevision == snapshot.revision else { return }
            realtimeCapability = IOSRealtimeCapability(supportsTruncation: false, supported: false, readiness: "unavailable", reason: error.localizedDescription, modelID: nil, models: [], voices: [])
        }
        IOSAudioService.shared.publishCapabilitySnapshot()
    }

    private func route(for binding: AudioCloudBinding, owner: IOSAudioOwner?, revision: UInt64) throws -> Route {
        let routeOwner = binding.binding == "follow_session" ? owner : nil
        try validateOwner(routeOwner, binding: binding)
        let route = Route(owner: routeOwner, version: sessionRoutes.version(for: routeOwner),
                          context: sessionRoutes.context(for: routeOwner), revision: revision,
                          credential: account(for: binding, owner: owner)?.key)
        try checkRoute(route, checkQuota: true)
        return route
    }

    func checkRoute(_ route: Route, checkQuota: Bool = false) throws {
        try Task.checkCancellation()
        guard route.revision >= observedRevision else { throw CancellationError() }
        if let grant = route.sharing {
            guard grant.owner == FirebaseAccount.shared.user?.uid,
                  grant.revocation == SafetyConsent.shared.revocation,
                  grant.providerRevision == ProviderRepository.shared.syncRevision,
                  grant.region == (contextRegion ?? hostRegion) else { throw CancellationError() }
        }
        if let context = route.context, !acceptsScope(context.accountScope, profile: context.profileId) {
            throw CancellationError()
        }
        if let credential = route.credential {
            let snapshot = accounts()
            guard credential.store == snapshot.storeScope,
                  snapshot.accounts.contains(where: credential.matches) else { throw CancellationError() }
            if checkQuota, exhausted(credential) {
                throw AudioServiceFailure.nativeFailure(AudioAccountIssue.quota.message)
            }
        }
        guard let owner = route.owner else { return }
        guard case let .attached(attachment, _) = owner, sessionEngines[attachment]?.value != nil,
              route.version != nil, sessionRoutes.version(for: owner) == route.version,
              sessionRoutes.context(for: owner) == route.context else { throw CancellationError() }
    }

    /// Check rejected previews too. A stale native error must not be shown for a new account.
    private func preview(host: any IOSAudioProviderHostDriving, request: String, route: Route) async throws -> String {
        try checkRoute(route)
        do {
            let response = try await host.capabilities(requestJson: request)
            try checkRoute(route, checkQuota: true)
            return response
        } catch {
            try checkRoute(route)
            throw error
        }
    }

    private func requestAudioSharing(_ sharing: AISharingRoute) async -> Bool {
        #if DEBUG
        if let sharingDecisionForTesting { return sharingDecisionForTesting(sharing) }
        #endif
        return await SafetyConsent.shared.request(sharing)
    }

    private func authorizeAudio(_ route: Route, kind: String, profile: String, model: String?,
                                provider: String, revision: Int) async throws -> Route {
        guard revision == ProviderRepository.shared.syncRevision else { throw CancellationError() }
        let account = route.credential.flatMap { credential in accounts().accounts.first(where: credential.matches) }
        let binding = account?.executionBindingId ?? profile
        let profiles = ProviderRepository.shared.makeLaunchSnapshot().profiles.filter {
            $0.id == binding || binding.hasPrefix($0.id + ":") || $0.id == profile
        }
        let endpoints = profiles.flatMap { [$0.baseURL] + $0.connections.map(\.baseURL) }
        let region = contextRegion ?? hostRegion
        let identity = [account?.accountId ?? "", String(account?.identityGeneration ?? 0),
                        route.explicitScope ?? route.context?.accountScope ?? ""]
        let sharing = AISharingRoute(audioKind: kind, profile: binding, model: model,
                                     provider: account?.providerId ?? provider, endpoints: endpoints,
                                     region: region ?? "", account: AISharingRoute.hash(identity))
        guard await requestAudioSharing(sharing) else { throw CancellationError() }
        var approved = route
        approved.sharing = SharingApproval(owner: FirebaseAccount.shared.user?.uid, revocation: SafetyConsent.shared.revocation,
                                           providerRevision: revision, region: region)
        try checkRoute(approved, checkQuota: true)
        return approved
    }

    func pinRealtime(snapshot: AudioConfigurationSnapshot, owner: IOSAudioOwner) async throws -> (host: IosAudioProviderHost, requestJSON: String, route: Route) {
        guard ["turn_based", "interruptible"].contains(snapshot.configuration.conversation.interaction) else {
            throw AudioServiceFailure.nativeFailure("Interruptible realtime capture is unavailable. Select turn-based conversation.")
        }
        let binding = snapshot.configuration.conversation.cloud
        var route = try route(for: binding, owner: owner, revision: snapshot.revision)
        let routeOwner = route.owner
        let capturedContext = route.context
        guard let profileID = profileID(for: binding, owner: routeOwner), !profileID.isEmpty else { throw AudioServiceFailure.unavailable }
        let providerRevision = ProviderRepository.shared.syncRevision
        let transport = try obtainHost(binding: binding, owner: routeOwner)
        guard let adapter = transport as? IOSAudioProviderHost else { throw AudioServiceFailure.unsupported }
        let request = try requestJSON(binding: binding, kind: "realtime", operationID: UUID().uuidString.lowercased(), snapshot: snapshot, voice: snapshot.configuration.conversation.voice?.id, sessionContext: capturedContext)
        let response = try await preview(host: transport, request: request, route: route)
        var object = try Self.object(response, request: request)
        let capability = Self.parseRealtimeCapability(object)
        let capabilityProvider = object["providerId"] as? String ?? ""
        let modelID = binding.modelId ?? capability.modelID
        if let issue = capability.accountIssue { throw AudioServiceFailure.nativeFailure(issue.message) }
        guard capability.supported, capability.readiness == "ready", capability.models.contains(modelID) else {
            throw AudioServiceFailure.nativeFailure(capability.reason ?? "Native realtime audio is unavailable for this profile.")
        }
        if let voice = snapshot.configuration.conversation.voice {
            guard voice.source == .provider, voice.profileId == profileID, voice.modelId == modelID,
                  capability.voices.contains(voice.id) else { throw AudioServiceFailure.voiceMissing }
        }
        object = try Self.object(request)
        var cloud = object["cloud"] as? [String: Any] ?? [:]
        cloud["modelId"] = modelID as Any? ?? NSNull()
        object["cloud"] = cloud
        if binding.binding == "explicit_profile", profileID.hasPrefix("account.") {
            guard let scope = capability.accountScope else { throw AudioServiceFailure.unavailable }
            object["expectedAccountScope"] = scope
            route.explicitScope = scope
        }
        route = try await authorizeAudio(route, kind: "realtime", profile: profileID, model: modelID,
                                         provider: capabilityProvider, revision: providerRevision)
        return (adapter.host, String(decoding: try JSONSerialization.data(withJSONObject: object, options: .sortedKeys), as: UTF8.self), route)
    }

    private static func parseRealtimeCapability(_ object: [String: Any]) -> IOSRealtimeCapability {
        let values = object["models"] as? [[String: Any]] ?? []
        let modelID = object["modelId"] as? String
        let selected = values.first { $0["id"] as? String == modelID }
        let voices = (selected?["voices"] as? [[String: Any]])?.compactMap { $0["id"] as? String } ?? []
        return IOSRealtimeCapability(supportsTruncation: (object["capabilities"] as? [String: Any])?["audioTruncation"] as? Bool ?? false, supported: object["supported"] as? Bool ?? false, readiness: object["readiness"] as? String ?? "unavailable", reason: object["reason"] as? String, modelID: modelID, models: values.map { $0["id"] as? String }, voices: voices,
            accountIssue: (object["accountIssue"] as? String).map { AudioAccountIssue.code($0) ?? .unavailable },
            accountScope: object["accountScope"] as? String)
    }

    /// Only a preflight can choose local fallback. A pinned operation is never replayed.
    func pinIfSelected(
        kind: AudioProviderKind, snapshot: AudioConfigurationSnapshot,
        voice: String? = nil, owner: IOSAudioOwner?, request: IOSAudioOperationRequest? = nil
    ) async throws -> PinnedOperation? {
        let source = kind == .recognition ? snapshot.configuration.recognition.source : snapshot.configuration.speech.source
        guard request?.routePolicy != .hostConfiguredLocalOnly else { return nil }
        guard source == .provider || source == .automatic else { return nil }
        if source == .automatic {
            guard sessionRoutes.context(for: owner) != nil else { return nil }
            if kind == .speech && (voice != nil || snapshot.configuration.speech.voice != nil) { return nil }
        }
        do {
            let operation = try await pin(
                kind: kind, snapshot: snapshot, voice: voice, owner: owner,
                operationID: request?.identity.id, maximumBytes: request?.maxPayloadBytes,
                timeoutBudgetMs: request?.timeoutBudgetMs
            )
            try Task.checkCancellation()
            return operation
        } catch let failure as AudioServiceFailure where source == .automatic {
            try Task.checkCancellation()
            switch failure {
            case .nativeFailure(let message) where AudioAccountIssue.displayedIssue(message) == .quota:
                throw failure
            case .unsupported, .unavailable, .nativeFailure, .modelMissing: return nil
            default: throw failure
            }
        }
    }

    func pin(kind: AudioProviderKind, snapshot: AudioConfigurationSnapshot, voice: String? = nil, owner: IOSAudioOwner? = nil, operationID: String? = nil, maximumBytes: UInt64? = nil, timeoutBudgetMs: UInt64? = nil) async throws -> PinnedOperation {
        let binding = Self.binding(for: kind, configuration: snapshot.configuration)
        var route = try route(for: binding, owner: owner, revision: snapshot.revision)
        let providerRevision = ProviderRepository.shared.syncRevision
        let host = try obtainHost(binding: binding, owner: owner)
        guard let profile = profileID(for: binding, owner: owner), !profile.isEmpty else {
            throw AudioServiceFailure.nativeFailure("Choose a provider profile or open a session before using cloud audio.")
        }
        let id = operationID ?? UUID().uuidString.lowercased()
        let capturedContext = route.context
        let request = try requestJSON(
            binding: binding, kind: kind.rawValue, operationID: id, snapshot: snapshot,
            voice: voice, maximumBytes: maximumBytes, timeoutBudgetMs: timeoutBudgetMs,
            sessionContext: capturedContext
        )
        let response = try await preview(host: host, request: request, route: route)
        let capability = try Self.parseCapability(response, kind: kind, profileID: profile, request: request)
        guard capability.route.supported, capability.route.profileId == profile else { throw AudioServiceFailure.unsupported }
        if let issue = capability.accountIssue { throw AudioServiceFailure.nativeFailure(issue.message) }
        guard capability.route.readiness == "ready" else {
            throw AudioServiceFailure.nativeFailure(capability.reason ?? "The selected audio profile is unavailable. Check its credentials and connection.")
        }
        let model = binding.modelId ?? capability.route.defaultModelId
        guard capability.route.modelIds.contains(model) else { throw AudioServiceFailure.unsupported }
        if kind == .speech, let selected = snapshot.configuration.speech.voice {
            guard selected.source == .provider, selected.profileId == profile, selected.modelId == model,
                  capability.voices.contains(selected.id) else { throw AudioServiceFailure.voiceMissing }
        }
        var pinnedRequest = try Self.object(request)
        var cloud = pinnedRequest["cloud"] as? [String: Any] ?? [:]
        // Catalog defaults are materialized once, before capture or synthesis.
        cloud["modelId"] = model as Any? ?? NSNull()
        pinnedRequest["cloud"] = cloud
        if binding.binding == "explicit_profile", profile.hasPrefix("account.") {
            guard let scope = capability.accountScope else { throw AudioServiceFailure.unavailable }
            pinnedRequest["expectedAccountScope"] = scope
            route.explicitScope = scope
        }
        route = try await authorizeAudio(route, kind: kind.rawValue, profile: profile, model: model,
                                         provider: capability.route.providerId, revision: providerRevision)
        let pinnedJSON = String(decoding: try JSONSerialization.data(withJSONObject: pinnedRequest, options: .sortedKeys), as: UTF8.self)
        return PinnedOperation(id: id, host: host, requestJSON: pinnedJSON, profileID: profile, modelID: model, maxDurationSeconds: capability.maxDurationSeconds, owner: owner, route: route)
    }

    func transcribe(
        _ operation: PinnedOperation,
        recording: IOSAudioRecording,
        cancellationManagedExternally: Bool = false
    ) async throws -> IOSCloudTranscript {
        if cancellationManagedExternally {
            return try await transcribeBody(operation, recording: recording)
        }
        return try await withTaskCancellationHandler {
            try await transcribeBody(operation, recording: recording)
        } onCancel: {
            Task { @MainActor in try? await operation.host.cancel(operationId: operation.id) }
        }
    }

    /// Usage belongs to the credential that actually handled a call. Even if the user
    /// changed accounts meanwhile, keep the numeric ledger but never bind or deliver.
    private func response(
        for operation: PinnedOperation,
        send: () async throws -> String
    ) async throws -> ([String: Any], IOSAudioSessionContext?) {
        guard let route = operation.route, route.sharing != nil else { throw CancellationError() }
        try checkRoute(route, checkQuota: true)
        let payload: String
        do {
            payload = try await send()
        } catch {
            try checkRoute(route)
            throw error
        }
        let object: [String: Any]
        do {
            object = try Self.object(payload, request: operation.requestJSON)
        } catch {
            try checkRoute(route)
            throw error
        }
        recordUsage(object, operation: operation)
        try checkRoute(route)
        let usage = object["usageContext"] as? [String: Any]
        if let operationID = usage?["operationId"] as? String, operationID != operation.id {
            throw CancellationError()
        }
        if let scope = usage?["accountScope"] as? String,
           !acceptsScope(scope, profile: usage?["profileId"] as? String) ||
            (route.explicitScope != nil && route.explicitScope != scope) {
            throw CancellationError()
        }
        let selected = bindSelectedAccount(object, owner: route.owner, requestJSON: operation.requestJSON)
        if route.context != nil, usage != nil, selected == nil { throw CancellationError() }
        return (object, selected)
    }

    private func transcribeBody(
        _ operation: PinnedOperation,
        recording: IOSAudioRecording
    ) async throws -> IOSCloudTranscript {
        let (object, _) = try await response(for: operation) {
            try await operation.host.transcribe(requestJson: operation.requestJSON, audio: recording.audioBytes, mimeType: recording.mimeType)
        }
        guard let text = object["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw AudioServiceFailure.noSpeech
        }
        let confidence = (object["confidence"] as? NSNumber)?.floatValue
        return IOSCloudTranscript(text: text, language: object["language"] as? String,
            confidence: confidence.flatMap { $0.isFinite && (0 ... 1).contains($0) ? $0 : nil })
    }

    func synthesize(
        _ operation: PinnedOperation,
        text: String,
        maximumBytes: UInt64,
        cancellationManagedExternally: Bool = false
    ) async throws -> AudioPcmOutput {
        if cancellationManagedExternally {
            return try await synthesizeBody(operation, text: text, maximumBytes: maximumBytes).audio
        }
        return try await synthesizeSegment(operation, text: text, maximumBytes: maximumBytes).audio
    }

    /// Keep the admitted host, owner, voice and policy. Once the first response
    /// resolves a pool, later segments must match that exact account generation.
    func speechSegment(_ cloud: PinnedOperation, previous: IOSAudioSessionContext?, first: Bool) throws
        -> (operation: PinnedOperation, followsSession: Bool) {
        var operation = cloud
        var request = try Self.object(cloud.requestJSON)
        let followsSession = (request["cloud"] as? [String: Any])?["binding"] as? String == "follow_session"
        if followsSession {
            guard var session = request["session"] as? [String: Any],
                  let current = sessionRoutes.context(for: cloud.owner),
                  current.sessionId == session["sessionId"] as? String,
                  let scope = current.accountScope, !scope.isEmpty else { throw CancellationError() }
            if first {
                guard current.profileId == session["profileId"] as? String,
                      scope == session["accountScope"] as? String else { throw CancellationError() }
            } else {
                guard current == previous, scope != "unbound" else { throw CancellationError() }
                session["profileId"] = current.profileId
                session["accountScope"] = scope
                request["session"] = session
                operation.profileID = current.profileId
                operation.route?.context = current
                if operation.route?.credential == nil {
                    operation.route?.credential = account(for: AudioCloudBinding(), owner: cloud.owner)?.key
                }
            }
        }
        operation.id = UUID().uuidString.lowercased()
        request["operationId"] = operation.id
        operation.requestJSON = String(decoding: try JSONSerialization.data(withJSONObject: request, options: .sortedKeys), as: UTF8.self)
        return (operation, followsSession)
    }

    func synthesizeSegment(_ operation: PinnedOperation, text: String, maximumBytes: UInt64) async throws
        -> (audio: AudioPcmOutput, selected: IOSAudioSessionContext?) {
        return try await withTaskCancellationHandler {
            try await synthesizeBody(operation, text: text, maximumBytes: maximumBytes)
        } onCancel: {
            Task { @MainActor in try? await operation.host.cancel(operationId: operation.id) }
        }
    }

    private func synthesizeBody(
        _ operation: PinnedOperation,
        text: String,
        maximumBytes: UInt64
    ) async throws -> (audio: AudioPcmOutput, selected: IOSAudioSessionContext?) {
        let (object, selected) = try await response(for: operation) {
            try await operation.host.synthesize(requestJson: operation.requestJSON, text: text)
        }
        guard let base64 = object["pcmBase64"] as? String,
              UInt64(base64.utf8.count) <= (maximumBytes + 2) / 3 * 4,
              let pcm = Data(base64Encoded: base64),
              let rate = object["sampleRateHz"] as? NSNumber else {
            throw AudioServiceFailure.nativeFailure("The provider returned an invalid audio payload.")
        }
        try IOSPcmPlayback.validatePCM(pcm: pcm, sampleRateHz: rate.uint32Value, maximumBytes: maximumBytes)
        return (AudioPcmOutput(pcm: pcm, sampleRateHz: rate.uint32Value), selected)
    }

    func validateOwner(_ owner: IOSAudioOwner?, binding: AudioCloudBinding) throws {
        guard binding.binding == "follow_session" else { return }
        guard let owner,
              case let .attached(attachmentIdentity, _) = owner,
              let context = sessionRoutes.context(for: owner),
              let engine = sessionEngines[attachmentIdentity]?.value else {
            throw AudioServiceFailure.nativeFailure("This audio owner has no matching trusted session route. Choose an explicit provider profile.")
        }
        guard Self.matchesTrustedFollowSessionOwner(
            owner: owner,
            context: context,
            engineAttachmentIdentity: attachmentIdentity,
            engineIsAttached: sessionEngines[attachmentIdentity]?.value === engine
        ) else {
            throw AudioServiceFailure.nativeFailure("This audio owner has no matching trusted session route. Choose an explicit provider profile.")
        }
    }

    /// Turn only a host-returned route binding for the same session into the
    /// provider's trusted engine pin. Incoming operation DTO owner fields are
    /// intentionally not accepted by this function.
    static func trustedAttachmentIdentity(
        routeSessionID: String?,
        ownerSessionID: String,
        attachmentHostID: String?,
        attachmentGeneration: UInt64?
    ) -> IOSMediaAttachmentIdentity? {
        guard routeSessionID == ownerSessionID,
              let attachmentHostID,
              let attachmentGeneration else { return nil }
        return IOSMediaAttachmentIdentity(
            hostID: attachmentHostID,
            generation: attachmentGeneration
        )
    }

    static func matchesTrustedFollowSessionOwner(
        owner: IOSAudioOwner?,
        context: IOSAudioSessionContext?,
        engineAttachmentIdentity: IOSMediaAttachmentIdentity?,
        engineIsAttached: Bool
    ) -> Bool {
        guard engineIsAttached,
              let owner,
              case let .attached(ownerAttachment, logicalOwner) = owner,
              case let .session(sessionID) = logicalOwner,
              let context,
              let accountScope = context.accountScope,
              !accountScope.isEmpty,
              let engineAttachmentIdentity,
              context.engineAttachmentIdentity == engineAttachmentIdentity else { return false }
        return ownerAttachment == engineAttachmentIdentity && context.sessionId == sessionID
    }

    /// Realtime reports selection at the top level. One-shot operations report
    /// it alongside usage, even when there is no token count to record.
    @discardableResult
    func bindSelectedAccount(_ response: [String: Any], owner: IOSAudioOwner?, requestJSON: String) -> IOSAudioSessionContext? {
        let ready = response["type"] as? String == "session_ready"
        guard let context = ready ? response : response["usageContext"] as? [String: Any],
              let profile = context["profileId"] as? String, !profile.isEmpty,
              let scope = context["accountScope"] as? String, !scope.isEmpty, scope != "unbound",
              let request = try? Self.object(requestJSON),
              (request["cloud"] as? [String: Any])?["binding"] as? String == "follow_session",
              let session = request["session"] as? [String: Any],
              let expectedProfile = session["profileId"] as? String,
              let expectedScope = session["accountScope"] as? String,
              let current = sessionRoutes.context(for: owner),
              session["sessionId"] as? String == current.sessionId,
              current.profileId == expectedProfile, current.accountScope == expectedScope else { return nil }
        if let supplied = response["sessionId"] as? String, supplied != current.sessionId { return nil }
        guard acceptsScope(scope, profile: profile) else { return nil }
        if expectedScope != "unbound" {
            return current.profileId == profile && current.accountScope == scope ? current : nil
        }
        if let requested = response["requestedProfileId"] as? String, requested != expectedProfile { return nil }
        sessionRoutes.bindSelected(owner: owner, expectedProfileID: expectedProfile, profileID: profile, accountScope: scope)
        guard let selected = sessionRoutes.context(for: owner),
              selected.profileId == profile, selected.accountScope == scope else { return nil }
        if selectedSessionAttachmentIdentity == selected.engineAttachmentIdentity {
            sessionContext = selected
            // Invalidate the pool's outstanding previews immediately. Recheck
            // only the active selection, never a background engine's route.
            let snapshot = latestConfiguration
            invalidateCapabilities()
            let version = generation
            if let snapshot {
                Task { @MainActor [weak self] in
                    guard let self, self.generation == version, self.latestConfiguration == nil else { return }
                    await self.refresh(snapshot: snapshot)
                }
            }
        }
        return selected
    }

    private func recordUsage(_ response: [String: Any], operation: PinnedOperation) {
        guard let raw = response["usage"] as? [String: Any],
              let context = response["usageContext"] as? [String: Any],
              let profile = context["profileId"] as? String, !profile.isEmpty,
              let scope = context["accountScope"] as? String, !scope.isEmpty, scope != "unbound" else { return }
        appendUsage(raw, operationID: operation.id, profileID: profile, accountScope: scope,
            modelID: (context["modelId"] as? String).flatMap { $0.isEmpty ? nil : $0 })
    }

    func recordRealtimeUsage(_ json: String) {
        guard let data = json.data(using: .utf8), data.count <= 1_500_000,
              let event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], event["type"] as? String == "usage",
              let context = event["usageContext"] as? [String: Any],
              let operationID = context["operationId"] as? String, !operationID.isEmpty,
              let profileID = context["profileId"] as? String, !profileID.isEmpty,
              let accountScope = context["accountScope"] as? String, !accountScope.isEmpty else { return }
        var usage: [String: Any] = [:]
        for key in ["inputTokens", "outputTokens", "totalTokens", "native"] { if let value = event[key] { usage[key] = value } }
        let turnID = event["turnId"].flatMap { value -> String? in
            if let text = value as? String { return text }
            return (value as? NSNumber)?.stringValue
        }
        appendUsage(usage, operationID: operationID, profileID: profileID, accountScope: accountScope, modelID: context["modelId"] as? String, turnID: turnID)
    }

    private func appendUsage(_ raw: [String: Any], operationID: String, profileID: String, accountScope: String, modelID: String?, turnID: String? = nil) {
        func numericOnly(_ value: Any, depth: Int = 0) -> Any? {
            guard depth <= 4 else { return nil }
            if let number = value as? NSNumber { return number.doubleValue.isFinite ? number : nil }
            guard let object = value as? [String: Any], object.count <= 64 else { return nil }
            let clean = object.reduce(into: [String: Any]()) { result, entry in
                guard entry.key.utf8.count <= 64, !entry.key.lowercased().contains("text") else { return }
                if let value = numericOnly(entry.value, depth: depth + 1) { result[entry.key] = value }
            }
            return clean.isEmpty ? nil : clean
        }
        guard let clean = numericOnly(raw), let data = try? JSONSerialization.data(withJSONObject: clean, options: .sortedKeys), data.count <= 16 * 1_024 else { return }
        var record = IOSAudioUsageRecord(operationID: operationID, profileID: profileID, accountScope: accountScope,
            modelID: modelID, usageJSON: String(decoding: data, as: UTF8.self))
        record.turnID = turnID
        usageRecords.removeAll { $0.operationID == operationID && $0.turnID == turnID }
        usageRecords.append(record)
        if usageRecords.count > 128 { usageRecords.removeFirst(usageRecords.count - 128) }
    }

    private func obtainHost(
        binding: AudioCloudBinding? = nil,
        owner: IOSAudioOwner? = nil
    ) throws -> any IOSAudioProviderHostDriving {
        if binding?.binding == "follow_session" {
            let routeOwner = owner ?? selectedFollowSessionOwner()
            guard let routeOwner,
                  case let .attached(engineAttachmentIdentity, _) = routeOwner,
                  let sessionEngine = sessionEngines[engineAttachmentIdentity]?.value,
                  let context = sessionRoutes.context(for: routeOwner),
                  context.engineAttachmentIdentity == engineAttachmentIdentity,
                  let accountScope = context.accountScope, !accountScope.isEmpty else {
                throw AudioServiceFailure.nativeFailure("Open a session before using its cloud audio profile.")
            }
            return sessionHostBuilder(sessionEngine)
        }
        let snapshot = ProviderRepository.shared.makeLaunchSnapshot()
        let configuredRegion = contextRegion ?? (DesktopSettingsRepository.shared.effective["providerRegion"] as? String)
        let region = configuredRegion == "china_mainland" ? "china_mainland" : "international"
        if profilesJSON != snapshot.providerProfilesJSON || hostRegion != region {
            hostRegion = region
            host = nil
            profilesJSON = snapshot.providerProfilesJSON
            invalidateCapabilities()
        }
        if let host { return host }
        guard let hostBuilder else { throw AudioServiceFailure.nativeFailure("The cloud audio host is unavailable in this build.") }
        let built = try hostBuilder(snapshot.providerProfilesJSON, region)
        host = built
        return built
    }

    private func invalidateCapabilities() {
        generation &+= 1
        refreshEpoch &+= 1
        latestConfiguration = nil
        capabilities.removeAll()
        capabilityErrors.removeAll()
        realtimeCapability = nil
    }

    func selectedFollowSessionOwner() -> IOSAudioOwner? {
        guard let selectedSessionAttachmentIdentity,
              let context = sessionRoutes.context(for: selectedSessionAttachmentIdentity) else { return nil }
        return .attached(
            attachment: selectedSessionAttachmentIdentity,
            logicalOwner: .session(sessionID: context.sessionId)
        )
    }

    private func selectLatestSessionRoute(ownerID: String) {
        selectedSessionAttachmentIdentity = sessionRoutes.latestAttachment(ownerID: ownerID)
        sessionContext = selectedSessionAttachmentIdentity.flatMap { sessionRoutes.context(for: $0) }
    }

    private func requestJSON(
        binding: AudioCloudBinding,
        kind: String,
        operationID: String,
        snapshot: AudioConfigurationSnapshot,
        voice: String? = nil,
        maximumBytes: UInt64? = nil,
        timeoutBudgetMs: UInt64? = nil,
        sessionContext requestedSessionContext: IOSAudioSessionContext? = nil
    ) throws -> String {
        var object: [String: Any] = [
            "operationId": operationID,
            "kind": kind,
            "cloud": ["binding": binding.binding, "profileId": binding.profileId as Any? ?? NSNull(), "modelId": binding.modelId as Any? ?? NSNull(), "workspaceId": binding.workspaceId as Any? ?? NSNull()],
            "language": resolveAudioLanguageForNativeDevice(configured: snapshot.configuration.language),
            "timeoutMs": min(timeoutBudgetMs ?? 120_000, 120_000),
            "maxPayloadBytes": maximumBytes ?? IOSAudioService.shared.maximumPayloadBytes ?? maxAudioPayloadBytes(),
        ]
        let routeContext = binding.binding == "follow_session"
            ? (requestedSessionContext ?? sessionContext)
            : nil
        if let context = routeContext, let accountScope = context.accountScope, !accountScope.isEmpty {
            object["session"] = ["sessionId": context.sessionId, "profileId": context.profileId, "accountScope": accountScope]
        }
        if kind == "speech" { object["rate"] = snapshot.configuration.rate }
        if kind == "realtime" { object["interaction"] = snapshot.configuration.conversation.interaction }
        if let voice { object["voice"] = voice }
        let data = try JSONSerialization.data(withJSONObject: object, options: .sortedKeys)
        return String(decoding: data, as: UTF8.self)
    }

    static func realtimeFailure(_ json: String, request: String) -> AudioServiceFailure {
        do { _ = try object(json, request: request) }
        catch let error as AudioServiceFailure { return error }
        catch { return .unavailable }
        return .unavailable
    }

    private static func object(_ json: String, request: String? = nil) throws -> [String: Any] {
        guard let data = json.data(using: .utf8), let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AudioServiceFailure.nativeFailure("The audio host returned an invalid response.")
        }
        if let value = object["error"], !(value is NSNull), !(value is [String: Any]) {
            throw AudioServiceFailure.nativeFailure("The audio host returned an invalid response.")
        }
        if let error = object["error"] as? [String: Any] {
            let kind = error["kind"] as? String
            if kind != "cancelled", kind != "timeout",
               let issue = AudioAccountIssue.failure(error, selected: AudioAccountIssue.selectedAccount(in: request)) {
                throw AudioServiceFailure.nativeFailure(issue.message)
            }
            switch kind {
            case "unsupported": throw AudioServiceFailure.unsupported
            case "cancelled": throw AudioServiceFailure.cancelled
            case "timeout": throw AudioServiceFailure.timeout
            case "busy": throw AudioServiceFailure.busy
            case "invalid_request": throw AudioServiceFailure.invalidRequest
            default: break
            }
            throw AudioServiceFailure.nativeFailure("The audio provider failed.")
        }
        return object
    }

    static func parseCapability(_ json: String, kind: AudioProviderKind, profileID: String?, request: String? = nil) throws -> IOSAudioCloudCapability {
        let object = try object(json, request: request)
        let modelValues = (object["models"] as? [[String: Any]]) ?? []
        let models = modelValues.map { $0["id"] as? String }
        let selectedModelID = object["modelId"] as? String
        let selectedModels = modelValues.filter { ($0["id"] as? String) == selectedModelID }
        let voices = selectedModels.flatMap { model -> [String] in
            return (model["voices"] as? [[String: Any]])?.compactMap { $0["id"] as? String } ?? []
        }
        return IOSAudioCloudCapability(
            maxDurationSeconds: object["maxDurationSeconds"] as? UInt32,
            route: AudioProviderCapability(
                profileId: object["profileId"] as? String ?? profileID ?? "",
                providerId: object["providerId"] as? String ?? "",
                kind: kind,
                supported: object["supported"] as? Bool ?? false,
                readiness: object["readiness"] as? String ?? "unavailable",
                defaultModelId: object["modelId"] as? String,
                modelIds: models
            ),
            voices: voices,
            reason: object["reason"] as? String,
            accountIssue: (object["accountIssue"] as? String).map { AudioAccountIssue.code($0) ?? .unavailable },
            accountScope: object["accountScope"] as? String
        )
    }
}
