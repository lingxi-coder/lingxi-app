import CryptoKit
import Foundation

private final class SessionScopeRegistryObservation: @unchecked Sendable {
    private let lock = NSLock()
    private var wasPresent: Bool

    init(wasPresent: Bool) { self.wasPresent = wasPresent }

    func observed(_ isPresent: Bool) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if isPresent { wasPresent = true }
        return wasPresent
    }
}

private final class DraftAccountNamespace: @unchecked Sendable {
    private let lock = NSLock()
    private var suffix = ""
    private var revision: UInt64 = 0

    var currentRevision: UInt64 { lock.withLock { revision } }

    func use(_ uid: String?) {
        let value = uid.map {
            "." + SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined()
        } ?? ""
        lock.withLock {
            guard suffix != value else { return }
            suffix = value
            revision &+= 1
        }
    }

    func key(_ name: String) -> String { lock.withLock { name + suffix } }
}

/// Persists user-editable conversation state under an explicit conversation
/// scope. The global scope is a real scope of its own; it never shares keys
/// with a managed project, so switching workspaces cannot leak
/// drafts or sessions.
struct ProjectScopedPreferences {
    private let defaults: UserDefaults
    private let scopeRegistryObservation: SessionScopeRegistryObservation
    private let draftAccount = DraftAccountNamespace()
    private static let workspacePinnedAtKey = "conversation.workspace.pinned-at"
    private static let sessionPinnedAtKey = "conversation.session.pinned-at"
    private static let sessionOrdersKey = "conversation.session.orders"
    private static let cronResultsSeenAtKey = "conversation.cron.results-seen-at"
    private static let lastModeKey = "conversation.spaces.last-mode"
    private static let currentModeKey = "conversation.spaces.current-mode"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.scopeRegistryObservation = SessionScopeRegistryObservation(
            wasPresent: defaults.object(forKey: "conversation.spaces.session-scopes") != nil)
    }

    /// UI tests use simulated session identifiers and must never persist them
    /// in the user's ordinary conversation preferences.
    static func forRuntime(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        appDefaults: UserDefaults = .standard,
        uiTestSuiteName: String = "\(Bundle.main.bundleIdentifier ?? "com.lingxi.code").ui-testing"
    ) -> ProjectScopedPreferences {
        #if DEBUG
        if environment["LINGXI_UI_TESTING"] == "1" {
            guard let defaults = UserDefaults(suiteName: uiTestSuiteName) else {
                preconditionFailure("Unable to create isolated UI test preferences")
            }
            return ProjectScopedPreferences(defaults: defaults)
        }
        #endif
        return ProjectScopedPreferences(defaults: appDefaults)
    }

    // MARK: scope-keyed accessors

    func lastMode() -> SessionMode {
        defaults.string(forKey: Self.lastModeKey).flatMap(SessionMode.init(rawValue:)) ?? .code
    }

    func setLastMode(_ mode: SessionMode) {
        defaults.set(mode.rawValue, forKey: Self.lastModeKey)
    }

    func currentMode() -> SessionMode {
        defaults.string(forKey: Self.currentModeKey).flatMap(SessionMode.init(rawValue:)) ?? lastMode()
    }

    func setCurrentMode(_ mode: SessionMode) {
        defaults.set(mode.rawValue, forKey: Self.currentModeKey)
    }

    func lastScope(mode: SessionMode) -> ConversationScope? {
        defaults.string(forKey: "conversation.spaces.last-scope.\(mode.rawValue)").flatMap(ConversationScope.init(workspaceKey:))
    }

    func setLastScope(_ scope: ConversationScope, mode: SessionMode) {
        guard case .remote = scope else {
            defaults.set(scope.workspaceKey, forKey: "conversation.spaces.last-scope.\(mode.rawValue)")
            return
        }
    }

    func setDraftAccountUID(_ uid: String?) { draftAccount.use(uid) }
    var draftAccountRevision: UInt64 { draftAccount.currentRevision }

    private func storeDraft(_ value: String, at key: String) {
        // Both the text binding and lifecycle observer save the current owner.
        // Canonically equivalent glyphs may carry different UTF-16 offsets.
        if let old = defaults.string(forKey: key), old.utf16.elementsEqual(value.utf16) { return }
        defaults.set(value, forKey: key)
    }

    /// A new conversation uses its mode slot until it receives its own UUID.
    private func draftKey(_ scope: ConversationScope, _ mode: SessionMode, _ ownerSessionID: String) -> String {
        let owner = canonicalSessionID(ownerSessionID)
        if owner.isEmpty { return draftAccount.key(key("draft", scope: scope, mode: mode)) }
        return draftAccount.key(key("session-drafts", scope: scope)) + ".owner." + owner
    }

    func draft(scope: ConversationScope, mode: SessionMode, ownerSessionID: String) -> String {
        defaults.string(forKey: draftKey(scope, mode, ownerSessionID)) ?? ""
    }

    func hasDraft(scope: ConversationScope, mode: SessionMode, ownerSessionID: String) -> Bool {
        defaults.string(forKey: draftKey(scope, mode, ownerSessionID)) != nil
    }

    func setDraft(_ value: String, scope: ConversationScope, mode: SessionMode, ownerSessionID: String) {
        storeDraft(value, at: draftKey(scope, mode, ownerSessionID))
    }

    private func unitsKey(_ scope: ConversationScope, _ mode: SessionMode, _ owner: String) -> String {
        draftAccount.key(key("draft-source-units", scope: scope, mode: mode)) + ".owner." + canonicalSessionID(owner)
    }

    /// Store the original UTF-16 alongside its display draft so a restored
    /// handoff or suggestion does not normalize otherwise unrepresentable units.
    func draftSourceCodeUnits(scope: ConversationScope, mode: SessionMode, ownerSessionID: String) -> [UInt16]? {
        guard let data = defaults.data(forKey: unitsKey(scope, mode, ownerSessionID)),
              !data.isEmpty, let units = try? JSONDecoder().decode([UInt16].self, from: data),
              String(decoding: units, as: UTF16.self).utf16.elementsEqual(
                draft(scope: scope, mode: mode, ownerSessionID: ownerSessionID).utf16)
        else { return nil }
        return units
    }

    func setDraftSourceCodeUnits(_ units: [UInt16]?, scope: ConversationScope,
                                 mode: SessionMode, ownerSessionID: String) {
        let slot = unitsKey(scope, mode, ownerSessionID)
        // Empty data is an explicit clear, distinct from an encoded empty array.
        let data = units.flatMap { try? JSONEncoder().encode($0) } ?? Data()
        guard defaults.data(forKey: slot) != data else { return }
        defaults.set(data, forKey: slot)
    }

    /// Save the outgoing owner before restoring the prior selection.
    func draftForFailedSelection(
        _ value: String,
        scope: ConversationScope,
        mode: SessionMode,
        fromOwner: String,
        toOwner: String
    ) -> String {
        setDraft(value, scope: scope, mode: mode, ownerSessionID: fromOwner)
        return draft(scope: scope, mode: mode, ownerSessionID: toOwner)
    }

    func activeSessionID(scope: ConversationScope, mode: SessionMode) -> String {
        storedActiveSessionID(scope: scope, mode: mode) ?? ""
    }

    func storedActiveSessionID(scope: ConversationScope, mode: SessionMode) -> String? {
        defaults.string(forKey: key("active-session", scope: scope, mode: mode))
    }

    func setActiveSessionID(_ value: String, scope: ConversationScope, mode: SessionMode) {
        defaults.set(value, forKey: key("active-session", scope: scope, mode: mode))
    }

    /// Selecting a history row must not displace the ordinary unsent composer.
    /// Handoffs and explicit workspace copies have their own independent owners.
    private func ordinaryDraftKey(_ scope: ConversationScope, _ mode: SessionMode) -> String {
        draftAccount.key(key("ordinary-draft-owner", scope: scope, mode: mode))
    }

    func rememberOrdinaryDraft(_ id: String, scope: ConversationScope, mode: SessionMode) {
        guard scope == .global || scope.projectID != nil, UUID(uuidString: id) != nil else { return }
        let slot = ordinaryDraftKey(scope, mode)
        let owner = canonicalSessionID(id)
        if defaults.string(forKey: slot) != owner { defaults.set(owner, forKey: slot) }
    }

    func retireOrdinaryDraft(_ id: String, scope: ConversationScope, mode: SessionMode) {
        let slot = ordinaryDraftKey(scope, mode)
        if defaults.string(forKey: slot) == canonicalSessionID(id) { defaults.removeObject(forKey: slot) }
    }

    func permitsOrdinaryDraft(_ row: ProjectSessionSummary, mode: SessionMode) -> Bool {
        let pins = sessionPinnedAt()
        return row.mode == mode && !row.isArchived && row.messageCount == 0 &&
            !row.hasUserTitle && SessionDraftPolicy.isPlaceholder(row.title) &&
            pins[canonicalSessionID(row.sessionId)] == nil && pins[row.sessionId] == nil
    }

    func ordinaryDraft(scope: ConversationScope, mode: SessionMode,
                       sessions: [ProjectSessionSummary]) -> ProjectSessionSummary? {
        guard scope == .global || scope.projectID != nil,
              let id = defaults.string(forKey: ordinaryDraftKey(scope, mode)),
              let row = sessions.first(where: { canonicalSessionID($0.sessionId) == id }),
              permitsOrdinaryDraft(row, mode: mode),
              let path = row.transcriptPath, (path as NSString).isAbsolutePath,
              handoffReference(sessionID: id, scope: scope, mode: mode) == nil else { return nil }
        return row
    }

    func launchSessionID(scope: ConversationScope, mode: SessionMode, sessions: [ProjectSessionSummary]) -> String {
        let selected = ConversationModeRestorePolicy.sessionID(
            mode: mode, scoped: storedActiveSessionID(scope: scope, mode: mode), sessions: sessions)
        let saved = ordinaryDraft(scope: scope, mode: mode, sessions: sessions)
        // Selection is shared with history, but an unsent composer belongs to
        // its account. A different account's selection cannot open that slot.
        if !selected.isEmpty {
            let id = canonicalSessionID(selected)
            guard let row = sessions.first(where: { canonicalSessionID($0.sessionId) == id }),
                  permitsOrdinaryDraft(row, mode: mode), saved?.sessionId != row.sessionId,
                  !hasDraft(scope: scope, mode: mode, ownerSessionID: id),
                  handoffReference(sessionID: id, scope: scope, mode: mode) == nil else { return selected }
        }
        // A pending transfer can still live in the blank slot before it has an ID.
        guard draft(scope: scope, mode: mode, ownerSessionID: "").isEmpty,
              handoffReference(sessionID: "", scope: scope, mode: mode) == nil else { return "" }
        return saved?.sessionId ?? ""
    }

    /// Session scope is immutable even when its cwd later points into another Project.
    func sessionScope(sessionID: String) -> ConversationScope? {
        let id = canonicalSessionID(sessionID)
        guard !id.isEmpty,
              let value = sessionScopeRegistry()?[id]
        else { return nil }
        return ConversationScope(workspaceKey: value)
    }

    var sessionScopeClaims: [String: ConversationScope]? {
        guard let owners = sessionScopeRegistry() else { return nil }
        var claims: [String: ConversationScope] = [:]
        for (id, value) in owners {
            guard let scope = ConversationScope(workspaceKey: value) else { return nil }
            claims[id] = scope
        }
        return claims
    }

    var hasValidSessionScopeRegistry: Bool { sessionScopeClaims != nil }

    var hasObservedScheduledSessionIndex: Bool {
        defaults.bool(forKey: "conversation.spaces.scheduled-index-observed")
    }

    func markScheduledSessionIndexObserved() {
        defaults.set(true, forKey: "conversation.spaces.scheduled-index-observed")
    }

    private func sessionScopeRegistry() -> [String: String]? {
        let key = "conversation.spaces.session-scopes"
        guard let stored = defaults.object(forKey: key) else {
            return scopeRegistryObservation.observed(false) ? nil : [:]
        }
        _ = scopeRegistryObservation.observed(true)
        guard let owners = stored as? [String: String], owners.allSatisfy({ id, scope in
            !id.isEmpty && id == canonicalSessionID(id) && ConversationScope(workspaceKey: scope) != nil
        }) else { return nil }
        return owners
    }

    @discardableResult
    func claimSessionScope(sessionID: String, scope: ConversationScope) -> Bool {
        let id = canonicalSessionID(sessionID)
        guard !id.isEmpty else { return false }
        if case .remote = scope { return false }
        guard var owners = sessionScopeRegistry() else { return false }
        if let old = owners[id] { return old == scope.workspaceKey }
        owners[id] = scope.workspaceKey
        defaults.set(owners, forKey: "conversation.spaces.session-scopes")
        _ = scopeRegistryObservation.observed(true)
        return true
    }

    func setHandoffReference(_ reference: SessionHandoffReference?, sessionID: String,
                             scope: ConversationScope, mode: SessionMode) {
        let storageKey = draftAccount.key(key("handoff-references", scope: scope, mode: mode))
        var values = defaults.dictionary(forKey: storageKey) as? [String: Data] ?? [:]
        let owner = canonicalSessionID(sessionID)
        if let reference, let data = try? JSONEncoder().encode(reference) {
            values[owner] = data
        } else {
            values.removeValue(forKey: owner)
        }
        defaults.set(values, forKey: storageKey)
    }

    /// Persist text, exact units and provenance together. Until the new session
    /// is indexed, a cold launch must also be able to recover its blank slot.
    func saveNewDraft(_ draft: String, sourceCodeUnits: [UInt16]?, reference: SessionHandoffReference?,
                      scope: ConversationScope, mode: SessionMode, sessionID: String, indexed: Bool) {
        func write(owner: String) {
            setDraft(draft, scope: scope, mode: mode, ownerSessionID: owner)
            setDraftSourceCodeUnits(sourceCodeUnits, scope: scope, mode: mode, ownerSessionID: owner)
            setHandoffReference(reference, sessionID: owner, scope: scope, mode: mode)
        }
        if !sessionID.isEmpty { write(owner: sessionID) }
        if sessionID.isEmpty || !indexed {
            write(owner: "")
            setActiveSessionID("", scope: scope, mode: mode)
        }
    }

    func handoffReference(sessionID: String, scope: ConversationScope, mode: SessionMode) -> SessionHandoffReference? {
        let storageKey = draftAccount.key(key("handoff-references", scope: scope, mode: mode))
        guard let values = defaults.dictionary(forKey: storageKey) as? [String: Data],
              let data = values[canonicalSessionID(sessionID)],
              let reference = try? JSONDecoder().decode(SessionHandoffReference.self, from: data),
              reference.sourceScope(for: mode) != nil else { return nil }
        return reference
    }

    // MARK: workspace presentation preferences

    func workspacePinnedAt() -> [String: Date] {
        guard let raw = defaults.dictionary(forKey: Self.workspacePinnedAtKey) as? [String: TimeInterval] else {
            return [:]
        }
        return raw.mapValues(Date.init(timeIntervalSince1970:))
    }

    func setWorkspacePinned(_ pinned: Bool, workspaceKey: String, now: Date = Date()) -> [String: Date] {
        var current = workspacePinnedAt()
        if pinned {
            current[workspaceKey] = now
        } else {
            current.removeValue(forKey: workspaceKey)
        }
        defaults.set(current.mapValues(\.timeIntervalSince1970), forKey: Self.workspacePinnedAtKey)
        return current
    }

    /// Session pins are a client-side presentation choice, like workspace pins:
    /// the engine catalog has no notion of them.
    func sessionPinnedAt() -> [String: Date] {
        guard let raw = defaults.dictionary(forKey: Self.sessionPinnedAtKey) as? [String: TimeInterval] else {
            return [:]
        }
        return raw.mapValues(Date.init(timeIntervalSince1970:))
    }

    func setSessionPinned(_ pinned: Bool, sessionID: String, now: Date = Date()) -> [String: Date] {
        var current = sessionPinnedAt()
        if pinned {
            current[sessionID] = now
        } else {
            current.removeValue(forKey: sessionID)
        }
        defaults.set(current.mapValues(\.timeIntervalSince1970), forKey: Self.sessionPinnedAtKey)
        return current
    }

    private func isSessionOrderGroup(_ group: String) -> Bool {
        let parts = group.split(separator: ":", maxSplits: 1)
        guard parts.count == 2, SessionMode(rawValue: String(parts[0])) != nil,
              let scope = ConversationScope(workspaceKey: String(parts[1])) else { return false }
        return scope == .global || scope.projectID != nil
    }

    func sessionOrders() -> [String: [String]] {
        let orders = defaults.dictionary(forKey: Self.sessionOrdersKey) as? [String: [String]] ?? [:]
        return orders.filter { isSessionOrderGroup($0.key) }
    }

    func setSessionOrder(_ ids: [String], group: String) -> [String: [String]] {
        var orders = sessionOrders()
        guard isSessionOrderGroup(group), !ids.contains(""), Set(ids).count == ids.count else { return orders }
        orders[group] = ids
        defaults.set(orders, forKey: Self.sessionOrdersKey)
        return orders
    }

    /// When the user last looked at the scheduled-task page; results that
    /// finished after it count as new on the sidebar entry.
    func cronResultsSeenAt() -> Date? {
        let value = defaults.double(forKey: Self.cronResultsSeenAtKey)
        return value > 0 ? Date(timeIntervalSince1970: value) : nil
    }

    func setCronResultsSeenAt(_ date: Date) {
        defaults.set(date.timeIntervalSince1970, forKey: Self.cronResultsSeenAtKey)
    }

    func workspaceCollapsedKeys(mode: SessionMode) -> Set<String> {
        let values = defaults.stringArray(forKey: key("collapsed-workspaces", mode: mode)) ?? []
        return Set(values)
    }

    func setWorkspaceCollapsed(
        _ collapsed: Bool,
        workspaceKey: String,
        mode: SessionMode
    ) -> Set<String> {
        var current = workspaceCollapsedKeys(mode: mode)
        if collapsed {
            current.insert(workspaceKey)
        } else {
            current.remove(workspaceKey)
        }
        defaults.set(Array(current).sorted(), forKey: key("collapsed-workspaces", mode: mode))
        return current
    }

    private func key(_ field: String, scope: ConversationScope) -> String {
        "conversation.spaces.\(scope.preferenceScope).\(field)"
    }

    private func key(_ field: String, scope: ConversationScope, mode: SessionMode) -> String {
        "conversation.spaces.\(scope.preferenceScope).\(mode.rawValue).\(field)"
    }

    private func key(_ field: String, mode: SessionMode) -> String {
        "conversation.spaces.\(mode.rawValue).\(field)"
    }
}

enum ConversationModeRestorePolicy {
    static func sessionID(
        mode: SessionMode,
        scoped: String?,
        sessions: [ProjectSessionSummary] = []
    ) -> String {
        let selected = scoped ?? ""
        guard !selected.isEmpty else { return "" }
        if let indexed = sessions.first(where: { canonicalSessionID($0.sessionId) == canonicalSessionID(selected) }),
           indexed.mode != mode || indexed.isArchived { return "" }
        return selected
    }
}
