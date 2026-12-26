import Foundation
import Observation
import UserNotifications

struct NotificationRow: Codable, Sendable, Identifiable, Equatable {
    let id: String
    let key: String
    let generation: Int
    let through: Int
    let kind: String
    let title: String
    let sourceLabel: String
    let lastActivityAt: Int64
    var seenAt: Int64?
    var result: String?
    var offerId: String?
    var messageId: String?
    var taskId: String?
    var deliverable: Bool?
    var localResultRevision: Int?
    var localActionID: String?

    var target: InboxNoticeTarget { .init(through: through, messageId: messageId, taskId: taskId) }
    var ref: InboxRef? { InboxRef(key: key, generation: generation) }

    static func localID(key: String, kind: String, revision: Int) -> String {
        InboxFiles.accountKey("\(key):\(kind):\(revision)")
    }

    static func localActionNoticeID(key: String, actionID: String) -> String {
        InboxFiles.accountKey("\(key):action:\(actionID)")
    }

    static func validID(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

struct NotificationPage: Codable, Sendable {
    let items: [NotificationRow]
    let next: InboxCursor?
}

struct NotificationShardChange: Equatable, Sendable {
    let state: String
    let seenAt: Int64?
}

struct NotificationBadgeShard: Equatable, Sendable {
    let count: Int
    let revision: Int
    let changes: [String: NotificationShardChange]?

    init(data: [String: Any]) {
        count = max(0, (data["count"] as? NSNumber)?.intValue ?? 0)
        revision = (data["revision"] as? NSNumber)?.intValue ?? 0
        guard let values = data["changes"] as? [[String: Any]] else { changes = nil; return }
        var decoded: [String: NotificationShardChange] = [:]
        for value in values {
            guard let id = value["id"] as? String, NotificationRow.validID(id),
                  let state = value["state"] as? String, ["changed", "seen", "removed"].contains(state)
            else { changes = nil; return }
            let seenAt = (value["seenAt"] as? NSNumber)?.int64Value
            decoded[id] = NotificationShardChange(state: state, seenAt: seenAt.flatMap { $0 >= 0 ? $0 : nil })
        }
        changes = decoded
    }
}

struct NotificationMutation: Codable, Hashable, Sendable {
    let key: String?
    let generation: Int?
    let target: String

    init(_ target: String, ref: InboxRef? = nil) {
        self.target = target
        key = ref?.key
        generation = ref?.generation
    }
}

struct NotificationOperation: Codable, Sendable {
    let id: Int64
    let mutation: NotificationMutation

    var valid: Bool {
        guard id > 0, id < .max else { return false }
        switch (mutation.key, mutation.generation) {
        case (nil, nil): return NotificationRow.validID(mutation.target)
        case let (key?, generation?): return InboxRef(key: key, generation: generation) != nil && InboxRef.safe(mutation.target)
        default: return false
        }
    }

    static func batch(_ queue: ArraySlice<Self>, durable: Set<Int64>) -> [Self] {
        guard let first = queue.first?.mutation else { return [] }
        return Array(queue.prefix(50).prefix {
            durable.contains($0.id) && $0.mutation.key == first.key && $0.mutation.generation == first.generation
        })
    }

    static func command(_ batch: [Self]) -> [String: Any] {
        let ids = batch.map(\.mutation.target)
        if let key = batch.first?.mutation.key, let generation = batch.first?.mutation.generation {
            return ["action": "notificationObserved", "key": key, "generation": generation, "messageIds": ids]
        }
        return ["action": "notificationSeen", "ids": ids]
    }
}

struct NotificationReceipt: Codable, Sendable {
    let id: String
    let seenAt: Int64
}

struct NotificationAcknowledgement: Codable, Sendable {
    var through: Int64 = 0
    var seen: [String: Int64] = [:]
    // Older checkpoints contain only through and seen. A later successful batch
    // must never implicitly retire a damaged operation below its watermark.
    var unresolved: Set<Int64>?

    func includes(_ id: Int64) -> Bool {
        id <= through && unresolved?.contains(id) != true
    }

    mutating func record(_ receipts: [NotificationReceipt], through: Int64, now: Int64) {
        self.through = max(self.through, through)
        seen = seen.filter { $0.value >= now - 2_592_000_000 }
        for receipt in receipts where NotificationRow.validID(receipt.id) && receipt.seenAt >= 0 {
            seen[receipt.id] = min(seen[receipt.id] ?? receipt.seenAt, receipt.seenAt)
        }
    }
}

struct NotificationCache: Codable, Sendable {
    var local: [NotificationRow] = []
    var rows: [String: NotificationRow] = [:]
    var verified: [String: Int64] = [:]
    var next: InboxCursor?
    var count = 0
    var countAt: Int64?
    var optimisticReads: Set<String> = []
    var countIncludesOperationsThrough: Int64 = 0

    mutating func expire(at now: Int64) {
        for (id, timestamp) in verified where timestamp + 300_000 <= now {
            verified.removeValue(forKey: id)
            rows.removeValue(forKey: id)
            optimisticReads.remove(id)
        }
    }

    mutating func merge(_ values: [NotificationRow], at now: Int64) {
        for var row in values {
            // A read receipt is permanent, even if an earlier HTTP read completes later.
            row.seenAt = row.seenAt ?? rows[row.id]?.seenAt
            rows[row.id] = row
            verified[row.id] = now
        }
    }
}

// All operations for every account pass through the same FIFO. Switching away
// and back therefore observes prior enqueues, acknowledgements and cache writes.
struct NotificationDisk: Sendable {
    private struct Row: Codable, Equatable {
        let item: NotificationRow
        let verifiedAt: Int64?
    }
    private struct Change: Codable {
        let metadata: NotificationCache
        let rows: [Row]
        let removed: [String]
    }

    static let sharedQueue = DispatchQueue(label: "com.lingxi.notification-storage", qos: .utility)
    let root: URL
    let accountKey: String
    let io: DispatchQueue
    var directory: URL { root.appending(path: "v2", directoryHint: .isDirectory).appending(path: accountKey, directoryHint: .isDirectory) }
    private var cache: URL { directory.appending(path: "rows.json") }
    private var rowDirectory: URL { directory.appending(path: "entries", directoryHint: .isDirectory) }
    private var journal: URL { directory.appending(path: "cache-write.json") }
    private var acknowledgement: URL { directory.appending(path: "acknowledgement.json") }
    var operations: URL { directory.appending(path: "operations", directoryHint: .isDirectory) }

    func file(_ id: Int64) -> URL { operations.appending(path: "\(id).json") }

    var quarantine: URL { directory.appending(path: "damaged-operations", directoryHint: .isDirectory) }

    func load() throws -> (NotificationCache, [NotificationOperation], NotificationAcknowledgement) {
        let fs = FileManager.default
        var checkpoint = try loadAcknowledgement()
        let files: [URL]
        do { files = try fs.contentsOfDirectory(at: operations, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { files = [] }

        var pending = [NotificationOperation]()
        var damaged = [URL]()
        var unresolved = checkpoint.unresolved ?? []
        let decoder = JSONDecoder()
        for file in files where file.pathExtension == "json" {
            guard let id = Int64(file.deletingPathExtension().lastPathComponent),
                  id > 0, file.lastPathComponent == "\(id).json" else {
                damaged.append(file)
                continue
            }
            if checkpoint.includes(id) {
                try? fs.removeItem(at: file)
                continue
            }
            // Read errors (including file protection) are transient. Never move
            // an unreadable file or advance the watermark past it.
            let data = try Data(contentsOf: file)
            if let op = try? decoder.decode(NotificationOperation.self, from: data), op.id == id, op.valid {
                pending.append(op)
            } else {
                unresolved.insert(id)
                damaged.append(file)
            }
        }
        if !damaged.isEmpty {
            // Persist gaps before moving the originals so a crash on either
            // side of a move is recoverable. Keep the original file names.
            checkpoint.unresolved = unresolved
            try InboxFiles.write(JSONEncoder().encode(checkpoint), to: acknowledgement)
            let batch = quarantine.appending(path: UUID().uuidString, directoryHint: .isDirectory)
            try fs.createDirectory(at: batch, withIntermediateDirectories: true)
            for file in damaged { try fs.moveItem(at: file, to: batch.appending(path: file.lastPathComponent)) }
        }
        pending.sort { $0.id < $1.id }
        return (loadCache(), pending, checkpoint)
    }

    private func loadCache() -> NotificationCache {
        _ = try? replayWrite()
        var snapshot = (try? JSONDecoder().decode(NotificationCache.self, from: Data(contentsOf: cache))) ?? NotificationCache()
        if !snapshot.rows.isEmpty || !snapshot.local.isEmpty {
            // Split the current on-device cache once, including device-only history.
            try? save(snapshot, previous: NotificationCache())
        } else if let restored = try? readRows() {
            for row in restored.rows.values {
                if let verifiedAt = row.verifiedAt {
                    snapshot.rows[row.item.id] = row.item
                    snapshot.verified[row.item.id] = verifiedAt
                } else {
                    snapshot.local.append(row.item)
                }
            }
            if restored.damaged { snapshot.next = nil }
            snapshot.local.sort { $0.lastActivityAt > $1.lastActivityAt }
        } else {
            snapshot.next = nil
        }
        return snapshot
    }

    func save(_ snapshot: NotificationCache, previous: NotificationCache?) throws {
        let recovered = try replayWrite()
        let previousRows = if let previous, !recovered { rows(in: previous) } else { try readRows().rows }
        let currentRows = rows(in: snapshot)
        var metadata = snapshot
        metadata.rows = [:]; metadata.verified = [:]; metadata.local = []
        let changed = currentRows.values.filter { previousRows[$0.item.id] != $0 }
        let removed = previousRows.keys.filter { currentRows[$0] == nil }
        if changed.isEmpty && removed.isEmpty {
            try InboxFiles.write(JSONEncoder().encode(metadata), to: cache)
            return
        }
        let change = Change(metadata: metadata, rows: changed, removed: removed)
        try InboxFiles.write(JSONEncoder().encode(change), to: journal)
        try apply(change)
    }

    private func rows(in snapshot: NotificationCache) -> [String: Row] {
        var rows = Dictionary(uniqueKeysWithValues: snapshot.rows.values.compactMap { row in
            snapshot.verified[row.id].map { (row.id, Row(item: row, verifiedAt: $0)) }
        })
        for local in snapshot.local { rows[local.id] = Row(item: local, verifiedAt: nil) }
        return rows
    }

    private func readRows() throws -> (rows: [String: Row], damaged: Bool) {
        let fs = FileManager.default
        guard fs.fileExists(atPath: rowDirectory.path) else { return ([:], false) }
        let files = try fs.contentsOfDirectory(at: rowDirectory, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
        var rows: [String: Row] = [:], damaged = false
        let decoder = JSONDecoder()
        for file in files where file.pathExtension == "json" && NotificationRow.validID(file.deletingPathExtension().lastPathComponent) {
            do {
                let row = try decoder.decode(Row.self, from: Data(contentsOf: file))
                guard row.item.id == file.deletingPathExtension().lastPathComponent else {
                    damaged = true
                    try? fs.removeItem(at: file)
                    continue
                }
                rows[row.item.id] = row
            } catch is DecodingError {
                damaged = true
                try? fs.removeItem(at: file)
            }
        }
        return (rows, damaged)
    }

    private func replayWrite() throws -> Bool {
        let fs = FileManager.default
        guard fs.fileExists(atPath: journal.path) else { return false }
        let change: Change
        do {
            change = try JSONDecoder().decode(Change.self, from: Data(contentsOf: journal))
        } catch is DecodingError {
            try fs.removeItem(at: journal)
            return false
        }
        try apply(change)
        return true
    }

    private func apply(_ change: Change) throws {
        let fs = FileManager.default, encoder = JSONEncoder()
        for id in change.removed where NotificationRow.validID(id) {
            let file = rowDirectory.appending(path: id + ".json")
            if fs.fileExists(atPath: file.path) { try fs.removeItem(at: file) }
        }
        for row in change.rows where NotificationRow.validID(row.item.id) {
            try InboxFiles.write(encoder.encode(row), to: rowDirectory.appending(path: row.item.id + ".json"))
        }
        try InboxFiles.write(encoder.encode(change.metadata), to: cache)
        try fs.removeItem(at: journal)
    }

    func add(_ op: NotificationOperation) throws {
        try InboxFiles.write(JSONEncoder().encode(op), to: file(op.id))
    }

    func loadAcknowledgement() throws -> NotificationAcknowledgement {
        do { return try JSONDecoder().decode(NotificationAcknowledgement.self, from: Data(contentsOf: acknowledgement)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return NotificationAcknowledgement() }
    }

    func acknowledge(_ ops: [NotificationOperation], seen: [NotificationReceipt], now: Int64) throws -> NotificationAcknowledgement {
        var checkpoint = try loadAcknowledgement()
        guard let last = ops.last else { return checkpoint }
        checkpoint.record(seen, through: last.id, now: now)
        checkpoint.unresolved?.subtract(ops.map(\.id))
        // The receipt and operation watermark have one durable commit point.
        // Reopening ignores obsolete outbox files even after a partial cleanup.
        try InboxFiles.write(JSONEncoder().encode(checkpoint), to: acknowledgement)
        for op in ops { try? FileManager.default.removeItem(at: file(op.id)) }
        return checkpoint
    }

    func removeLegacyPartitions() throws {
        let fs = FileManager.default
        let properties: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
        let entries: [URL]
        do { entries = try fs.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(properties)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { return }
        for entry in entries where NotificationRow.validID(entry.lastPathComponent) {
            do {
                let values = try entry.resourceValues(forKeys: properties)
                if values.isDirectory == true && values.isSymbolicLink != true { try fs.removeItem(at: entry) }
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { continue }
        }
    }

    func submit<T: Sendable>(_ work: @escaping @Sendable () throws -> T,
                             completion: @escaping @MainActor @Sendable (Result<T, Error>) -> Void) {
        io.async {
            let result = Result { try work() }
            Task { @MainActor in completion(result) }
        }
    }

    func run<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            io.async { continuation.resume(with: Result { try work() }) }
        }
    }
}

@MainActor
protocol NotificationAPI {
    func fetch<T: Decodable>(_ body: [String: Any]) async throws -> T
}

extension InboxTransport: NotificationAPI {
    func fetch<T: Decodable>(_ body: [String: Any]) async throws -> T { try await request(body) }
}

@MainActor
@Observable
final class NotificationInboxStore {
    private(set) var items: [NotificationRow] = []
    private(set) var groups: [NotificationGroup] = []
    private(set) var count = 0
    private(set) var loading = false
    private(set) var offline = false
    private(set) var hasMore = false
    private(set) var storageFailed = false

    private struct Count: Decodable { let count: Int }
    private struct Item: Decodable { let item: NotificationRow }
    private struct Items: Decodable { let items: [NotificationRow] }
    private struct Seen: Decodable { let seen: [NotificationReceipt] }


    @ObservationIgnored private var uid: String?
    @ObservationIgnored private var disk: NotificationDisk?
    @ObservationIgnored private var cache = NotificationCache()
    @ObservationIgnored private var messageRows: [NotificationMutation: [String]]?
    @ObservationIgnored private var savedCache: NotificationCache?
    @ObservationIgnored private var queue: ArraySlice<NotificationOperation> = []
    @ObservationIgnored private var queued: Set<NotificationMutation> = []
    @ObservationIgnored private var durable: Set<Int64> = []
    @ObservationIgnored private var admitted: Set<NotificationMutation> = []
    @ObservationIgnored private var pendingWrites: [Int64: NotificationOperation] = [:]
    @ObservationIgnored private var nextID: Int64 = 0
    @ObservationIgnored private var account = 0
    @ObservationIgnored private var authority = 0
    @ObservationIgnored private var isShown = false
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var readyWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
    @ObservationIgnored private var readTask: Task<Void, Never>?
    @ObservationIgnored private var writeTask: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var storageRetry: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    @ObservationIgnored private var restartPaging = true
    @ObservationIgnored private var openRequests = 0
    @ObservationIgnored private var activeSave = false
    @ObservationIgnored private var cacheSaveWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var wantsHead = false
    @ObservationIgnored private var wantsCount = false
    @ObservationIgnored private var wantsMore = false
    @ObservationIgnored private var changedIDs: Set<String> = []
    private static let hiddenChangeLimit = 200
    @ObservationIgnored private var shards: [String: NotificationBadgeShard]?
    @ObservationIgnored private var revokedShards: [String: NotificationBadgeShard]?
    @ObservationIgnored private var discardRestoredCloud = false
    @ObservationIgnored private var accountDenied = false
    @ObservationIgnored private var deferredShards: [String: NotificationBadgeShard]?
    @ObservationIgnored private var listenerReady = false
    @ObservationIgnored private var receiptClock = 0
    @ObservationIgnored private var receiptVersion = 0
    @ObservationIgnored private var revisionsByID: [String: Int] = [:]
    @ObservationIgnored private var acknowledgement = NotificationAcknowledgement()
    @ObservationIgnored private var lastAppBadge: Int?
    @ObservationIgnored private var legacyCleanup: Task<Void, Never>?
    @ObservationIgnored private var exactSeenByID: [String: Int64] = [:]
    @ObservationIgnored private var deferredLocal: [LocalUpdate] = []
    private enum LocalUpdate {
        case insert(NotificationRow)
        case reconcileActions([String: Set<String>], [NotificationRow])
    }

    private let storageRoot: URL
    private let client: (String) -> any NotificationAPI
    private let syncEnabled: Bool
    private let setAppBadge: (Int) -> Void
    private let diskQueue: DispatchQueue
    private let clock: () -> Int64
    @ObservationIgnored private var fallback: Task<Void, Never>?
    @ObservationIgnored private var fallbackAllowed = false

    init(storageRoot: URL = URL.applicationSupportDirectory.appending(path: "NotificationCenter"),
         client: @escaping (String) -> any NotificationAPI = { InboxTransport(uid: $0) },
         syncEnabled: Bool = !IsolatedSimulatorTesting.enabled,
         diskQueue: DispatchQueue = NotificationDisk.sharedQueue,
         clock: @escaping () -> Int64 = { InboxPush.now },
         setAppBadge: @escaping (Int) -> Void = { count in
             if !IsolatedSimulatorTesting.enabled { Task { try? await UNUserNotificationCenter.current().setBadgeCount(count) } }
         }) {
        self.storageRoot = storageRoot
        self.client = client
        self.syncEnabled = syncEnabled
        self.diskQueue = diskQueue
        self.clock = clock
        self.setAppBadge = setAppBadge
    }

    var startAt: Int64 {
        let defaults = UserDefaults.standard, key = "notificationCenter.startedAt.v2"
        defaults.removeObject(forKey: "notificationCenter.startedAt")
        if let saved = defaults.object(forKey: key) as? NSNumber { return saved.int64Value }
        let at = clock()
        defaults.set(at, forKey: key)
        return at
    }

    func configure(_ uid: String?) async {
        _ = startAt
        if ready, dirty, let disk {
            let snapshot = cache
            disk.submit({ try disk.save(snapshot, previous: nil) }) { _ in }
        }
        if account > 0, self.uid != uid, lastAppBadge != 0 {
            setAppBadge(0)
            lastAppBadge = 0
        }
        self.uid = uid
        account += 1
        authority += 1
        finishWaitingForStorage(false)
        finishWaitingForCacheSave()
        readTask?.cancel(); writeTask?.cancel(); retry?.cancel(); expiry?.cancel(); storageRetry?.cancel(); fallback?.cancel(); fallback = nil; fallbackAllowed = false
        readTask = nil; writeTask = nil; storageRetry = nil; retry = nil
        cache = NotificationCache()
        messageRows = nil
        acknowledgement = NotificationAcknowledgement()
        savedCache = nil
        queue = []; queued = []; durable = []; admitted = []; pendingWrites = [:]; nextID = 0
        changedIDs = []; shards = nil; revokedShards = nil; accountDenied = false; discardRestoredCloud = false
        deferredShards = nil; revisionsByID = [:]; exactSeenByID.removeAll()
        wantsHead = false; wantsMore = false; wantsCount = false; listenerReady = false
        activeSave = false; dirty = false; ready = false; deferredLocal = []
        groups = []; restartPaging = true; openRequests = 0; loading = false; offline = uid != nil; storageFailed = false
        publish()
        let scope = uid.map { "account:" + $0 } ?? "guest"
        let storage = NotificationDisk(root: storageRoot, accountKey: InboxFiles.accountKey(scope), io: diskQueue)
        disk = storage
        removeLegacyPartitions(storage)
        await restore(storage, life: account)
    }

    private func removeLegacyPartitions(_ storage: NotificationDisk) {
        guard legacyCleanup == nil else { return }
        legacyCleanup = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await storage.run { try storage.removeLegacyPartitions() }
                    self?.legacyCleanup = nil
                    return
                } catch {
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                }
            }
        }
    }

    private func restore(_ storage: NotificationDisk, life: Int, retrySeconds: Int = 5) async {
        guard life == account, !Task.isCancelled else { return }
        let fence = authority
        do {
            let (restored, operations, acknowledgement) = try await storage.run { try storage.load() }
            guard life == account, !Task.isCancelled else { return }
            let cloudInvalidated = fence != authority || discardRestoredCloud
            if storageFailed { invalidateReads() }
            self.acknowledgement = acknowledgement
            cache = restored
            messageRows = nil
            savedCache = restored
            if cloudInvalidated { cache = NotificationCache(local: restored.local) }
            expireCachedRows()
            let localCutoff = clock() - 2_592_000_000
            let localCount = cache.local.count
            cache.local.removeAll { row in
                row.lastActivityAt < localCutoff || (row.localActionID == nil && ["approval", "input"].contains(row.kind))
            }
            queue = operations[...]
            queued = Set(operations.map(\.mutation))
            durable = Set(operations.map(\.id))
            admitted = queued
            restartPaging = cache.next == nil || cache.rows.isEmpty
            nextID = max(operations.last?.id ?? 0, cache.countIncludesOperationsThrough, acknowledgement.through)
            ready = true
            storageRetry = nil
            expireBadgeIfNeeded()
            let previousDeductions = cache.optimisticReads.count
            if acknowledgement.unresolved?.isEmpty == false {
                // The cache may contain an optimistic deduction belonging to
                // a quarantined operation. Keep only verifiable deductions.
                cache.optimisticReads = cache.optimisticReads.filter { id in
                    if acknowledgement.seen[id] != nil { return true }
                    guard let row = cache.rows[id] else { return false }
                    return row.seenAt != nil || matches(row, any: admitted)
                }
            }
            if cache.countAt != nil {
                let pending = Set(operations.filter { $0.id > cache.countIncludesOperationsThrough }.map(\.mutation))
                for row in cache.rows.values where row.seenAt == nil && matches(row, any: pending) {
                    cache.optimisticReads.insert(row.id)
                }
            }
            for id in cache.rows.keys {
                if let seenAt = acknowledgement.seen[id], cache.rows[id]?.seenAt == nil {
                    cache.rows[id]?.seenAt = seenAt
                }
            }
            storageFailed = acknowledgement.unresolved?.isEmpty == false
            if cache.local.count != localCount || cache.optimisticReads.count != previousDeductions { save() }
            for update in deferredLocal {
                switch update {
                case let .insert(row): insertLocal(row)
                case let .reconcileActions(active, rows): reconcileLocalActions(active: active, rows: rows)
                }
            }
            deferredLocal = []
            if let deferredShards { receive(deferredShards); self.deferredShards = nil }
            publish()
            scheduleExpiry()
            if syncEnabled { changed() }
            finishWaitingForStorage(true)
        } catch {
            guard life == account else { return }
            storageFailed = true
            finishWaitingForStorage(false)
            // A failed local restore still permits read-only cloud history.
            // Writes remain gated by ready until the FIFO has been recovered.
            if syncEnabled && !accountDenied { changed() }
            storageRetry = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(retrySeconds)) } catch { return }
                await self?.restore(storage, life: life, retrySeconds: min(60, retrySeconds * 2))
            }
        }
    }

    private func waitForStorage(account life: Int) async -> Bool {
        guard !Task.isCancelled, life == account, disk != nil else { return false }
        if ready { return true }
        if storageFailed { return false }
        let id = UUID()
        let timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            self?.readyWaiters.removeValue(forKey: id)?.resume(returning: false)
        }
        defer { timeout.cancel() }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled || life != account || (!ready && storageFailed) { continuation.resume(returning: false) }
                else if ready { continuation.resume(returning: true) }
                else { readyWaiters[id] = continuation }
            }
        } onCancel: { [weak self] in
            Task { @MainActor in self?.readyWaiters.removeValue(forKey: id)?.resume(returning: false) }
        }
    }

    private func finishWaitingForStorage(_ ready: Bool) {
        let waiters = readyWaiters
        readyWaiters = [:]
        for waiter in waiters.values { waiter.resume(returning: ready) }
    }

    func show(_ shown: Bool) {
        isShown = shown
        if shown { changed() }
        else if coalesceHiddenChanges() { save(); publish(); scheduleExpiry() }
    }

    func changed() {
        wantsHead = wantsHead || isShown
        if !listenerReady { listenerUnavailable() }
        startRead()
        drain()
    }

    func listenerUnavailable() {
        listenerReady = false
        offline = uid != nil
        let rowsExpired = expireCachedRows()
        let badgeExpired = expireBadgeIfNeeded()
        if rowsExpired || badgeExpired { save() }
        publish(); scheduleExpiry()
        guard syncEnabled, uid != nil else { return }
        if fallbackAllowed {
            wantsCount = true
            startRead()
        } else if fallback == nil {
            fallback = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self, !listenerReady else { return }
                fallback = nil; fallbackAllowed = true
                wantsCount = true
                startRead()
            }
        }
    }

    func more() {
        guard cache.next != nil, !loading else { return }
        wantsMore = true
        startRead()
    }

    func receive(_ snapshot: [String: NotificationBadgeShard]) {
        guard ready else { deferredShards = snapshot; return }
        if accountDenied {
            // Firestore listeners can outlive a rejected HTTP session. Require
            // a successful authenticated request before publishing this count.
            deferredShards = snapshot
            wantsCount = true
            startRead()
            return
        }
        // An unchanged callback can still carry the just-revoked aggregate.
        if revokedShards == snapshot { return }
        revokedShards = nil
        if listenerReady && shards == snapshot { return }
        listenerReady = true
        fallback?.cancel(); fallback = nil; fallbackAllowed = false
        wantsCount = false
        cache.countAt = clock()
        if shards == snapshot {
            cache.count = snapshot.values.reduce(0) { $0 + $1.count }
            offline = false
            save(); publish(); scheduleExpiry()
            return
        }
        if readTask == nil && openRequests == 0 {
            revisionsByID.removeAll(keepingCapacity: true)
            exactSeenByID.removeAll(keepingCapacity: true)
        }
        var gap = shards == nil || shards?.keys.contains(where: { snapshot[$0] == nil }) == true
        var changes: [String: NotificationShardChange] = [:]
        for (id, value) in snapshot where shards?[id] != value {
            if value.revision == (shards?[id]?.revision ?? 0) + 1, let delta = value.changes {
                changes.merge(delta) { _, last in last }
            } else { gap = true }
        }
        shards = snapshot
        receiptClock += 1
        if gap {
            // Only a head page is needed after missed revisions. A snapshot may
            // already include any pending seen operation, so use its count as-is.
            restartHistory()
            resetCountDeductions()
        } else {
            for (id, change) in changes {
                let state = change.state
                if state == "seen", let seenAt = change.seenAt {
                    if readTask != nil || openRequests > 0 { exactSeenByID[id] = seenAt }
                    cache.optimisticReads.remove(id)
                    if cache.rows[id]?.seenAt == nil { cache.rows[id]?.seenAt = seenAt }
                    continue
                }
                revisionsByID[id] = receiptClock
                if state == "removed" || state == "seen" { cache.optimisticReads.remove(id) }
                if state == "removed" {
                    cache.rows.removeValue(forKey: id)
                    messageRows = nil
                    cache.verified.removeValue(forKey: id)
                    changedIDs.remove(id)
                } else {
                    if state == "seen", cache.rows[id] != nil {
                        if cache.rows[id]?.seenAt == nil { cache.rows[id]?.seenAt = clock() }
                    }
                    if isShown || !cache.rows.isEmpty { changedIDs.insert(id) }
                }
            }
            coalesceHiddenChanges()
        }
        cache.count = snapshot.values.reduce(0) { $0 + $1.count }
        offline = false
        save()
        publish(); scheduleExpiry()
        startRead()
    }

    // With continuous revisions the count and exact read queue remain valid.
    // Only the stale cloud pages need to be discarded when the panel is hidden.
    @discardableResult private func coalesceHiddenChanges() -> Bool {
        guard !isShown, changedIDs.count > Self.hiddenChangeLimit else { return false }
        restartHistory()
        return true
    }

    private func restartHistory() {
        invalidateReads()
        cache.rows = [:]; cache.verified = [:]; cache.next = nil
        messageRows = nil; restartPaging = true
        revisionsByID.removeAll(); changedIDs.removeAll()
        wantsHead = isShown
    }

    private func invalidateReads() {
        authority += 1
        readTask?.cancel(); readTask = nil
        exactSeenByID.removeAll()
        loading = false; wantsMore = false
    }

    func revoke(where rejected: ((InboxRef) -> Bool)?) {
        if !ready { discardRestoredCloud = true }
        invalidateReads()
        let ids = rejected.map { predicate in
            Set(cache.rows.values.filter { $0.ref.map(predicate) == true }.map(\.id))
        } ?? Set(cache.rows.keys)
        for id in ids { cache.rows.removeValue(forKey: id); cache.verified.removeValue(forKey: id) }
        messageRows = nil
        changedIDs.subtract(ids)
        invalidateCount()
        if rejected == nil {
            accountDenied = true; deferredShards = nil
            fallback?.cancel(); fallback = nil; fallbackAllowed = false
            cache.next = nil; shards = nil; revokedShards = nil
            wantsHead = false; wantsCount = false; changedIDs = []
            offline = uid != nil
        } else {
            revokedShards = shards
            _ = expireCachedRows()
            wantsHead = isShown
            wantsCount = true
        }
        publish()
        save()
        scheduleExpiry()
        if rejected != nil { startRead() }
    }

    private func startRead() {
        guard ready || (storageFailed && !accountDenied), let uid, readTask == nil, syncEnabled,
              wantsCount || wantsMore || (isShown && (wantsHead || !changedIDs.isEmpty)) else { return }
        let fence = authority
        readTask = Task { [weak self] in
            guard let self else { return }
            let api = client(uid)
            defer { if fence == authority { readTask = nil; loading = false } }
            while fence == authority && !Task.isCancelled {
                let revision = receiptClock
                var requestedIDs = Set<String>()
                var requestedHead = false
                let counting = wantsCount
                do {
                    if wantsCount {
                        wantsCount = false
                        let beforeCount = receiptVersion
                        let result: Count = try await api.fetch(["action": "notificationCount"])
                        guard fence == authority else { return }
                        if revision == receiptClock {
                            // A newer receipt may already have reduced the visible count.
                            guard beforeCount == receiptVersion else { wantsCount = true; continue }
                            if accountDenied {
                                accountDenied = false
                                if let deferredShards {
                                    shards = deferredShards
                                    listenerReady = true
                                    self.deferredShards = nil
                                }
                                wantsHead = isShown
                            }
                            offline = false
                            cache.count = result.count
                            cache.countAt = clock()
                            resetCountDeductions()
                            revokedShards = nil
                            save(); publish(); scheduleExpiry()
                        }
                        continue
                    }
                    guard isShown else { return }
                    if wantsHead || wantsMore {
                        requestedHead = wantsHead
                        let after = requestedHead ? nil : cache.next
                        if requestedHead { wantsHead = false } else { wantsMore = false }
                        var query: [String: Any] = ["action": "notices"]
                        if let after { query["after"] = ["lastActivityAt": after.lastActivityAt, "key": after.key] }
                        let pending = changedIDs
                        loading = true
                        let page: NotificationPage = try await api.fetch(query)
                        guard fence == authority else { return }
                        let hadRows = !cache.rows.isEmpty
                        merge(page.items, since: revision, covering: pending)
                        if !requestedHead || !hadRows || restartPaging { cache.next = page.next; restartPaging = false }
                    } else if !changedIDs.isEmpty {
                        requestedIDs = Set(changedIDs.prefix(50))
                        changedIDs.subtract(requestedIDs)
                        let result: Items = try await api.fetch(["action": "notificationItems", "ids": Array(requestedIDs)])
                        guard fence == authority else { return }
                        let allowed = Set(result.items.map(\.id))
                        for id in requestedIDs.subtracting(allowed) where (revisionsByID[id] ?? 0) <= revision {
                            cache.rows.removeValue(forKey: id); cache.verified.removeValue(forKey: id)
                            cache.optimisticReads.remove(id)
                        }
                        merge(result.items, since: revision)
                    } else { return }
                    offline = false
                    save(); publish(); scheduleExpiry()
                } catch {
                    guard fence == authority, !Task.isCancelled else { return }
                    if case let InboxTransportError.response(failure) = error, [401, 403].contains(failure.status) {
                        revoke(where: nil)
                    } else {
                        // A newer badge already superseded this count, even if its request failed.
                        if counting && revision != receiptClock { continue }
                        offline = true
                        if counting { wantsCount = true }
                        wantsHead = wantsHead || requestedHead
                        changedIDs.formUnion(requestedIDs)
                        if coalesceHiddenChanges() { save(); scheduleExpiry() }
                        publish()
                        retryRead()
                    }
                    return
                }
            }
        }
    }

    private func retryRead() {
        retry?.cancel()
        retry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            self?.changed()
        }
    }

    private func merge(_ values: [NotificationRow], since revision: Int, covering pending: Set<String> = []) {
        let current = values.compactMap { input -> NotificationRow? in
            guard (revisionsByID[input.id] ?? 0) <= revision else { return nil }
            if pending.contains(input.id) { changedIDs.remove(input.id) }
            var row = input
            row.seenAt = row.seenAt ?? exactSeenByID[row.id] ?? acknowledgement.seen[row.id]
            return row
        }
        cache.merge(current, at: clock())
        messageRows = nil
    }

    private func resetCountDeductions() {
        cache.optimisticReads.removeAll()
        cache.countIncludesOperationsThrough = nextID
    }

    private func invalidateCount() {
        listenerReady = false
        cache.count = 0
        cache.countAt = nil
        resetCountDeductions()
    }

    @discardableResult private func expireBadgeIfNeeded() -> Bool {
        guard !listenerReady, let verified = cache.countAt, verified + 300_000 <= clock() else { return false }
        invalidateCount()
        return true
    }

    @discardableResult private func expireCachedRows() -> Bool {
        guard !listenerReady else { return false }
        let previous = cache.rows.count
        cache.expire(at: clock())
        guard cache.rows.count != previous else { return false }
        messageRows = nil
        cache.next = nil
        restartPaging = true
        wantsHead = isShown
        return true
    }

    private func scheduleExpiry() {
        expiry?.cancel()
        guard !listenerReady,
              let first = [cache.verified.values.min(), cache.countAt].compactMap({ $0 }).min() else { return }
        let life = account
        let delay = Duration.milliseconds(max(1, first + 300_000 - clock()))
        expiry = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, account == life else { return }
            expireCachedRows()
            expireBadgeIfNeeded()
            save(); publish(); scheduleExpiry(); startRead()
        }
    }

    func open(_ id: String, markSeen: Bool = true) async -> NotificationRow? {
        let life = account
        guard NotificationRow.validID(id), await waitForStorage(account: life),
              life == account, !Task.isCancelled else { return nil }
        if let index = cache.local.firstIndex(where: { $0.id == id }) {
            let item = cache.local[index]
            if markSeen, item.seenAt == nil {
                cache.local[index].seenAt = clock()
                save(); publish()
            }
            return item
        }
        guard let uid else { return nil }
        let fence = authority, revision = receiptClock
        openRequests += 1
        defer { if life == account { openRequests -= 1 } }
        var item: NotificationRow?
        var verifiedAt = clock()
        if !offline || cache.rows[id] == nil {
            do {
                let response: Item = try await client(uid).fetch(["action": "notice", "id": id])
                guard response.item.id == id else { return nil }
                item = response.item
                verifiedAt = clock()
            } catch is CancellationError { return nil }
            catch let InboxTransportError.response(failure) {
                if (400..<500).contains(failure.status) && failure.status != 429 {
                    guard fence == authority else { return nil }
                    if failure.status == 401 { revoke(where: nil) }
                    else {
                        cache.rows.removeValue(forKey: id); cache.verified.removeValue(forKey: id)
                        messageRows = nil
                        cache.optimisticReads.remove(id); save(); publish()
                    }
                    return nil
                }
            } catch {}
        }
        let fromCache = item == nil
        if fromCache, let verified = cache.verified[id], verified + 300_000 > clock() {
            item = cache.rows[id]
            verifiedAt = verified
        }
        guard fence == authority, (revisionsByID[id] ?? 0) <= revision, var item else { return nil }
        item.seenAt = item.seenAt ?? exactSeenByID[id] ?? acknowledgement.seen[id] ?? cache.rows[id]?.seenAt
        if markSeen, item.seenAt == nil { _ = await enqueue(NotificationMutation(id)) }
        guard !Task.isCancelled, fence == authority, (revisionsByID[id] ?? 0) <= revision,
              verifiedAt + 300_000 > clock(), !fromCache || cache.rows[id] != nil else { return nil }
        return item
    }

    func markOpened(_ id: String) async {
        guard ready, NotificationRow.validID(id) else { return }
        if let index = cache.local.firstIndex(where: { $0.id == id }) {
            if cache.local[index].seenAt == nil {
                cache.local[index].seenAt = clock()
                save(); publish()
            }
            return
        }
        guard uid != nil, !accountDenied, cache.rows[id]?.seenAt == nil, acknowledgement.seen[id] == nil else { return }
        _ = await enqueue(NotificationMutation(id))
    }

    @discardableResult
    func observe(_ ref: InboxRef, messageID: String) async -> Bool {
        guard ready, uid != nil, !accountDenied, ref.valid, InboxRef.safe(messageID) else { return false }
        return await enqueue(NotificationMutation(messageID, ref: ref))
    }

    func retainedLocalNotices(key: String) async -> [NotificationRow] {
        let life = account
        guard cache.local.contains(where: { $0.key == key }) else { return [] }
        while life == account, activeSave, !Task.isCancelled {
            await withCheckedContinuation { cacheSaveWaiters.append($0) }
        }
        guard life == account, !Task.isCancelled else { return [] }
        let cutoff = clock() - 2_592_000_000
        return savedCache?.local.filter { $0.key == key && $0.lastActivityAt >= cutoff } ?? []
    }

    private func finishWaitingForCacheSave() {
        let waiters = cacheSaveWaiters
        cacheSaveWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
    }

    func insertLocal(_ row: NotificationRow) {
        guard ready else { deferredLocal.append(.insert(row)); return }
        guard row.lastActivityAt >= startAt, !cache.local.contains(where: { $0.id == row.id }) else { return }
        cache.local.insert(row, at: 0)
        cache.local = Array(cache.local.prefix(1_000))
        save(); publish()
    }

    func reconcileLocalActions(active: [String: Set<String>], rows: [NotificationRow]) {
        guard !active.isEmpty || !rows.isEmpty else { return }
        guard ready else { deferredLocal.append(.reconcileActions(active, rows)); return }
        var changed = false
        for index in cache.local.indices where cache.local[index].result == "pending" {
            let row = cache.local[index]
            guard let id = row.localActionID, let current = active[row.key], !current.contains(id) else { continue }
            cache.local[index].result = "processed"
            cache.local[index].seenAt = row.seenAt ?? clock()
            changed = true
        }
        var existing = Set(cache.local.map(\.id))
        let added = rows.filter { $0.lastActivityAt >= startAt && existing.insert($0.id).inserted }
        if !added.isEmpty {
            cache.local = Array((added + cache.local).prefix(1_000))
            changed = true
        }
        if changed { save(); publish() }
    }

    private func enqueue(_ mutation: NotificationMutation) async -> Bool {
        guard let disk else { return false }
        let life = account
        guard !queued.contains(mutation) else { return admitted.contains(mutation) }
        guard nextID < Int64.max - 1 else { return false }
        var candidate = max(nextID + 1, clock())
        while acknowledgement.unresolved?.contains(candidate) == true && candidate < Int64.max { candidate += 1 }
        guard candidate < Int64.max else { return false }
        queued.insert(mutation)
        nextID = candidate
        let op = NotificationOperation(id: nextID, mutation: mutation)
        queue.append(op)
        return await persist(op, disk: disk, life: life)
    }

    // Visible messages often have no notice. Reuse the lookup across observations
    // until the set of loaded rows or their source identities changes.
    private func receiptIDs(_ mutation: NotificationMutation) -> [String] {
        guard mutation.key != nil else { return [mutation.target] }
        if messageRows == nil {
            var index: [NotificationMutation: [String]] = [:]
            for row in cache.rows.values {
                guard let message = row.messageId, let ref = row.ref else { continue }
                index[NotificationMutation(message, ref: ref), default: []].append(row.id)
            }
            messageRows = index
        }
        return messageRows?[mutation] ?? []
    }

    private func unread(_ id: String) -> Bool {
        guard let row = cache.rows[id] else { return false }
        return row.seenAt == nil
    }

    private func persist(_ op: NotificationOperation, disk: NotificationDisk, life: Int) async -> Bool {
        guard life == account, ready else { return false }
        let fence = authority, revision = receiptClock
        let candidates = receiptIDs(op.mutation).filter(unread)
        do { try await disk.run { try disk.add(op) } }
        catch {
            if life == account { pendingWrites[op.id] = op; retryStorage() }
            return false
        }
        guard life == account else { return false }
        durable.insert(op.id); admitted.insert(op.mutation); pendingWrites.removeValue(forKey: op.id)
        if (listenerReady || cache.countAt.map({ $0 + 300_000 > clock() }) == true),
           fence == authority, revision == receiptClock, op.id > cache.countIncludesOperationsThrough {
            let before = cache.optimisticReads.count
            for id in candidates {
                if let row = cache.rows[id], row.seenAt == nil { cache.optimisticReads.insert(id) }
            }
            if before != cache.optimisticReads.count { save() }
        }
        // A matching row can arrive while the disk write is in flight. Only
        // the original candidates qualify for an optimistic badge deduction.
        if receiptIDs(op.mutation).contains(where: unread) { publish() }
        drain()
        return true
    }

    private func drain(delay: Duration = .milliseconds(50)) {
        guard ready, let uid, let disk, writeTask == nil, let head = queue.first, durable.contains(head.id),
              syncEnabled else { return }
        let life = account
        writeTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, life == account else { return }
            var wait = false
            defer {
                if life == account {
                    writeTask = nil
                    drain(delay: wait ? .seconds(5) : .milliseconds(50))
                }
            }
            var sent = false, changedRows = false, reconcile = false
            while !Task.isCancelled && life == account {
                let batch = NotificationOperation.batch(queue, durable: durable)
                guard !batch.isEmpty else { break }
                var receipts: [NotificationReceipt] = []
                do {
                    let result: Seen = try await client(uid).fetch(NotificationOperation.command(batch))
                    receipts = result.seen
                } catch {
                    guard life == account, !Task.isCancelled else { return }
                    if case let InboxTransportError.response(failure) = error, [400, 403, 404, 409, 410].contains(failure.status) {
                        // A terminal authority verdict retires the attempted operation.
                    } else { wait = true; break }
                }
                guard life == account, !Task.isCancelled else { return }
                let confirmed = receipts, now = clock()
                // An exact source receipt can arrive before history. Never infer a decrement
                // from a receipt: the event may not have generated a notification.
                let previous = acknowledgement
                do {
                    let checkpoint = try await disk.run { try disk.acknowledge(batch, seen: confirmed, now: now) }
                    guard life == account, !Task.isCancelled else { return }
                    acknowledgement = checkpoint
                } catch {
                    guard life == account, !Task.isCancelled else { return }
                    storageFailed = true; wait = true; break
                }
                if pendingWrites.isEmpty && storageRetry == nil { storageFailed = acknowledgement.unresolved?.isEmpty == false }
                queue.removeFirst(batch.count)
                if queue.isEmpty { queue = [] }
                for op in batch {
                    queued.remove(op.mutation); admitted.remove(op.mutation)
                    durable.remove(op.id)
                }
                var targets = Set(confirmed.map(\.id))
                for op in batch { targets.formUnion(receiptIDs(op.mutation)) }
                var matched = false
                for id in targets where cache.rows[id] != nil {
                    matched = true
                    if let seenAt = acknowledgement.seen[id] {
                        if cache.rows[id]?.seenAt == nil { cache.rows[id]?.seenAt = seenAt }
                    } else {
                        cache.optimisticReads.remove(id)
                        changedIDs.insert(id)
                    }
                }
                if !confirmed.isEmpty { receiptVersion += 1 }
                if listenerReady && confirmed.contains(where: { receipt in
                    let id = receipt.id
                    guard previous.seen[id] == nil, acknowledgement.seen[id] != nil else { return false }
                    return InboxReadPolicy.needsTally(count: cache.count, acknowledged: true,
                                                      discounted: cache.optimisticReads.contains(id))
                }) {
                    reconcile = true
                }
                if !listenerReady { receiptClock += 1 }
                if matched {
                    coalesceHiddenChanges()
                    changedRows = true
                    save()
                }
                sent = true
            }
            if sent {
                if !listenerReady { listenerUnavailable(); wantsHead = isShown }
                else if reconcile && !accountDenied { wantsCount = true }
                if changedRows { publish() }
                startRead()
            }
        }
    }

    private func save() {
        guard ready, let disk else { return }
        dirty = true
        guard !activeSave else { return }
        dirty = false; activeSave = true
        let snapshot = cache, previous = savedCache, life = account
        disk.submit({ try disk.save(snapshot, previous: previous) }) { [weak self] result in
            guard let self, account == life else { return }
            activeSave = false
            defer { finishWaitingForCacheSave() }
            if case .failure = result { dirty = true; retryStorage() }
            else {
                savedCache = snapshot
                if dirty { save() }
            }
        }
    }

    private func retryStorage() {
        storageFailed = true
        guard storageRetry == nil, let disk else { return }
        let life = account
        storageRetry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard let self, life == account, !Task.isCancelled else { return }
            storageRetry = nil
            storageFailed = acknowledgement.unresolved?.isEmpty == false
            if dirty { save() }
            let writes = pendingWrites.values.sorted { $0.id < $1.id }
            for op in writes {
                guard life == account, !Task.isCancelled else { return }
                guard pendingWrites[op.id] != nil else { continue }
                _ = await persist(op, disk: disk, life: life)
            }
        }
    }

    private func matches(_ row: NotificationRow, any operations: Set<NotificationMutation>) -> Bool {
        operations.contains(NotificationMutation(row.id)) ||
            row.messageId.map({ operations.contains(NotificationMutation($0, ref: row.ref)) }) == true
    }

    private func publish() {
        let now = clock()
        let visible = cache.rows.values.filter { listenerReady || (cache.verified[$0.id] ?? 0) + 300_000 > now }
        let visibleItems = (visible.map { row in
            var value = row
            if value.seenAt == nil && (cache.optimisticReads.contains(row.id) || matches(row, any: admitted)) {
                value.seenAt = 0
            }
            return value
        } + cache.local).sorted {
            $0.lastActivityAt == $1.lastActivityAt ? $0.id < $1.id : $0.lastActivityAt > $1.lastActivityAt
        }
        if items != visibleItems {
            items = visibleItems
            groups = stableNotificationGroups(visibleItems, previous: groups)
        }
        let authorizedCount = listenerReady || cache.countAt.map({ $0 + 300_000 > now }) == true ? cache.count : 0
        let updated = max(0, authorizedCount - cache.optimisticReads.count) + cache.local.filter { $0.seenAt == nil }.count
        if count != updated { count = updated }
        if ready, (uid == nil || cache.countAt != nil || listenerReady || !cache.local.isEmpty || lastAppBadge != nil), lastAppBadge != updated {
            lastAppBadge = updated
            setAppBadge(updated)
        }
        hasMore = cache.next != nil && !offline
    }
}

func notificationGroups(_ rows: [NotificationRow]) -> [[NotificationRow]] {
    var groups: [[NotificationRow]] = []
    for row in rows {
        if let first = groups.last?.first, row.kind == "message", first.kind == "message",
           row.key.hasPrefix("team:"), row.key == first.key, row.generation == first.generation {
            groups[groups.count - 1].append(row)
        } else { groups.append([row]) }
    }
    return groups
}

struct NotificationGroup: Identifiable {
    let id: String
    let rows: [NotificationRow]
}

func stableNotificationGroups(_ rows: [NotificationRow], previous: [NotificationGroup]) -> [NotificationGroup] {
    let owners = Dictionary(uniqueKeysWithValues: previous.flatMap { group in group.rows.map { ($0.id, group.id) } })
    var used = Set<String>()
    return notificationGroups(rows).map { group in
        let match = group.lazy.compactMap { owners[$0.id] }.first { !used.contains($0) }
        let id = match ?? UUID().uuidString
        used.insert(id)
        return NotificationGroup(id: id, rows: group)
    }
}
