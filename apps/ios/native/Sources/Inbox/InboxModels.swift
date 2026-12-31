import Foundation

enum InboxKind: String, Codable, Sendable { case assistant, team, service }

enum InboxCategory: String, Codable, CaseIterable, Sendable {
    case assistant, friend, team, service
}

enum InboxNotificationMode: String, Codable, CaseIterable, Sendable {
    case all, mentions, none

    func previousMode(whenChangingTo mode: Self, saved: Self?) -> Self? {
        if mode == .none { return self == .none ? saved : self }
        return nil
    }
}

struct InboxRef: Codable, Equatable, Hashable, Identifiable, Sendable {
    let kind: InboxKind
    let sourceId: String
    let conversationId: String
    let generation: Int

    var id: String { key }
    var key: String { "\(kind.rawValue):\(sourceId):\(conversationId)" }
    var valid: Bool { generation > 0 && Self.safe(sourceId) && Self.safe(conversationId) }

    init(kind: InboxKind, sourceId: String, conversationId: String, generation: Int) {
        self.kind = kind
        self.sourceId = sourceId
        self.conversationId = conversationId
        self.generation = generation
    }

    init?(key: String, generation: Int) {
        let parts = key.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3, let kind = InboxKind(rawValue: String(parts[0])) else { return nil }
        self.init(kind: kind, sourceId: String(parts[1]), conversationId: String(parts[2]), generation: generation)
        guard valid else { return nil }
    }

    static func safe(_ value: String) -> Bool {
        (1...128).contains(value.utf8.count) && value.utf8.allSatisfy { byte in
            (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95
        }
    }
}

struct TeamUnreadSignal: Equatable, Sendable {
    let revision: Int
    let sourceID: String?

    // A nil scope requests a full authorized total. An empty scope means
    // only unrelated Inbox fields changed.
    static func affected(previous: [String: TeamUnreadSignal]?, current: [String: TeamUnreadSignal]) -> Set<String>? {
        guard let previous, !previous.contains(where: { $0.value.revision > 0 && current[$0.key] == nil })
        else { return nil }
        var sources = Set<String>()
        for (shard, signal) in current {
            let last = previous[shard]?.revision ?? 0
            guard signal.revision != last else { continue }
            guard signal.revision == last + 1, let id = signal.sourceID, InboxRef.safe(id) else { return nil }
            sources.insert(id)
        }
        return sources
    }
}

struct InboxUnread: Equatable, Sendable {
    var count = 0
    var manual = false
    var isUnread: Bool { count > 0 || manual }

    static func + (lhs: Self, rhs: Self) -> Self {
        Self(count: lhs.count + rhs.count, manual: lhs.manual || rhs.manual)
    }
}

struct InboxRow: Codable, Equatable, Identifiable, Sendable {
    var isPrivateChat: Bool {
        category == .friend && ref.kind == .team && ref.conversationId == FriendsLogic.chatConversationID &&
            (conversationKind == nil || conversationKind == "dm")
    }

    var schemaVersion = 1
    var key: String
    var ref: InboxRef
    var category: InboxCategory
    var title: String
    var preview = ""
    var previewRecalled: Bool?
    var context: String?
    var sourceLabel: String?
    var peerUid: String?
    var conversationKind: String?
    var remoteHostId: String?
    var lastActivityAt: Int64 = 0
    var sourceCursor = 0
    var sourceRevision = 0
    var readThrough = 0
    var unreadCount = 0
    var mentionCount = 0
    var pendingActionCount = 0
    var pendingActionRevision: Int?
    var failureRevision: Int?
    var attentionKind: String?
    var state = "idle"
    var manualUnread = false
    var manualUnreadRevision = 0
    var stateRevision = 0
    var preferencesRevision: Int?
    var offline = false
    var pinOrder: Int64?
    var notificationMode = InboxNotificationMode.mentions
    var notificationModeBeforeMute: InboxNotificationMode?
    var archived = false

    var id: String { key }
    var unmutedNotificationMode: InboxNotificationMode {
        notificationModeBeforeMute == .all ? .all : .mentions
    }
    var isUnread: Bool { manualUnread || unreadCount > 0 }
    var unread: InboxUnread { InboxUnread(count: unreadCount, manual: manualUnread) }
    var needsAttention: Bool { pendingActionCount > 0 || mentionCount > 0 || attentionKind != nil }
    var valid: Bool {
        schemaVersion == 1 && ref.valid && key == ref.key &&
        (ref.kind.rawValue == category.rawValue || ref.kind == .team && category == .friend) &&
        sourceCursor >= 0 && (0...sourceCursor).contains(readThrough) &&
        sourceRevision >= 0 && stateRevision >= 0 && manualUnreadRevision >= 0
    }

    func frozenRead(through: Int? = nil, observesFailure: Bool = true) -> InboxRead {
        InboxRead(key: key, generation: ref.generation,
                  through: min(sourceCursor, max(0, through ?? sourceCursor)),
                  manualUnreadRevision: manualUnreadRevision,
                  observedPendingActionRevision: pendingActionRevision,
                  observedFailureRevision: observesFailure ? failureRevision : nil)
    }

    /// The list response and the selected conversation can arrive in either order.
    func isNewer(than other: Self) -> Bool {
        sourceRevision >= other.sourceRevision && stateRevision >= other.stateRevision &&
            (sourceRevision > other.sourceRevision || stateRevision > other.stateRevision)
    }

    static func ordered(_ left: Self, _ right: Self) -> Bool {
        let lhs = left.pinOrder ?? Int64.max
        let rhs = right.pinOrder ?? Int64.max
        if lhs != rhs { return lhs < rhs }
        if left.lastActivityAt != right.lastActivityAt { return left.lastActivityAt > right.lastActivityAt }
        return left.key < right.key
    }
}

enum InboxFilter: String, CaseIterable, Identifiable {
    case all, unread, attention
    var id: Self { self }

    func accepts(_ row: InboxRow, archivedOnly: Bool) -> Bool {
        if archivedOnly && !row.archived { return false }
        switch self {
        case .all: return row.archived == archivedOnly
        case .unread: return row.isUnread
        case .attention: return row.needsAttention
        }
    }
}

enum InboxTitleSearch {
    static func normalize(_ title: String) -> String {
        title.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Keep the original casing and spacing in the field while applying the same limit as search.
    static func limited(_ input: String) -> String {
        guard input.utf16.count > 120 else { return input }
        var units = input.utf16.prefix(120)
        if let last = units.last, (0xD800...0xDBFF).contains(last) { units = units.dropLast() }
        return String(decoding: units, as: UTF16.self)
    }

    static func prefix(_ input: String) -> String? {
        let prefix = limited(normalize(input))
        return prefix.isEmpty ? nil : prefix
    }
}

struct InboxCursor: Codable, Equatable, Sendable {
    let lastActivityAt: Int64
    let key: String
    var pinOrder: Int64?
    var titleSort: String?

    var requestValues: [String: Any] {
        var values: [String: Any] = ["lastActivityAt": lastActivityAt, "key": key]
        if let titleSort { values["titleSort"] = titleSort }
        else { values["pinOrder"] = pinOrder.map { $0 as Any } ?? NSNull() }
        return values
    }
}

struct InboxListRequest {
    let filter: InboxFilter
    let category: InboxCategory?
    let archived: Bool
    let searchPrefix: String?
    let after: InboxCursor?
    var includeSignals = false
    var includeVersions = false

    var requestValues: [String: Any] {
        var values: [String: Any] = ["action": "list", "filter": filter.rawValue, "archived": archived]
        if includeSignals { values["includeSignals"] = true }
        if includeVersions { values["includeVersions"] = true }
        values["category"] = category?.rawValue ?? "messages"
        if let searchPrefix { values["searchPrefix"] = searchPrefix }
        if let after { values["after"] = after.requestValues }
        return values
    }
}

struct InboxPage: Codable, Sendable {
    let items: [InboxRow]
    let next: InboxCursor?
    var signals: [String: Int]?
    var versions: [String: String]?
}

struct InboxRead: Codable, Equatable, Sendable {
    let key: String
    let generation: Int
    let through: Int
    let manualUnreadRevision: Int
    var observedPendingActionRevision: Int?
    var observedFailureRevision: Int?
}

struct InboxPreferencePatch: Codable, Equatable, Sendable {
    var pinOrder: Int64?
    var clearPin: Bool?
    var notificationMode: InboxNotificationMode?
    var archived: Bool?

    private enum CodingKeys: String, CodingKey { case pinOrder, notificationMode, archived }

    init(pinOrder: Int64? = nil, clearPin: Bool? = nil, notificationMode: InboxNotificationMode? = nil, archived: Bool? = nil) {
        self.pinOrder = pinOrder
        self.clearPin = clearPin
        self.notificationMode = notificationMode
        self.archived = archived
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        pinOrder = try values.decodeIfPresent(Int64.self, forKey: .pinOrder)
        clearPin = values.contains(.pinOrder) && pinOrder == nil ? true : nil
        notificationMode = try values.decodeIfPresent(InboxNotificationMode.self, forKey: .notificationMode)
        archived = try values.decodeIfPresent(Bool.self, forKey: .archived)
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        if clearPin == true { try values.encodeNil(forKey: .pinOrder) }
        else { try values.encodeIfPresent(pinOrder, forKey: .pinOrder) }
        try values.encodeIfPresent(notificationMode, forKey: .notificationMode)
        try values.encodeIfPresent(archived, forKey: .archived)
    }
}

struct InboxOperation: Codable, Equatable, Identifiable, Sendable {
    enum Action: String, Codable, Sendable { case markRead, markUnread, preferences, assistantSummary, assistantRemove, assistantSync, peerReceipts }
    var id = UUID().uuidString
    var action: Action
    var key: String
    var generation: Int
    var through: Int?
    var manualUnreadRevision: Int?
    var expectedManualUnreadRevision: Int?
    var expectedPreferencesRevision: Int?
    var expectedDMReceiptsRevision: Int?
    var precedingDMReceiptsOperationID: String?
    var observedPendingActionRevision: Int?
    var observedFailureRevision: Int?
    var preserveManualUnread: Bool?
    var preferences: InboxPreferencePatch?
    var summary: InboxAssistantSummary?
    var enabled: Bool?
    var consentRevision: Int?
    var conversationConsentRevision: Int?
    var sourceRevision: Int?

    init(markingUnread row: InboxRow) {
        action = .markUnread
        key = row.key
        generation = row.ref.generation
        expectedManualUnreadRevision = row.manualUnreadRevision
    }

    init(preferences: InboxPreferencePatch, row: InboxRow) {
        action = .preferences
        key = row.key
        generation = row.ref.generation
        self.preferences = preferences
        expectedPreferencesRevision = row.preferencesRevision ?? 0
    }

    init(_ read: InboxRead) {
        action = .markRead
        key = read.key
        generation = read.generation
        through = read.through
        manualUnreadRevision = read.manualUnreadRevision
        observedPendingActionRevision = read.observedPendingActionRevision
        observedFailureRevision = read.observedFailureRevision
    }

    init(action: Action, ref: InboxRef, preferences: InboxPreferencePatch? = nil, summary: InboxAssistantSummary? = nil) {
        self.action = action
        key = ref.key
        generation = ref.generation
        self.preferences = preferences
        self.summary = summary
    }

    init(action: Action, enabled: Bool) {
        self.action = action
        key = ""
        generation = 0
        self.enabled = enabled
    }

    func preferenceRequest() throws -> [String: Any] {
        var body: [String: Any] = ["action": action.rawValue, "key": key, "generation": generation, "operationId": id]
        body["expectedPreferencesRevision"] = expectedPreferencesRevision
        if let preferences {
            body["patch"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(preferences))
        }
        return body
    }

    /// A reminder and a read are ordering barriers, even when other threads are interleaved.
    func coalescing(_ newer: Self) -> Self? {
        guard key == newer.key, generation == newer.generation, action == newer.action else { return nil }
        var result = newer
        switch action {
        case .markRead:
            guard manualUnreadRevision == newer.manualUnreadRevision,
                  observedPendingActionRevision == newer.observedPendingActionRevision,
                  observedFailureRevision == newer.observedFailureRevision,
                  preserveManualUnread == newer.preserveManualUnread else { return nil }
            result.through = max(through ?? 0, newer.through ?? 0)
        case .preferences:
            guard expectedPreferencesRevision == newer.expectedPreferencesRevision else { return nil }
            let previous = preferences
            var next = newer.preferences ?? InboxPreferencePatch()
            if next.pinOrder == nil && next.clearPin != true {
                next.pinOrder = previous?.pinOrder
                next.clearPin = previous?.clearPin
            }
            next.notificationMode = next.notificationMode ?? previous?.notificationMode
            next.archived = next.archived ?? previous?.archived
            result.preferences = next
        case .assistantSummary, .assistantRemove, .assistantSync, .peerReceipts: break
        case .markUnread: return nil
        }
        return result
    }
}

struct InboxCachedRow: Codable, Equatable, Sendable {
    static let lease: Int64 = 300_000
    static let renewalLead: Int64 = 30_000
    let row: InboxRow
    let verifiedAt: Int64

    func isAuthorized(at now: Int64) -> Bool {
        row.valid && verifiedAt >= 0 && verifiedAt <= now && now - verifiedAt < Self.lease
    }

    static func renewAt(verifiedAt: Int64, attemptedAt: Int64?) -> Int64 {
        max(verifiedAt + lease - renewalLead, (attemptedAt ?? 0) + renewalLead)
    }
}

struct InboxAuthorityFailure: Equatable, Sendable {
    let status: Int
    let code: String?

    init(status: Int, data: Data) {
        self.status = status
        struct Envelope: Decodable {
            struct Failure: Decodable { let code: String }
            let error: Failure
        }
        code = (try? JSONDecoder().decode(Envelope.self, from: data))?.error.code
    }

    var accountUnauthorized: Bool { status == 401 }
    var authorityDenied: Bool {
        [401, 403, 404, 410].contains(status) || code == "STALE_MEMBERSHIP"
    }

    func revokes(_ ref: InboxRef, rejected: InboxRef) -> Bool {
        guard authorityDenied else { return false }
        if accountUnauthorized { return true }
        if code == "STALE_MEMBERSHIP" {
            return ref.kind == rejected.kind && ref.sourceId == rejected.sourceId && ref.generation == rejected.generation
        }
        return ref == rejected
    }
}

enum InboxStorageError: Error { case queueFull, invalidJournal }

struct InboxAssistantActivity: Codable, Equatable, Sendable {
    let sourceId: String
    let cursor: Int
    let baselineCursor: Int
    let lastMeaningfulAt: Int64
    let previewKind: String?
    let pendingActionCount: Int
    let failed: Bool
    let sourceRevision: Int
    var latestResultUuids: [String]?
    var pendingActionKind: ActionKind?
    var pendingActionAt: Int64?
    var pendingActionRevision: Int?
    var failureAt: Int64?
    var failureRevision: Int?
    var exactPendingActions: InboxAssistantPendingActions?

    enum ActionKind: String, Codable, Sendable { case approval, input }

    var notificationActions: [InboxAssistantPendingAction]? {
        pendingActionCount == 0 ? [] : exactPendingActions?.actions
    }
}

struct InboxAssistantPendingAction: Codable, Equatable, Sendable {
    let id: String
    let kind: InboxAssistantActivity.ActionKind
}

struct InboxAssistantPendingActions: Codable, Equatable, Sendable {
    static let limit = 100
    static let byteLimit = 16_384
    let at: Int64
    let actions: [InboxAssistantPendingAction]

    private struct Sidecar: Decodable {
        struct Lease: Decodable {
            let key: UUID
            let kind: InboxAssistantActivity.ActionKind
        }
        let revision: Int
        let at: Int64
        let leases: [Lease]
    }

    static func decode(_ data: Data, for activity: InboxAssistantActivity) -> Self? {
        guard (1...byteLimit).contains(data.count), (1...limit).contains(activity.pendingActionCount),
              let revision = activity.pendingActionRevision, revision >= 0,
              let sidecar = try? JSONDecoder().decode(Sidecar.self, from: data),
              sidecar.revision == revision, sidecar.at >= 0,
              sidecar.leases.count == activity.pendingActionCount else { return nil }
        let actions = sidecar.leases.map { lease in
            InboxAssistantPendingAction(id: InboxFiles.accountKey(lease.key.uuidString.lowercased()), kind: lease.kind)
        }
        guard Set(actions.map(\.id)).count == actions.count else { return nil }
        return Self(at: sidecar.at, actions: actions.sorted { $0.id < $1.id })
    }
}

struct InboxPrivateNoticeVersions: Encodable, Equatable, Sendable {
    var through: Int?
    var failureRevision: Int?
    var pendingActionIds: [String]?

    var isEmpty: Bool { through == nil && failureRevision == nil && pendingActionIds == nil }
}

struct InboxAssistantReadEntry: Codable, Equatable, Sendable {
    let cursor: Int
    let resultUuids: [String]
}

struct InboxAssistantReadPage: Decodable, Sendable {
    let items: [InboxAssistantReadEntry]
    let cursor: Int
    let baselineCursor: Int
    let hasMore: Bool
}

struct InboxAssistantExposure: Equatable {
    let ref: InboxRef
    let sourceCursor: Int
    let sourceRevision: Int
    let readThrough: Int
    let visible: Set<UUID>
}

/// The frontier follows contiguous committed semantic results. Scroll
/// exposure only contributes UUIDs for the current presentation.
struct InboxAssistantReadWindow {
    private var observed: [UUID] = []
    private(set) var through = 0

    mutating func confirm(_ visible: Set<UUID>) {
        let old = Set(observed)
        observed.append(contentsOf: visible.subtracting(old).sorted { $0.uuidString < $1.uuidString })
        observed = Array(observed.suffix(200))
    }

    mutating func advance(_ entries: [InboxAssistantReadEntry], after baseline: Int) -> Int {
        through = max(through, baseline)
        let visible = Set(observed)
        var consumed: Set<UUID> = []
        for entry in entries where entry.cursor > through {
            guard entry.cursor == through + 1,
                  let raw = entry.resultUuids.last, let result = UUID(uuidString: raw), visible.contains(result) else { break }
            through = entry.cursor
            consumed.insert(result)
        }
        observed.removeAll { consumed.contains($0) }
        return through
    }
}


struct InboxAssistantSummary: Codable, Equatable, Sendable {
    let activity: InboxAssistantActivity

    var state: String {
        if activity.pendingActionCount > 0 {
            return activity.pendingActionKind == .approval ? "waiting_for_approval" : "waiting_for_input"
        }
        if activity.failed { return "failed" }
        return activity.previewKind == nil ? "idle" : "completed"
    }

    func privateNoticeVersions(key: String, retained: [NotificationRow]) -> InboxPrivateNoticeVersions {
        var versions = InboxPrivateNoticeVersions()
        func has(_ kind: String, _ revision: Int) -> Bool {
            let id = NotificationRow.localID(key: key, kind: kind, revision: revision)
            return retained.contains { row in
                row.id == id && row.key == key && row.kind == kind && row.localResultRevision == nil
            }
        }
        if let actions = activity.notificationActions {
            let matches = actions.filter { action in
                let id = NotificationRow.localActionNoticeID(key: key, actionID: action.id)
                return retained.contains { row in
                    row.id == id && row.key == key && row.localActionID == action.id && row.kind == action.kind.rawValue
                }
            }.map(\.id)
            if !matches.isEmpty { versions.pendingActionIds = matches }
        }
        if activity.failed {
            let revision = activity.failureRevision ?? activity.sourceRevision
            if has("failure", revision) { versions.failureRevision = revision }
        }
        if let previewKind = activity.previewKind, activity.cursor > 0 {
            let kind = previewKind == "failure" ? "failure" : "completion"
            let retainedResult = retained.contains { row in
                guard row.key == key, row.kind == kind, row.through == activity.cursor else { return false }
                if let revision = row.localResultRevision {
                    return row.id == NotificationRow.localID(key: key, kind: kind, revision: revision)
                }
                // Completion rows from before the result marker are always result events.
                return kind == "completion" || (row.id == NotificationRow.localID(key: key, kind: kind, revision: activity.sourceRevision) &&
                    row.lastActivityAt == activity.lastMeaningfulAt)
            }
            if retainedResult { versions.through = activity.cursor }
        }
        return versions
    }

    func updating(_ input: InboxRow) -> InboxRow {
        let read = min(activity.cursor, max(input.readThrough, activity.baselineCursor))
        var row = input
        row.lastActivityAt = max(input.lastActivityAt, activity.lastMeaningfulAt, activity.pendingActionAt ?? 0,
                                 activity.failed ? activity.failureAt ?? 0 : 0)
        row.sourceCursor = activity.cursor
        row.sourceRevision = activity.sourceRevision
        row.readThrough = read
        row.unreadCount = max(0, activity.cursor - read)
        row.pendingActionCount = activity.pendingActionCount
        row.pendingActionRevision = activity.pendingActionRevision
        row.failureRevision = activity.failureRevision
        row.attentionKind = activity.failed ? "failure" : nil
        row.state = state
        return row
    }
}

struct InboxAssistantSharing: Codable, Equatable, Sendable {
    let enabled: Bool
    let revision: Int
}

struct InboxReadBatch: Codable, Equatable, Sendable {
    var id = UUID().uuidString
    let requestedAt: Int64

    var createRequest: [String: Any] { ["action": "markAllReadSnapshot", "operationId": id, "requestedAt": requestedAt, "category": "messages"] }
    var statusRequest: [String: String] { ["action": "readBatchStatus", "jobId": id] }
}

/// Value-semantic staging for the persistent FIFO. Copying a candidate shares
/// immutable payloads. A normal append, merge or acknowledgement touches one
/// small page and one bucket of the last-position index, even at the queue cap.
struct InboxOperationQueue: RandomAccessCollection, Codable, Equatable, ExpressibleByArrayLiteral, Sendable {
    private struct Scope: Hashable, Sendable {
        let key: String
        let generation: Int
        init(_ op: InboxOperation) { key = op.key; generation = op.generation }
        var bucket: Int { hashValue & 127 }
    }
    private final class Entry: Sendable {
        let operation: InboxOperation
        let data: Data?
        init(_ operation: InboxOperation, encoded: Data? = nil) {
            self.operation = operation
            data = encoded ?? (try? JSONEncoder().encode(operation))
        }
    }
    private static let pageSize = 64
    private var pages: [Int: [Int: Entry]] = [:]
    private var latest: [Int: [Scope: Int]] = [:]
    private(set) var startIndex = 0
    private(set) var endIndex = 0
    private(set) var changed = Set<Int>()
    private(set) var rebuilt = false
    private var payloadBytes = 0
    private var invalid = 0
    var encodedBytes: Int { invalid == 0 ? 2 + Swift.max(0, count - 1) + payloadBytes : .max }

    init(arrayLiteral elements: InboxOperation...) {
        for op in elements { append(Entry(op)) }
    }
    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        while !container.isAtEnd { append(Entry(try container.decode(InboxOperation.self))) }
    }
    func encode(to encoder: Encoder) throws {
        var values = encoder.unkeyedContainer()
        for operation in self { try values.encode(operation) }
    }
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.elementsEqual(rhs) }

    private func entry(_ position: Int) -> Entry { pages[position / Self.pageSize]![position]! }
    func encoded(at position: Int) throws -> Data {
        guard let data = entry(position).data else { throw InboxStorageError.queueFull }
        return data
    }
    subscript(position: Int) -> InboxOperation {
        get { entry(position).operation }
        set {
            let old = entry(position)
            // Only coalescing or a receipt rebase can replace a queued row.
            precondition(Scope(old.operation) == Scope(newValue))
            let new = Entry(newValue)
            account(old, delta: -1)
            pages[position / Self.pageSize]![position] = new
            account(new, delta: 1)
            changed.insert(position)
        }
    }
    private mutating func account(_ entry: Entry, delta: Int) {
        if let data = entry.data { payloadBytes += delta * data.count }
        else { invalid += delta }
    }
    private mutating func append(_ item: Entry) {
        let key = Scope(item.operation)
        latest[key.bucket, default: [:]][key] = endIndex
        pages[endIndex / Self.pageSize, default: [:]][endIndex] = item
        changed.insert(endIndex)
        endIndex += 1
        account(item, delta: 1)
    }
    mutating func restore(_ op: InboxOperation, data: Data, position: Int) throws {
        guard position >= 0, position < Int.max - InboxAccountState.maxEntries else { throw InboxStorageError.invalidJournal }
        if isEmpty { startIndex = position; endIndex = position }
        guard position == endIndex else { throw InboxStorageError.invalidJournal }
        append(Entry(op, encoded: data))
    }
    mutating func admit(_ op: InboxOperation, inFlight: String?) {
        let key = Scope(op)
        if let position = latest[key.bucket]?[key], self[position].id != inFlight,
           let merged = self[position].coalescing(op) {
            self[position] = merged
        } else { append(Entry(op)) }
    }
    mutating func acknowledgeFirst() {
        let item = entry(startIndex)
        let key = Scope(item.operation)
        if latest[key.bucket]?[key] == startIndex { latest[key.bucket]?[key] = nil }
        let page = startIndex / Self.pageSize
        pages[page]?[startIndex] = nil
        if pages[page]?.isEmpty == true { pages[page] = nil }
        account(item, delta: -1)
        changed.insert(startIndex)
        startIndex += 1
    }
    /// Revocations and conflict recovery can remove arbitrary rows. Reindex
    /// these rare bulk edits while retaining the original encoded payloads.
    mutating func removeAll(where predicate: (InboxOperation) -> Bool) {
        var next: Self = []
        for position in indices where !predicate(self[position]) { next.append(entry(position)) }
        guard next.count != count else { return }
        next.rebuilt = true
        self = next
    }
    mutating func markPersisted() { changed = []; rebuilt = false }
}

struct InboxAccountState: Codable, Equatable, Sendable {
    struct Personal: Codable, Equatable, Sendable {
        var generation: Int
        var readThrough = 0
        var manualUnread = false
        var manualUnreadRevision = 0
        var pinOrder: Int64?
        var notificationMode = InboxNotificationMode.mentions
        var notificationModeBeforeMute: InboxNotificationMode?
        var archived = false
        var preferencesRevision: Int?
    }

    var queue: InboxOperationQueue = []
    var personal: [String: Personal] = [:]
    var assistantSync = false
    var assistantGenerations: [String: Int] = [:]
    var assistantConsentRevision: Int?
    var assistantSharing: [String: InboxAssistantSharing]?
    var readBatch: InboxReadBatch?
    var peerReceipts = false
    var peerReceiptsRevision: Int?

    static let maxEntries = 10_000
    static let maxQueueBytes = 16 * 1024 * 1024
    static let deliveryLifetime: Int64 = 7 * 24 * 60 * 60 * 1_000

    mutating func enqueue(_ ops: [InboxOperation], inFlight: String? = nil,
                          maxEntries: Int = Self.maxEntries, maxBytes: Int = Self.maxQueueBytes) throws {
        var candidate = queue
        for op in ops { candidate.admit(op, inFlight: inFlight) }
        guard candidate.count <= maxEntries, candidate.encodedBytes <= maxBytes else {
            throw InboxStorageError.queueFull
        }
        queue = candidate
    }

    mutating func retireAssistantWrites(for sources: Set<String>) {
        queue.removeAll { operation in
            guard operation.action != .assistantSync,
                  let ref = InboxRef(key: operation.key, generation: operation.generation) else { return false }
            return ref.kind == .assistant && sources.contains(ref.sourceId)
        }
    }

    mutating func reconcileReceiptConflict(enabled: Bool, revision: Int) {
        let last = queue.last { $0.action == .peerReceipts }
        // A stale opt-in needs fresh consent. The latest explicit opt-out can be rebased.
        queue.removeAll { $0.action == .peerReceipts && ($0.id != last?.id || $0.enabled != false) }
        if let index = queue.firstIndex(where: { $0.action == .peerReceipts }) {
            queue[index].id = UUID().uuidString
            queue[index].expectedDMReceiptsRevision = revision
            queue[index].precedingDMReceiptsOperationID = nil
        }
        peerReceipts = enabled
        peerReceiptsRevision = revision
    }

    func assistantReadAfterPublication(_ operation: InboxOperation, generation: Int) -> InboxOperation? {
        guard assistantSync, sharesAssistant(operation.key), let activity = operation.summary?.activity,
              let through = personal[operation.key].map({ min($0.readThrough, activity.cursor) }),
              through > activity.baselineCursor else { return nil }
        var restore = InboxOperation(InboxRead(key: operation.key, generation: generation, through: through,
                                              manualUnreadRevision: 0, observedPendingActionRevision: nil,
                                              observedFailureRevision: nil))
        restore.preserveManualUnread = true
        return restore
    }

    func sharesAssistant(_ key: String) -> Bool { assistantSharing?[key]?.enabled ?? true }

    @discardableResult
    mutating func setSharing(_ enabled: Bool, for key: String) -> InboxAssistantSharing {
        let previous = assistantSharing?[key]
        let choice = InboxAssistantSharing(enabled: enabled, revision: (previous?.revision ?? 0) + 1)
        var choices = assistantSharing ?? [:]
        choices[key] = choice
        assistantSharing = choices
        return choice
    }

    mutating func beginReadBatch(_ batch: InboxReadBatch, localRows: [InboxRow]) {
        for row in localRows where row.isUnread {
            applyLocal(InboxOperation(row.frozenRead()), row: row)
        }
        readBatch = batch
    }

    mutating func applyLocal(_ operation: InboxOperation, row: InboxRow) {
        var value = personal[row.key].flatMap { $0.generation == row.ref.generation || row.ref.kind == .assistant ? $0 : nil }
            ?? Personal(generation: row.ref.generation, readThrough: row.readThrough,
                        manualUnread: row.manualUnread, manualUnreadRevision: row.manualUnreadRevision,
                        pinOrder: row.pinOrder, notificationMode: row.notificationMode,
                        notificationModeBeforeMute: row.notificationModeBeforeMute, archived: row.archived,
                        preferencesRevision: row.preferencesRevision)
        value.generation = row.ref.generation
        switch operation.action {
        case .markRead:
            value.readThrough = max(value.readThrough, operation.through ?? 0)
            if operation.preserveManualUnread != true, value.manualUnread && value.manualUnreadRevision == operation.manualUnreadRevision {
                value.manualUnread = false
                value.manualUnreadRevision += 1
            }
        case .markUnread:
            if operation.expectedManualUnreadRevision == nil ||
                operation.expectedManualUnreadRevision == max(value.manualUnreadRevision, row.manualUnreadRevision) {
                value.manualUnreadRevision = max(value.manualUnreadRevision, row.manualUnreadRevision) + 1
                value.manualUnread = true
            }
        case .preferences:
            let revision = max(value.preferencesRevision ?? 0, row.preferencesRevision ?? 0)
            if let patch = operation.preferences,
               operation.expectedPreferencesRevision == nil || operation.expectedPreferencesRevision == revision {
                value.preferencesRevision = revision + 1
                if patch.clearPin == true { value.pinOrder = nil }
                if let pinOrder = patch.pinOrder { value.pinOrder = pinOrder }
                if let mode = patch.notificationMode {
                    value.notificationModeBeforeMute = value.notificationMode.previousMode(whenChangingTo: mode, saved: value.notificationModeBeforeMute)
                    value.notificationMode = mode
                }
                if let archived = patch.archived { value.archived = archived }
            }
        case .assistantSummary, .assistantRemove, .assistantSync, .peerReceipts: break
        }
        personal[row.key] = value
    }

    mutating func discardRejected(_ operation: InboxOperation, rejected: InboxRef, failure: InboxAuthorityFailure) {
        queue.removeAll { pending in
            if pending.id == operation.id { return true }
            guard let ref = InboxRef(key: pending.key, generation: pending.generation) else { return false }
            return failure.revokes(ref, rejected: rejected)
        }
    }


}

/// A visible message may advance the cumulative cursor only when every
/// earlier sequence after the current read cursor has also been exposed.
struct InboxReadVisibility {
    static func isExposed(top: CGFloat, bottom: CGFloat, viewport: CGFloat) -> Bool {
        let height = bottom - top
        let visible = min(viewport, bottom) - max(0, top)
        return height > 0 && viewport > 0 && visible >= min(height, viewport) * 0.1
    }

    private var seen: Set<Int> = []
    private var knownBridges: Set<Int> = []
    // Compact contiguous non-counting pages without acknowledging their unseen tail.
    private var bridgedThrough = 0

    private mutating func extendBridge() {
        bridgedThrough = max(through, bridgedThrough)
        while bridgedThrough < Int.max && knownBridges.remove(bridgedThrough + 1) != nil { bridgedThrough += 1 }
    }

    private var through = 0

    mutating func observe(_ sequences: [Int], after baseline: Int, bridges: Set<Int> = []) -> Int {
        through = max(through, baseline)
        seen = seen.filter { $0 > through }
        // Preserve a page-ending non-counting row until a later exposure consumes it.
        knownBridges.formUnion(bridges)
        knownBridges = knownBridges.filter { $0 > max(through, bridgedThrough) }
        extendBridge()
        seen.formUnion(sequences.filter { $0 > through })
        for seq in seen.sorted() {
            guard seq - 1 <= bridgedThrough else { break }
            seen.remove(seq)
            through = seq
            extendBridge()
        }
        // Keep the nearest continuity gaps if the reader browses far ahead.
        if knownBridges.count > 200 { knownBridges = Set(knownBridges.sorted().prefix(200)) }
        if seen.count > 200 { seen = Set(seen.sorted().prefix(200)) }
        return through
    }
}
