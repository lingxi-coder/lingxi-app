import CryptoKit
import FirebaseAuth
import FirebaseFirestore
import Foundation
import Security
import SQLite3

enum InboxTransportError: Error {
    case response(InboxAuthorityFailure)
    case invalidData

    var authority: InboxAuthorityFailure? {
        if case let .response(failure) = self, failure.authorityDenied { return failure }
        return nil
    }
}

@MainActor
struct InboxTransport {
    let uid: String

    func request<T: Decodable>(_ body: [String: Any], endpoint: String = "/v1/inbox") async throws -> T {
        guard let user = Auth.auth().currentUser, user.uid == uid else { throw CancellationError() }
        let token = try await user.getIDToken()
        var request = URLRequest(url: TeamsApiOrigin.endpoint(String(endpoint.drop(while: { $0 == "/" }))))
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await Self.session.data(for: request)
        guard uid == Auth.auth().currentUser?.uid, !Task.isCancelled else { throw CancellationError() }
        guard let http = response as? HTTPURLResponse else { throw InboxTransportError.invalidData }
        guard (200..<300).contains(http.statusCode) else {
            throw InboxTransportError.response(InboxAuthorityFailure(status: http.statusCode, data: data))
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    struct Ack: Decodable {}
    struct Item: Decodable { let item: InboxRow }
    struct Rows: Decodable, Sendable {
        let items: [InboxRow]
        let unchanged: [String]?
        let versions: [String: String]?
    }

    func inboxItems(_ keys: [String], known: [String: String]) async throws -> Rows {
        try await request(["action": "inboxItems", "keys": keys, "known": known])
    }
    struct AccountPreferences: Decodable {
        let dmReceipts: Bool
        let dmReceiptsRevision: Int?
    }
    struct AssistantSource: Decodable { let enabled: Bool; let generation: Int }
    struct TeamUnread: Decodable {
        struct Totals: Decodable {
            var count: Int
            var manualCount: Int
        }
        let byTeam: [String: Totals]
    }
    struct PeerReceipt: Decodable { let readThrough: Int? }
    struct ReadBatchStatus: Decodable {
        enum State: String, Decodable { case queued, running, complete, expired }
        let jobId: String
        let state: State
    }
    func noticeMessage(_ preview: InboxNotificationPreview) async throws -> TeamMessage? {
        let ref = preview.row.ref
        guard ref.kind != .assistant, preview.target.exclusiveBefore != nil else { return nil }
        var body: [String: Any] = [
            "action": "noticeMessage", "generation": ref.generation, "conversationId": ref.conversationId,
            "seq": preview.target.through, ref.kind == .service ? "serviceId" : "teamId": ref.sourceId
        ]
        if let messageID = preview.target.messageId { body["messageId"] = messageID }
        if let taskID = preview.target.taskId { body["taskId"] = taskID }
        let history: HostedServiceHistory = try await request(body, endpoint: "/v1/teams/messages")
        return history.messages.reversed().first { message in
            message.recalled != true && preview.target.matches(seq: message.seq, messageID: message.id,
                taskIDs: (message.taskIds ?? []) + (message.taskId.map { [$0] } ?? []))
        }
    }

    func noticeTask(_ preview: InboxNotificationPreview) async throws -> (TeamTask, String?)? {
        let ref = preview.row.ref
        guard ref.kind != .assistant, let taskId = preview.target.taskId else { return nil }
        func execute<T: Decodable>(_ action: String, _ payload: [String: Any]) async throws -> T {
            try await request([
                "schemaVersion": 1, "commandId": UUID().uuidString.lowercased(),
                ref.kind == .service ? "serviceId" : "teamId": ref.sourceId,
                "generation": ref.generation, "action": action, "payload": payload
            ], endpoint: "/v1/teams/messages")
        }
        let task: TeamTask = try await execute("getTask", ["taskId": taskId])
        guard task.taskId == taskId, task.conversationId == ref.conversationId else { return nil }
        guard ref.kind == .team, task.state == "awaiting_approval" else { return (task, nil) }
        let held: TeamHeldAnswer = try await execute("listHeldReplies", [
            "sharedBotIds": [task.sharedBotId], "conversationId": ref.conversationId
        ])
        return (task, held.replies.first(where: { $0.taskId == taskId && $0.sharedBotId == task.sharedBotId })?.text)
    }

    private static let session = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)

    struct OperationResult {
        var row: InboxRow?
        var source: AssistantSource?
        var accountPreferences: AccountPreferences?
    }

    func operation(_ operation: InboxOperation, privateNoticeVersions: InboxPrivateNoticeVersions = .init()) async throws -> OperationResult {
        var body: [String: Any] = [
            "action": operation.action.rawValue, "key": operation.key, "generation": operation.generation
        ]
        var binding: AssistantSource?
        switch operation.action {
        case .markRead:
            body["operationId"] = operation.id
            body["through"] = operation.through
            body["manualUnreadRevision"] = operation.manualUnreadRevision
            body["observedPendingActionRevision"] = operation.observedPendingActionRevision
            body["observedFailureRevision"] = operation.observedFailureRevision
            body["preserveManualUnread"] = operation.preserveManualUnread
        case .markUnread:
            body["operationId"] = operation.id
            body["expectedManualUnreadRevision"] = operation.expectedManualUnreadRevision
        case .preferences:
            body = try operation.preferenceRequest()
        case .peerReceipts:
            body = ["action": "accountPreferences", "dmReceipts": operation.enabled ?? false]
            body["expectedDMReceiptsRevision"] = operation.expectedDMReceiptsRevision
            body["operationId"] = operation.id
        case .assistantSync:
            guard let ref = InboxRef(key: operation.key, generation: operation.generation) else {
                throw InboxTransportError.invalidData
            }
            body = ["action": "assistantSource", "sourceId": ref.sourceId,
                    "sourceSecret": try sourceSecret(ref.sourceId), "enabled": operation.enabled ?? false]
            if let revision = operation.consentRevision { body["consentRevision"] = revision }
        case .assistantSummary:
            guard let ref = InboxRef(key: operation.key, generation: operation.generation), let summary = operation.summary else {
                throw InboxTransportError.invalidData
            }
            let activity = summary.activity
            let secret = try sourceSecret(ref.sourceId)
            var registration: [String: Any] = [
                "action": "assistantSource", "sourceId": ref.sourceId, "sourceSecret": secret, "enabled": true
            ]
            if let revision = operation.consentRevision { registration["consentRevision"] = revision }
            let source: AssistantSource = try await request(registration)
            guard source.enabled else { return OperationResult(source: source) }
            binding = source
            body = ["action": "assistantPublish", "sourceId": ref.sourceId,
                    "sourceSecret": secret, "conversationId": ref.conversationId,
                    "generation": source.generation, "baseline": activity.baselineCursor,
                    "sourceRevision": activity.sourceRevision, "sourceCursor": activity.cursor,
                    "lastActivityAt": activity.lastMeaningfulAt, "state": summary.state,
                    "pendingActionCount": activity.pendingActionCount, "sourceLabel": "iOS",
                    "previewKind": activity.previewKind.map { $0 as Any } ?? NSNull()]
            if let actions = activity.notificationActions {
                body["pendingActions"] = actions.map { ["id": $0.id, "kind": $0.kind.rawValue] }
            }
            if !privateNoticeVersions.isEmpty {
                body["privateNoticeVersions"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(privateNoticeVersions))
            }
            if let pendingAt = activity.pendingActionAt { body["pendingActionAt"] = pendingAt }
            if let revision = activity.pendingActionRevision { body["pendingActionRevision"] = revision }
            if let failureAt = activity.failureAt { body["failureAt"] = failureAt }
            if let revision = activity.failureRevision { body["failureRevision"] = revision }
            if let revision = operation.conversationConsentRevision { body["conversationConsentRevision"] = revision }
        case .assistantRemove:
            guard let ref = InboxRef(key: operation.key, generation: operation.generation),
                  let revision = operation.conversationConsentRevision else { throw InboxTransportError.invalidData }
            body = ["action": "assistantRemove", "sourceId": ref.sourceId,
                    "sourceSecret": try sourceSecret(ref.sourceId), "conversationId": ref.conversationId,
                    "generation": operation.generation, "sourceRevision": operation.sourceRevision ?? 0,
                    "conversationConsentRevision": revision]
        }
        switch operation.action {
        case .markRead, .markUnread, .preferences:
            let result: Item = try await request(body)
            return OperationResult(row: result.item.valid ? result.item : nil)
        case .assistantSync:
            let source: AssistantSource = try await request(body)
            return OperationResult(source: source)
        case .peerReceipts:
            return OperationResult(accountPreferences: try await request(body))
        case .assistantSummary, .assistantRemove:
            let _: Ack = try await request(body)
            return OperationResult(source: binding)
        }
    }

    private func sourceSecret(_ sourceID: String) throws -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "com.lingxi.code") + ".inbox-source",
            kSecAttrAccount as String: InboxFiles.accountKey(uid) + "." + sourceID,
            kSecAttrSynchronizable as String: false
        ]
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { _, new in new } as CFDictionary, &value)
        if status == errSecSuccess, let data = value as? Data, let secret = String(data: data, encoding: .utf8) { return secret }
        guard status == errSecItemNotFound else { throw InboxTransportError.invalidData }
        let secret = PushInstallationIdentity.create().secret
        let attributes: [String: Any] = [
            kSecValueData as String: Data(secret.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        guard SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil) == errSecSuccess else {
            throw InboxTransportError.invalidData
        }
        return secret
    }
}

/// Each conversation has its own protected file. Saving a draft never serializes inbox operations.
actor InboxDraftFiles {
    struct Entry: Codable, Sendable {
        let key: String
        let value: Data?
    }
    private let root: URL
    init(root: URL = URL.applicationSupportDirectory.appending(path: "UnifiedInbox")) { self.root = root }

    private func folder(_ uid: String) -> URL {
        root.appending(path: InboxFiles.accountKey(uid)).appending(path: "drafts", directoryHint: .isDirectory)
    }

    func load(_ uid: String) throws -> [String: Data] {
        let directory = folder(uid)
        guard FileManager.default.fileExists(atPath: directory.path) else { return [:] }
        var values: [String: Data] = [:]
        for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            where file.pathExtension == "draft" {
            let entry = try JSONDecoder().decode(Entry.self, from: Data(contentsOf: file))
            guard InboxFiles.accountKey(entry.key) == file.deletingPathExtension().lastPathComponent else { continue }
            values[entry.key] = entry.value
        }
        return values
    }

    func write(_ changes: [Entry], uid: String) throws {
        let directory = folder(uid)
        for entry in changes {
            let file = directory.appending(path: InboxFiles.accountKey(entry.key) + ".draft")
            if entry.value != nil {
                try InboxFiles.write(JSONEncoder().encode(entry), to: file)
            } else if FileManager.default.fileExists(atPath: file.path) {
                try FileManager.default.removeItem(at: file)
            }
        }
    }
}

/// A single writer preserves delete-after-save ordering even across rapid sign-out and re-entry.
@MainActor
final class InboxDrafts {
    private let files: InboxDraftFiles
    private var uid: String?
    private var epoch = 0
    private var values: [String: Data] = [:]
    private var pending = Set<String>()
    private var debounce: Task<Void, Never>?
    private var writer: Task<Bool, Never>?
    private var editedUntilRestored: Set<String>?
    var failed: (() -> Void)?

    init(files: InboxDraftFiles = InboxDraftFiles()) { self.files = files }

    func select(_ owner: String?) {
        flush()
        epoch &+= 1
        uid = owner
        values = [:]
        pending = []
        editedUntilRestored = owner == nil ? nil : []
    }

    func restore() async throws {
        guard let uid else { return }
        let current = epoch
        _ = await writer?.value
        guard current == epoch else { return }
        let loaded = try await files.load(uid)
        guard current == epoch else { return }
        for (key, value) in loaded where editedUntilRestored?.contains(key) == false { values[key] = value }
        editedUntilRestored = nil
    }

    func draft(for key: String) -> Data? { values[key] }

    @discardableResult
    func save(_ value: Data?, for key: String) -> Bool {
        guard uid != nil, value != values[key] || (value == nil && editedUntilRestored?.contains(key) == false) else { return false }
        editedUntilRestored?.insert(key)
        values[key] = value
        pending.insert(key)
        debounce?.cancel()
        debounce = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            self?.flush()
        }
        return true
    }

    @discardableResult
    func flush() -> Task<Bool, Never>? {
        debounce?.cancel()
        debounce = nil
        guard let uid, !pending.isEmpty else { return writer }
        let current = epoch, previous = writer, files = self.files
        let batch = pending.map { InboxDraftFiles.Entry(key: $0, value: values[$0]) }
        pending = []
        let work = Task { [weak self] in
            _ = await previous?.value
            do { try await files.write(batch, uid: uid); return true }
            catch {
                guard let self, current == self.epoch else { return false }
                for entry in batch where self.values[entry.key] == entry.value { self.pending.insert(entry.key) }
                self.failed?()
                return false
            }
        }
        writer = work
        return work
    }
}

/// One account, one serialized connection. The old JSON file is imported
/// inside the first transaction. Until commit succeeds it remains authoritative.
final class InboxOperationJournal: @unchecked Sendable {
    private let lock = NSLock()
    private let legacyURL: URL
    private var connection: OpaquePointer?
    private var revision: Int64 = -1
    init(legacyURL: URL) { self.legacyURL = legacyURL }
    deinit { if let connection { sqlite3_close(connection) } }

    private func open() throws {
        if connection != nil { return }
        let directory = legacyURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var db: OpaquePointer?
        var flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE
        #if os(iOS)
        flags |= SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION
        #endif
        guard sqlite3_open_v2(directory.appendingPathComponent("outbox.sqlite").path, &db, flags, nil) == SQLITE_OK else {
            if let db { sqlite3_close(db) }
            throw InboxStorageError.invalidJournal
        }
        connection = db
        do {
            try execute("PRAGMA synchronous = FULL")
            try execute("CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, body BLOB NOT NULL)")
            try execute("CREATE TABLE IF NOT EXISTS operation (position INTEGER PRIMARY KEY, body BLOB NOT NULL)")
            try execute("CREATE TABLE IF NOT EXISTS generation (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)")
            try execute("INSERT OR IGNORE INTO generation VALUES (1, 0)")
        } catch {
            sqlite3_close(db)
            connection = nil
            throw error
        }
    }

    private func execute(_ sql: String, data: Data? = nil, row: ((OpaquePointer) throws -> Void)? = nil) throws {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(connection, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw InboxStorageError.invalidJournal
        }
        defer { sqlite3_finalize(statement) }
        if let data {
            let status = data.withUnsafeBytes { buffer in
                sqlite3_bind_blob64(statement, 1, buffer.baseAddress, UInt64(buffer.count), unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            }
            guard status == SQLITE_OK else { throw InboxStorageError.invalidJournal }
        }
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_DONE: return
            case SQLITE_ROW: try row?(statement)
            default: throw InboxStorageError.invalidJournal
            }
        }
    }

    private func transaction<T>(_ body: () throws -> T) throws -> T {
        try open()
        try execute("BEGIN IMMEDIATE")
        do {
            let result = try body()
            try execute("COMMIT")
            return result
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    private static func data(_ statement: OpaquePointer) throws -> Data {
        guard let bytes = sqlite3_column_blob(statement, 1) else { throw InboxStorageError.invalidJournal }
        return Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, 1)))
    }

    private func metadata(_ state: InboxAccountState) -> InboxAccountState {
        var copy = state
        copy.queue = []
        return copy
    }

    private func write(_ state: InboxAccountState, replacing old: InboxAccountState?) throws {
        if old.map(metadata) != metadata(state) {
            try execute("INSERT OR REPLACE INTO account VALUES (1, ?)", data: JSONEncoder().encode(metadata(state)))
        }
        let queue = state.queue
        if queue.rebuilt || old == nil { try execute("DELETE FROM operation") }
        let changes = queue.rebuilt || old == nil ? Array(queue.indices) : queue.changed.sorted()
        for position in changes {
            if queue.indices.contains(position) {
                try execute("INSERT OR REPLACE INTO operation VALUES (\(position), ?)", data: queue.encoded(at: position))
            } else {
                try execute("DELETE FROM operation WHERE position = \(position)")
            }
        }
    }

    func load() throws -> InboxAccountState {
        lock.lock(); defer { lock.unlock() }
        var version: Int64 = -1
        var importedBytes: Data?
        let state: InboxAccountState = try transaction {
            try execute("SELECT version FROM generation WHERE id = 1") { version = sqlite3_column_int64($0, 0) }
            guard version >= 0 else { throw InboxStorageError.invalidJournal }
            let decoder = JSONDecoder()
            var loaded: InboxAccountState?
            try execute("SELECT id, body FROM account WHERE id = 1") {
                loaded = try decoder.decode(InboxAccountState.self, from: Self.data($0))
            }
            if var loaded {
                guard loaded.queue.isEmpty else { throw InboxStorageError.invalidJournal }
                try execute("SELECT position, body FROM operation ORDER BY position") { statement in
                    let data = try Self.data(statement)
                    try loaded.queue.restore(decoder.decode(InboxOperation.self, from: data), data: data,
                                             position: Int(sqlite3_column_int64(statement, 0)))
                }
                loaded.queue.markPersisted()
                return loaded
            }
            guard version == 0 else { throw InboxStorageError.invalidJournal }
            var imported: InboxAccountState
            do {
                let bytes = try Data(contentsOf: legacyURL)
                imported = try decoder.decode(InboxAccountState.self, from: bytes)
                importedBytes = bytes
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
                imported = InboxAccountState()
            }
            try write(imported, replacing: nil)
            imported.queue.markPersisted()
            return imported
        }
        revision = version
        // Only retire the bytes this transaction actually imported. A later
        // launch can find a separate state.json restored by a backup or downgrade.
        if let importedBytes, (try? Data(contentsOf: legacyURL)) == importedBytes {
            _ = unlink(legacyURL.path)
        }
        return state
    }

    func save(_ candidate: InboxAccountState, replacing old: InboxAccountState) throws {
        lock.lock(); defer { lock.unlock() }
        guard revision >= 0 else { throw InboxStorageError.invalidJournal }
        try transaction {
            try execute("UPDATE generation SET version = version + 1 WHERE id = 1 AND version = \(revision)")
            guard sqlite3_changes(connection) == 1 else { throw InboxStorageError.invalidJournal }
            try write(candidate, replacing: old)
        }
        revision += 1
    }
}

struct InboxFiles: Sendable {
    static let cacheBudget = 4 * 1024 * 1024
    private let journal: InboxOperationJournal
    let cacheURL: URL?

    init(uid: String?) {
        let component = Self.accountKey(uid ?? "guest")
        journal = InboxOperationJournal(legacyURL: URL.applicationSupportDirectory.appending(path: "UnifiedInbox/" + component + "/state.json"))
        cacheURL = URL.cachesDirectory.appending(path: "UnifiedInbox/" + component + "/rows.json")
    }

    static func accountKey(_ account: String) -> String {
        SHA256.hash(data: Data(account.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func load() throws -> InboxAccountState { try journal.load() }

    func cached(now: Int64) -> [InboxCachedRow] {
        guard let cacheURL, let values = try? Data(contentsOf: cacheURL), values.count <= Self.cacheBudget else { return [] }
        return (try? JSONDecoder().decode([InboxCachedRow].self, from: values))?.filter { $0.isAuthorized(at: now) } ?? []
    }

    func save(_ state: InboxAccountState, replacing old: InboxAccountState) throws {
        try journal.save(state, replacing: old)
    }

    static func encodeCache(_ rows: [InboxCachedRow], budget: Int = cacheBudget) -> Data {
        let encoder = JSONEncoder()
        var data = Data("[".utf8)
        // Preserve the original conservative budget of brackets plus one separator per row.
        var bytes = 2
        for row in rows {
            guard let encoded = try? encoder.encode(row) else { continue }
            bytes += encoded.count + 1
            if bytes > budget { break }
            if data.count > 1 { data.append(UInt8(ascii: ",")) }
            data.append(encoded)
        }
        data.append(UInt8(ascii: "]"))
        return data
    }

    func saveCache(_ rows: [InboxCachedRow]) {
        guard let cacheURL, (try? Self.write(Self.encodeCache(rows), to: cacheURL)) != nil else { return }
        let root = cacheURL.deletingLastPathComponent().deletingLastPathComponent()
        let folders = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        let entries = folders.compactMap { folder -> (URL, Int, Date)? in
            let file = folder.appending(path: "rows.json")
            guard let values = try? file.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
                  let bytes = values.fileSize, let date = values.contentModificationDate else { return nil }
            return (file, bytes, date)
        }
        var totalBytes = entries.reduce(0) { $0 + $1.1 }
        for (file, size, _) in entries.sorted(by: { $0.2 < $1.2 }) where totalBytes > Self.cacheBudget && file != cacheURL {
            if (try? FileManager.default.removeItem(at: file)) != nil { totalBytes -= size }
        }
    }

    static func write(_ data: Data, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
