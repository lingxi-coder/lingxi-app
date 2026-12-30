import Foundation
import Observation

enum ProviderConfigurationStatus: Equatable {
    case readFailed, loading, unconfigured, configured, disabled, storageUnavailable, temporarilyUnavailable, needsAuthentication, unverified

    var label: String {
        switch self {
        case .readFailed: String(localized: "provider_accounts_status_read_failed")
        case .loading: String(localized: "provider_accounts_loading_status")
        case .unconfigured: String(localized: "settings_provider_unconfigured")
        case .configured: String(localized: "settings_provider_status_configured")
        case .disabled: String(localized: "provider_account_disabled")
        case .storageUnavailable: String(localized: "provider_account_storage_unavailable")
        case .temporarilyUnavailable: String(localized: "provider_account_temporarily_unavailable")
        case .needsAuthentication: String(localized: "provider_account_needs_auth")
        case .unverified: String(localized: "provider_account_status_unverified")
        }
    }
}

/// A Host-owned identity. Connections describe endpoints; accounts describe
/// independent credentials and retain their identity when priority changes.
struct ProviderAccount: Codable, Equatable, Identifiable {
    let accountId: String
    let providerId: String
    let displayName: String
    let authKind: String
    let executionBindingId: String
    let enabled: Bool
    var additionalOpenaiModels: Bool?
    let userPriority: UInt32
    let configRevision: UInt64
    let identityGeneration: UInt64
    // Decode the scope only. Credential slot names never belong in a picker.
    struct CredentialScope: Codable, Equatable { let storeScope: String }
    let credentialRef: CredentialScope
    var id: String { accountId }
}

struct AccountLimitReport: Decodable {
    struct Window: Decodable {
        let usedPercent: Double
        let durationMins: Int?
        let resetsAt: Double?
        var valid: Bool {
            (0...100).contains(usedPercent) && (resetsAt.map { $0 > Date.now.timeIntervalSince1970 * 1000 } ?? true)
        }
    }
    let shortWindow: Window?
    let week: Window?
    let status: String?
    var hours: Window? {
        guard let shortWindow, let minutes = shortWindow.durationMins, (1..<1440).contains(minutes), shortWindow.valid else { return nil }
        return shortWindow
    }
    var weekly: Window? { week?.valid == true ? week : nil }

    func refreshDelay(now: Double) -> Double {
        let next = [shortWindow?.resetsAt, week?.resetsAt].compactMap { $0 }.filter { $0 > now }.min()
        return next.map { min(60, max(1, ($0 - now) / 1000)) } ?? 60
    }
}

struct ProviderAccountHealth: Codable, Equatable {
    let accountId: String
    let identityGeneration: UInt64
    let status: String
    let reason: String?
    let cooldownUntilMs: UInt64?
    let healthRevision: UInt64

    var blocksLimits: Bool {
        status == "disabled" || status == "storage_unavailable" ||
            ["credential_missing", "credential_commit_pending", "credential_update_pending", "account_inactive", "inactive"].contains(reason ?? "")
    }

    var displayStatus: String {
        switch status {
        case "ready": return String(localized: "provider_account_ready")
        case "needs_auth": return String(localized: "provider_account_needs_auth")
        case "cooling_down": return String(localized: "provider_account_cooldown")
        case "quota_exhausted": return String(localized: "provider_account_quota")
        case "storage_unavailable": return String(localized: "provider_account_storage_unavailable")
        case "disabled": return String(localized: "provider_account_disabled")
        default: return String(localized: "provider_account_status_unverified")
        }
    }

    var displayReason: String? {
        switch reason {
        case "inactive", "account_inactive": return String(localized: "provider_account_inactive")
        case "rate_limited": return String(localized: "provider_account_rate_limited")
        case "auth_expired", "token_expired": return String(localized: "provider_account_auth_invalid")
        case "invalid_api_key": return String(localized: "provider_account_key_invalid")
        default: return nil
        }
    }
}

struct ProviderAccountModelEntitlement: Codable, Equatable, Identifiable {
    let accountId: String
    let identityGeneration: UInt64
    let modelId: String
    let status: String
    let observedAtMs: UInt64
    let retryAtMs: UInt64?
    let reason: String?
    var id: String { "\(accountId)/\(identityGeneration)/\(modelId)" }
    var displayStatus: String {
        switch status {
        case "confirmed": String(localized: "provider_account_model_confirmed")
        case "forbidden": String(localized: "provider_account_model_forbidden")
        default: String(localized: "provider_account_model_unverified")
        }
    }
}

struct ProviderAccountModelAvailability: Codable, Equatable {
    let providerId: String
    let executionBindingId: String
    let modelId: String
    let eligibleAccountIds: [String]
    let confirmedAccountIds: [String]
    let unverifiedAccountIds: [String]
    let forbiddenAccountIds: [String]
}

struct ProviderAccountScopedHealth: Codable, Equatable, Identifiable {
    let accountId: String
    let identityGeneration: UInt64
    let scopeKind: String
    let scopeId: String
    let unavailableUntilMs: UInt64?
    let reason: String
    var id: String { "\(accountId)|\(identityGeneration)|\(scopeKind)|\(scopeId)" }
}

struct ProviderAccountSnapshot: Codable, Equatable {
    let storeScope: String
    let configRevision: UInt64
    let accounts: [ProviderAccount]
    let health: [ProviderAccountHealth]
    var providerPolicies: [String: ProviderAccountPolicy]? = nil
    var modelEntitlements: [ProviderAccountModelEntitlement] = []
    var modelAvailability: [ProviderAccountModelAvailability] = []
    var scopedHealth: [ProviderAccountScopedHealth] = []

    static let empty = Self(storeScope: "", configRevision: 0, accounts: [], health: [])
}

struct ProviderAccountPolicy: Codable, Equatable {
    let allowSubscriptionToMetered: Bool
}

private struct ProviderAccountRoutingObservation: Decodable {
    struct Failure: Decodable { let accountId: String }
    let status: String
    let selectedAccountId: String?
    let identityGeneration: UInt64?
    let failedAccounts: [Failure]
}

private struct PendingProviderAccountSelection {
    let accountID: String
    let identityGeneration: UInt64
    // A selection carried from a previously verified snapshot must still
    // belong to that provider when the replacement snapshot arrives.
    let providerID: String?
}

struct ProviderAccountCommand: Encodable {
    let action: String
    var operationId: UInt64?
    var expectedRevision: UInt64 = 0
    var providerId: String?
    var accountId: String?
    var displayName: String?
    var executionBindingId: String?
    var authKind: String?
    var accountIds: [String]?
    var enabled: Bool?
    var flowId: String?
    var allowSubscriptionToMetered: Bool?

    func encoded() throws -> String {
        String(decoding: try JSONEncoder().encode(self), as: UTF8.self)
    }
}

struct ProviderAccountDeviceFlow: Identifiable, Equatable {
    let id: String
    let accountId: String
    let userCode: String
    let verificationURL: URL
    let expiresAt: Date
}

private struct ProviderAccountDeviceGrant: Decodable {
    let mode: String
    let flowId: String
    let accountId: String
    let userCode: String
    let verificationURL: String
    let intervalSeconds: UInt64
    let expiresInSeconds: UInt64
    enum CodingKeys: String, CodingKey {
        case mode
        case flowId = "flow_id", accountId = "account_id", userCode = "user_code"
        case verificationURL = "verification_url", intervalSeconds = "interval_seconds", expiresInSeconds = "expires_in_seconds"
    }
}

private struct ProviderAccountDevicePoll: Decodable {
    let status: String
    let retryAfterSeconds: UInt64
    let snapshot: ProviderAccountSnapshot?
    enum CodingKeys: String, CodingKey { case status, snapshot; case retryAfterSeconds = "retry_after_seconds" }
}

enum ProviderAccountError: LocalizedError {
    case unavailable
    case operationInProgress
    case invalidResponse
    case authorizationExpired

    var errorDescription: String? {
        switch self {
        case .unavailable: return String(localized: "provider_account_error_unavailable")
        case .operationInProgress: return String(localized: "provider_account_error_busy")
        case .authorizationExpired: return String(localized: "provider_account_error_code_expired")
        case .invalidResponse: return String(localized: "provider_account_error_invalid_response")
        }
    }
}

@MainActor
@Observable
final class ProviderAccountRepository {
    typealias SnapshotLoader = () async throws -> String
    typealias CommandHandler = (String, String?) async throws -> String
    static let shared = ProviderAccountRepository()

    private(set) var snapshot = ProviderAccountSnapshot.empty
    private(set) var busy = false
    private(set) var snapshotReadFailed = false
    private(set) var errorMessage: String?
    private(set) var oauthSupported = true
    private var loader: SnapshotLoader?
    private var commandHandler: CommandHandler?
    private(set) var limitsLoader: ((String, ProviderAccount) async throws -> String)?
    private(set) var deviceFlow: ProviderAccountDeviceFlow?
    private var devicePollTask: Task<Void, Never>?
    private var cancelDeviceGrant: (() -> Void)?
    private let devicePollDelay: (UInt64) async throws -> Void
    private let recoveryDelay: (UInt64) async throws -> Void
    private let nowMilliseconds: () -> UInt64
    private var recoveryTask: Task<Void, Never>?
    private var recoveryRevision: UInt64 = 0
    private var foreground = true

    init(devicePollDelay: @escaping (UInt64) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
         nowMilliseconds: @escaping () -> UInt64 = { UInt64(max(0, Date().timeIntervalSince1970 * 1000)) },
         recoveryDelay: @escaping (UInt64) async throws -> Void = { try await Task.sleep(for: .milliseconds($0)) }) {
        self.devicePollDelay = devicePollDelay
        self.nowMilliseconds = nowMilliseconds
        self.recoveryDelay = recoveryDelay
    }

    private(set) var generation: UInt64 = 0
    private var readRevision: UInt64 = 0
    @ObservationIgnored private var catalogRead: (revision: UInt64, task: Task<Bool, Never>)?
    private var lastSelections: [String: (accountID: String, identityGeneration: UInt64)] = [:]
    private var localStoreID: String?
    private var pendingSelectionScope: String?
    private var pendingSelections: [PendingProviderAccountSelection] = []

    var available: Bool { loader != nil && commandHandler != nil }

    func configure(load: SnapshotLoader?, command: CommandHandler?, oauthSupported: Bool = true,
                   localStoreID: String? = nil,
                   limits: ((String, ProviderAccount) async throws -> String)? = nil) {
        cancelDeviceOAuth()
        cancelRecoveryRefresh()
        let sameLocalStore = localStoreID.map { !$0.isEmpty && $0 == self.localStoreID } ?? false
        if sameLocalStore {
            if !snapshot.storeScope.isEmpty {
                pendingSelectionScope = snapshot.storeScope
                pendingSelections = lastSelections.map { provider, selection in
                    PendingProviderAccountSelection(accountID: selection.accountID,
                        identityGeneration: selection.identityGeneration, providerID: provider)
                }
            }
        } else {
            pendingSelectionScope = nil
            pendingSelections = []
        }
        generation &+= 1
        catalogRead?.task.cancel()
        catalogRead = nil
        readRevision &+= 1
        loader = load
        commandHandler = command
        limitsLoader = oauthSupported ? limits : nil
        self.oauthSupported = oauthSupported
        self.localStoreID = localStoreID.flatMap { $0.isEmpty ? nil : $0 }
        snapshot = .empty
        snapshotReadFailed = false
        busy = false
        errorMessage = nil
        lastSelections = [:]
    }

    func setForeground(_ active: Bool) {
        guard foreground != active else { return }
        foreground = active
        cancelRecoveryRefresh()
        if active { Task { await refresh() } }
    }

    private func cancelRecoveryRefresh() {
        recoveryTask?.cancel()
        recoveryTask = nil
        recoveryRevision &+= 1
    }

    /// Refresh Host metadata at its next known recovery deadline. This never
    /// probes a provider or decides whether an account/model is eligible.
    private func scheduleRecoveryRefresh() {
        cancelRecoveryRefresh()
        guard foreground, loader != nil else { return }
        let now = nowMilliseconds()
        let identities = Dictionary(uniqueKeysWithValues: snapshot.accounts.filter(\.enabled).map { ($0.accountId, $0.identityGeneration) })
        let deadlines = snapshot.health.filter { identities[$0.accountId] == $0.identityGeneration }.compactMap(\.cooldownUntilMs)
            + snapshot.modelEntitlements.filter { identities[$0.accountId] == $0.identityGeneration }.compactMap(\.retryAtMs)
            + snapshot.scopedHealth.filter { identities[$0.accountId] == $0.identityGeneration }.compactMap(\.unavailableUntilMs)
        let milliseconds: UInt64
        if let deadline = deadlines.filter({ $0 > now }).min() {
            // Bound waits across remote clock skew without probing a provider.
            milliseconds = min(deadline - now, 30_000)
        } else if !identities.isEmpty,
                  snapshot.modelAvailability.allSatisfy({ $0.eligibleAccountIds.isEmpty })
                    || (deadlines.contains(where: { $0 <= now }) && snapshot.modelAvailability.contains(where: { $0.eligibleAccountIds.isEmpty })) {
            // A snapshot may arrive after its TTL, or a remote clock may differ.
            // Bound metadata retries while blocked; never spin on an expired timestamp.
            milliseconds = 30_000
        } else { return }
        let binding = generation
        let revision = recoveryRevision
        let delay = recoveryDelay
        recoveryTask = Task { [weak self] in
            do { try await delay(milliseconds) } catch { return }
            guard !Task.isCancelled, let self, self.foreground,
                  self.generation == binding, self.recoveryRevision == revision else { return }
            await self.refresh()
        }
    }

    func accounts(providerId: String) -> [ProviderAccount] {
        snapshot.accounts.filter { $0.providerId == providerId }.sorted {
            $0.userPriority == $1.userPriority ? $0.accountId < $1.accountId : $0.userPriority < $1.userPriority
        }
    }

    func configurationDescription(executionBindingId: String) -> String {
        let providerId = snapshot.modelAvailability.first { $0.executionBindingId == executionBindingId }?.providerId
            ?? snapshot.accounts.first { $0.executionBindingId == executionBindingId }?.providerId
            ?? executionBindingId
        return configurationDescription(providerId: providerId)
    }

    func configurationDescription(providerId: String) -> String {
        let summary = configurationSummary(providerId: providerId)
        return [summary.status.label, summary.count].compactMap { $0 }.joined(separator: " · ")
    }

    func configurationSummary(providerId: String) -> (status: ProviderConfigurationStatus, count: String?) {
        if snapshotReadFailed { return (.readFailed, nil) }
        if snapshot.storeScope.isEmpty { return (.loading, nil) }
        let logicalID = providerId == "openai-chatgpt" ? "openai" : providerId
        let rows = accounts(providerId: logicalID)
        if rows.isEmpty { return (.unconfigured, nil) }
        let enabled = rows.filter(\.enabled)
        let statuses = enabled.compactMap { health(for: $0)?.status }
        let status: ProviderConfigurationStatus
        if enabled.isEmpty { status = .disabled }
        else if statuses.contains("ready") { status = .configured }
        else if statuses.contains("storage_unavailable") { status = .storageUnavailable }
        else if statuses.contains("cooling_down") || statuses.contains("quota_exhausted") { status = .temporarilyUnavailable }
        else if statuses.contains("needs_auth") { status = .needsAuthentication }
        else { status = .unverified }
        return (status, "\(enabled.count)/\(rows.count)")
    }

    func health(for account: ProviderAccount) -> ProviderAccountHealth? {
        snapshot.health.filter {
            $0.accountId == account.accountId && $0.identityGeneration == account.identityGeneration
        }.max { $0.healthRevision < $1.healthRevision }
    }

    func wasLastUsed(_ account: ProviderAccount) -> Bool {
        guard !snapshot.storeScope.isEmpty,
              snapshot.accounts.contains(where: { $0.accountId == account.accountId
                  && $0.providerId == account.providerId && $0.identityGeneration == account.identityGeneration }),
              let selection = lastSelections[account.providerId] else { return false }
        return selection.accountID == account.accountId && selection.identityGeneration == account.identityGeneration
    }

    /// Execution Host evidence only. UI never predicts or selects an account.
    func recordRouting(_ json: String) {
        guard let event = try? JSONDecoder().decode(ProviderAccountRoutingObservation.self, from: Data(json.utf8)) else { return }
        if let id = event.selectedAccountId, let identity = event.identityGeneration {
            if !snapshot.storeScope.isEmpty,
               let account = snapshot.accounts.first(where: { $0.accountId == id && $0.identityGeneration == identity }) {
                lastSelections[account.providerId] = (id, identity)
            } else if snapshot.storeScope.isEmpty, localStoreID != nil {
                // The new gateway has not refreshed yet. Keep only identities;
                // the next authoritative snapshot decides whether they exist.
                pendingSelections.removeAll { $0.accountID == id && $0.identityGeneration == identity }
                pendingSelections.append(PendingProviderAccountSelection(accountID: id,
                    identityGeneration: identity, providerID: nil))
                if pendingSelections.count > 256 { pendingSelections.removeFirst() }
            }
        }
        if event.status == "all_unavailable" || !event.failedAccounts.isEmpty {
            Task { await refresh() }
        }
    }

    @discardableResult
    func refreshAfterCatalogPublication() -> Task<Bool, Never> {
        let binding = generation
        // Fence the previous catalog immediately, before the task can yield.
        readRevision &+= 1
        let read = readRevision
        let task = Task { [weak self] in
            guard let self else { return false }
            defer { if self.catalogRead?.revision == read { self.catalogRead = nil } }
            guard self.foreground, self.generation == binding, self.readRevision == read else { return false }
            return await self.readSnapshot(binding: binding, read: read)
        }
        catalogRead = (read, task)
        return task
    }

    func waitForCatalogRead() async {
        if let catalogRead, catalogRead.revision == readRevision { _ = await catalogRead.task.value }
    }

    @discardableResult
    func refresh() async -> Bool {
        if let catalogRead, catalogRead.revision == readRevision { return await catalogRead.task.value }
        readRevision &+= 1
        return await readSnapshot(binding: generation, read: readRevision)
    }

    private func readSnapshot(binding: UInt64, read: UInt64) async -> Bool {
        guard let loader else { return false }
        do {
            let json = try await loader()
            guard binding == generation, read == readRevision, !Task.isCancelled else { return false }
            let result = try Self.decode(json)
            accept(result)
            snapshotReadFailed = false
            errorMessage = nil
            return true
        } catch {
            guard binding == generation, read == readRevision, !Task.isCancelled else { return false }
            snapshotReadFailed = true
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Secrets cross a separate FFI argument and never enter account JSON or
    /// native preferences. The Rust authority owns Keychain slots and fencing.
    @discardableResult
    func perform(_ command: ProviderAccountCommand, credential: String? = nil) async -> Bool {
        if command.action == "begin_oauth" {
            guard oauthSupported else { errorMessage = ProviderAccountError.unavailable.localizedDescription; return false }
            guard deviceFlow == nil else { errorMessage = ProviderAccountError.operationInProgress.localizedDescription; return false }
        }
        guard !busy else { errorMessage = ProviderAccountError.operationInProgress.localizedDescription; return false }
        guard let commandHandler else { errorMessage = ProviderAccountError.unavailable.localizedDescription; return false }
        let binding = generation
        readRevision &+= 1
        busy = true
        errorMessage = nil
        defer { if binding == generation { busy = false } }
        var request = command
        request.expectedRevision = snapshot.configRevision
        // Remote Desktop parses JSON in JavaScript before dispatching to Rust.
        request.operationId = UInt64.random(in: 1...9_007_199_254_740_991)
        do {
            let response = try await commandHandler(request.encoded(), credential)
            guard binding == generation, !Task.isCancelled else {
                if request.action == "begin_oauth", let grant = try? JSONDecoder().decode(ProviderAccountDeviceGrant.self, from: Data(response.utf8)) {
                    let cancel = ProviderAccountCommand(action: "cancel_oauth", expectedRevision: request.expectedRevision,
                        accountId: grant.accountId, flowId: grant.flowId)
                    _ = try? await commandHandler(cancel.encoded(), nil)
                }
                return false
            }
            if request.action == "begin_oauth" {
                try startDeviceOAuth(response, request: request, handler: commandHandler, binding: binding)
                return true
            }
            let result = try Self.decode(response)
            readRevision &+= 1
            accept(result)
            if request.action == "reorder" {
                // A complete reply needs no second read. Never let a delayed
                // fallback supersede an intervening edit or manual refresh.
                let committedRead = readRevision
                if result.accounts.contains(where: { health(for: $0) == nil }) {
                    Task {
                        guard binding == generation, readRevision == committedRead, !busy else { return }
                        await refresh()
                    }
                }
                return true
            }
            // Metadata mutation responses may omit derived presence/health.
            // Re-read the Host rather than inferring authentication from add.
            await refresh()
            guard binding == generation else { return false }
            return true
        } catch {
            guard binding == generation else { return false }
            // A revision conflict must refresh the authoritative set before
            // another edit. Never retry a mutation against a new revision.
            await refresh()
            guard binding == generation else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    func cancelDeviceOAuth() {
        devicePollTask?.cancel()
        devicePollTask = nil
        let cancel = cancelDeviceGrant
        cancelDeviceGrant = nil
        deviceFlow = nil
        cancel?()
    }

    private func startDeviceOAuth(_ response: String, request: ProviderAccountCommand,
                                  handler: @escaping CommandHandler, binding: UInt64) throws {
        let grant = try JSONDecoder().decode(ProviderAccountDeviceGrant.self, from: Data(response.utf8))
        guard grant.mode == "device_code", grant.accountId == request.accountId,
              !grant.flowId.isEmpty, !grant.userCode.isEmpty,
              let url = URL(string: grant.verificationURL), url.scheme == "https", url.host != nil,
              (1...60).contains(grant.intervalSeconds), (1...3600).contains(grant.expiresInSeconds) else {
            throw ProviderAccountError.invalidResponse
        }
        let flow = ProviderAccountDeviceFlow(id: grant.flowId, accountId: grant.accountId,
            userCode: grant.userCode, verificationURL: url,
            expiresAt: Date().addingTimeInterval(Double(grant.expiresInSeconds)))
        deviceFlow = flow
        cancelDeviceGrant = {
            Task {
                let cancel = ProviderAccountCommand(action: "cancel_oauth", expectedRevision: request.expectedRevision,
                    accountId: flow.accountId, flowId: flow.id)
                _ = try? await handler(cancel.encoded(), nil)
            }
        }
        devicePollTask = Task { @MainActor [weak self] in
            guard let self else { return }
            var delay = grant.intervalSeconds
            do {
                while !Task.isCancelled {
                    try await self.devicePollDelay(delay)
                    try Task.checkCancellation()
                    guard self.generation == binding, self.deviceFlow?.id == flow.id else { return }
                    guard Date() < flow.expiresAt else { throw ProviderAccountError.authorizationExpired }
                    let command = ProviderAccountCommand(action: "poll_oauth", expectedRevision: request.expectedRevision,
                        accountId: flow.accountId, flowId: flow.id)
                    let raw = try await handler(command.encoded(), nil)
                    try Task.checkCancellation()
                    guard self.generation == binding, self.deviceFlow?.id == flow.id else { return }
                    let result = try JSONDecoder().decode(ProviderAccountDevicePoll.self, from: Data(raw.utf8))
                    if result.status == "completed", let snapshot = result.snapshot {
                        self.readRevision &+= 1
                        self.accept(snapshot)
                        self.deviceFlow = nil
                        self.cancelDeviceGrant = nil
                        self.devicePollTask = nil
                        await self.refresh()
                        return
                    }
                    guard result.status == "pending", (1...60).contains(result.retryAfterSeconds) else {
                        throw ProviderAccountError.invalidResponse
                    }
                    delay = result.retryAfterSeconds
                }
            } catch is CancellationError {
            } catch {
                guard self.generation == binding, self.deviceFlow?.id == flow.id else { return }
                self.cancelDeviceOAuth()
                self.errorMessage = error.localizedDescription
            }
        }
    }

    func scopedHealth(for account: ProviderAccount) -> [ProviderAccountScopedHealth] {
        snapshot.scopedHealth.filter {
            $0.accountId == account.accountId && $0.identityGeneration == account.identityGeneration
        }.sorted { $0.id < $1.id }
    }

    func modelEntitlements(for account: ProviderAccount) -> [ProviderAccountModelEntitlement] {
        snapshot.modelEntitlements.filter {
            $0.accountId == account.accountId && $0.identityGeneration == account.identityGeneration
        }.sorted { $0.modelId.localizedStandardCompare($1.modelId) == .orderedAscending }
    }

    func modelAvailability(bindingId: String, modelId: String) -> ProviderAccountModelAvailability? {
        snapshot.modelAvailability.first { $0.executionBindingId == bindingId && $0.modelId == modelId }
    }

    func modelIsAvailable(reference: String, canonicalModelId: String? = nil) -> Bool {
        let parts = reference.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        guard !snapshot.storeScope.isEmpty, parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else { return false }
        return modelAvailability(bindingId: parts[0], modelId: canonicalModelId ?? parts[1])?.eligibleAccountIds.isEmpty == false
    }

    func modelAccessDescription(bindingId: String, modelId: String) -> String {
        guard let row = modelAvailability(bindingId: bindingId, modelId: modelId) else {
            return String(localized: "provider_account_status_unverified")
        }
        if row.eligibleAccountIds.isEmpty && row.confirmedAccountIds.isEmpty
            && row.unverifiedAccountIds.isEmpty && row.forbiddenAccountIds.isEmpty {
            return String(localized: "provider_account_model_no_eligible")
        }
        let groups = [(row.confirmedAccountIds, String(localized: "provider_account_model_confirmed")),
            (row.unverifiedAccountIds, String(localized: "provider_account_model_unverified")),
            (row.forbiddenAccountIds, String(localized: "provider_account_model_forbidden"))]
        let labels = groups.flatMap { ids, status in
            ids.compactMap { id -> String? in
                guard let account = snapshot.accounts.first(where: { $0.accountId == id }) else { return nil }
                return "\(account.displayName): \(status)"
            }
        }
        return labels.isEmpty ? String(localized: "provider_account_model_unverified") : labels.joined(separator: " · ")
    }

    private func accept(_ result: ProviderAccountSnapshot) {
        guard snapshot.storeScope != result.storeScope || result.configRevision >= snapshot.configRevision else { return }
        if result.storeScope.isEmpty {
            let verifiedScope = snapshot.storeScope.isEmpty ? pendingSelectionScope : snapshot.storeScope
            lastSelections = [:]
            pendingSelections = []
            pendingSelectionScope = verifiedScope
        } else {
            if !snapshot.storeScope.isEmpty && snapshot.storeScope != result.storeScope {
                lastSelections = [:]
            } else {
                lastSelections = lastSelections.filter { provider, selection in
                    result.accounts.contains { $0.providerId == provider && $0.accountId == selection.accountID
                        && $0.identityGeneration == selection.identityGeneration }
                }
            }
            if pendingSelectionScope == nil || pendingSelectionScope == result.storeScope {
                for selection in pendingSelections {
                    guard let account = result.accounts.first(where: {
                        $0.accountId == selection.accountID && $0.identityGeneration == selection.identityGeneration
                            && (selection.providerID == nil || $0.providerId == selection.providerID)
                    }) else { continue }
                    lastSelections[account.providerId] = (selection.accountID, selection.identityGeneration)
                }
            }
            pendingSelections = []
            pendingSelectionScope = nil
        }
        snapshot = result
        scheduleRecoveryRefresh()
    }

    private static func decode(_ json: String) throws -> ProviderAccountSnapshot {
        try JSONDecoder().decode(ProviderAccountSnapshot.self, from: Data(json.utf8))
    }
}

/// The engine persists this projection per session. Do not put it into the
/// global provider policy, preferences or credential store.
struct SessionAccountSelection: Codable, Equatable {
    struct Identity: Codable, Hashable {
        let accountId: String
        let identityGeneration: UInt64

        init(_ account: ProviderAccount) {
            accountId = account.accountId
            identityGeneration = account.identityGeneration
        }
    }
    let storeScope: String
    let providerId: String
    let executionBindingId: String
    let pinned: Identity?
    let order: [Identity]

    enum CodingKeys: CodingKey { case storeScope, providerId, executionBindingId, pinned, order }

    func encode(to encoder: Encoder) throws {
        var result = encoder.container(keyedBy: CodingKeys.self)
        try result.encode(storeScope, forKey: .storeScope)
        try result.encode(providerId, forKey: .providerId)
        try result.encode(executionBindingId, forKey: .executionBindingId)
        try result.encode(pinned, forKey: .pinned)
        try result.encode(order, forKey: .order)
    }
}

extension SessionAccountSelection {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        storeScope = try fields.decode(String.self, forKey: .storeScope)
        providerId = try fields.decode(String.self, forKey: .providerId)
        executionBindingId = try fields.decode(String.self, forKey: .executionBindingId)
        pinned = try fields.decode(Identity?.self, forKey: .pinned)
        order = try fields.decode([Identity].self, forKey: .order)
        guard !storeScope.isEmpty, !providerId.isEmpty, !executionBindingId.isEmpty,
              pinned != nil || !order.isEmpty, order.count <= 64,
              pinned?.accountId.isEmpty != true, order.allSatisfy({ !$0.accountId.isEmpty }),
              Set(order.map(\.accountId)).count == order.count else {
            throw ProviderAccountError.invalidResponse
        }
    }
}

struct SessionAccountRequest: Encodable, Equatable {
    let action = "set_session_account"
    let expectedRevision: UInt64
    let storeScope: String
    let expectedModel: String
    let targetModel: String
    let selection: SessionAccountSelection?
    let confirmMetered: Bool

    enum CodingKeys: CodingKey {
        case action, expectedRevision, storeScope, expectedModel, targetModel, selection, confirmMetered
    }

    func encode(to encoder: Encoder) throws {
        var result = encoder.container(keyedBy: CodingKeys.self)
        try result.encode(action, forKey: .action)
        try result.encode(expectedRevision, forKey: .expectedRevision)
        try result.encode(storeScope, forKey: .storeScope)
        try result.encode(expectedModel, forKey: .expectedModel)
        try result.encode(targetModel, forKey: .targetModel)
        try result.encode(selection, forKey: .selection) // Explicit null clears a pin and the session order.
        try result.encode(confirmMetered, forKey: .confirmMetered)
    }
}

/// A model row is usable by an account only on that account's own binding.
/// In particular, a subscription's API-key fallback is not a subscription.
struct SessionAccountDirectory {
    typealias Identity = SessionAccountSelection.Identity
    enum Action: Equatable {
        case automatic
        case pin(Identity, String)
        case prefer(Identity)
    }
    struct Row: Identifiable {
        let account: ProviderAccount
        let label: String
        let models: [String]
        var id: Identity { Identity(account) }
        var subscription: Bool { account.executionBindingId == "openai-chatgpt" && account.authKind == "oauth" }
    }

    let current: String
    let storeScope: String
    let revision: UInt64
    let rows: [Row]
    let selection: SessionAccountSelection?

    static func binding(_ model: String) -> String {
        guard let slash = model.firstIndex(of: "/"), slash != model.startIndex, model.index(after: slash) < model.endIndex else { return "" }
        let profile = String(model[..<slash])
        return profile == "builtin" ? "anthropic" : profile
    }

    init(current: String, snapshot: ProviderAccountSnapshot, selection: SessionAccountSelection?,
         visible: Set<String>, defaults: [String: String] = [:]) {
        self.current = current
        storeScope = snapshot.storeScope
        revision = snapshot.configRevision
        let active = Self.binding(current)
        let wire = String(current.drop(while: { $0 != "/" }).dropFirst())
        let accounts = snapshot.accounts.filter {
            $0.enabled && !$0.accountId.isEmpty && !$0.executionBindingId.isEmpty &&
                !$0.providerId.isEmpty && !snapshot.storeScope.isEmpty && $0.credentialRef.storeScope == snapshot.storeScope
        }.sorted {
            $0.userPriority == $1.userPriority ? $0.accountId < $1.accountId : $0.userPriority < $1.userPriority
        }
        let entries = accounts.compactMap { account -> Row? in
            let binding = account.executionBindingId
            guard accounts.filter({ $0.accountId == account.accountId }).count == 1 else { return nil }
            var seen = Set<String>()
            var models = snapshot.modelAvailability.compactMap { model -> String? in
                guard model.executionBindingId == binding, model.providerId == account.providerId,
                      !model.modelId.isEmpty, model.eligibleAccountIds.contains(account.accountId),
                      !model.forbiddenAccountIds.contains(account.accountId), seen.insert(model.modelId).inserted else { return nil }
                if binding == active, model.modelId == wire { return current }
                let reference = binding + "/" + model.modelId
                return visible.contains(reference) ? reference : nil
            }
            guard !models.isEmpty else { return nil }
            let preferred = [wire, defaults[binding]].compactMap { $0 }.map { binding + "/" + $0 }
            if let first = ([current] + preferred).first(where: { models.contains($0) }),
               let index = models.firstIndex(of: first) { models.insert(models.remove(at: index), at: 0) }
            let peers = accounts.filter { $0.executionBindingId == binding && $0.displayName == account.displayName }
            let name = account.displayName.isEmpty ? binding : account.displayName
            let label = peers.count > 1 ? name + " (\((peers.firstIndex(of: account) ?? 0) + 1))" : name
            return Row(account: account, label: label, models: models)
        }
        let choice = selection.flatMap { choice -> SessionAccountSelection? in
            guard choice.storeScope == snapshot.storeScope, choice.executionBindingId == active else { return nil }
            return choice
        }
        self.selection = choice
        let order = choice?.order ?? []
        let provider = accounts.first { $0.executionBindingId == active }?.providerId ?? active
        rows = entries.sorted { left, right in
            let a = left.account.providerId == provider, b = right.account.providerId == provider
            if a != b { return a }
            if left.subscription != right.subscription { return left.subscription }
            return (order.firstIndex(of: left.id) ?? order.count) < (order.firstIndex(of: right.id) ?? order.count)
        }
    }

    var pinned: Row? {
        rows.first { $0.id == selection?.pinned && $0.account.providerId == selection?.providerId && $0.models.contains(current) }
    }

    var subscriptions: [Row] { rows.filter { $0.subscription && $0.models.contains(current) } }

    func request(_ action: Action, confirmed: Bool = false) throws -> SessionAccountRequest {
        guard !storeScope.isEmpty, !Self.binding(current).isEmpty else { throw ProviderAccountError.invalidResponse }
        let target: String
        let next: SessionAccountSelection?
        var metered = false
        switch action {
        case .automatic:
            target = current
            next = nil
        case let .pin(id, model):
            guard let row = rows.first(where: { $0.id == id }), row.models.contains(model) else {
                throw ProviderAccountError.unavailable
            }
            metered = row.account.authKind == "api_key"
            guard !metered || confirmed else { throw ProviderAccountError.unavailable }
            target = model
            let order = (selection?.order ?? []).filter { item in
                rows.contains { $0.subscription && $0.id == item && $0.account.executionBindingId == row.account.executionBindingId }
            }
            next = .init(storeScope: storeScope, providerId: row.account.providerId,
                         executionBindingId: row.account.executionBindingId, pinned: id, order: order)
        case .prefer(let id):
            let peers = subscriptions
            guard let row = peers.first(where: { $0.id == id }), peers.count > 1, peers.count <= 64 else {
                throw ProviderAccountError.unavailable
            }
            target = current
            next = .init(storeScope: storeScope, providerId: row.account.providerId,
                         executionBindingId: row.account.executionBindingId, pinned: nil,
                         order: [id] + peers.map(\.id).filter { $0 != id })
        }
        return SessionAccountRequest(expectedRevision: revision, storeScope: storeScope, expectedModel: current,
                                     targetModel: target, selection: next, confirmMetered: metered)
    }
}
