import CryptoKit
import Foundation

/// Durable ownership of a team task, starting before the first network grant.
/// Never persist the source chat, model credentials or private persona.
/// Recoveries re-read source text under the server's current membership.
struct MobileTeamBotWait: Codable {
    typealias Work = MobileTeamBotWork

    struct Source: Codable {
        let authority: String
        let task: Work.Request
        let watermark: Int
        let partition: String?
        let hasFiles: Bool
        // Only a delegation has these fields. Keeping the same coding keys
        // preserves the source digest for existing waiting tasks.
        var waitId: String?
        var target: String?
        var question: String?
        var isInitial: Bool { waitId == nil && target == nil && question == nil }

        func allowsRecovery(durableWait: Bool, delegateTo: [String]) -> Bool {
            if isInitial { return true }
            guard durableWait, let target, let waitId, let question else { return false }
            return !waitId.isEmpty && !question.isEmpty && delegateTo.contains(target)
        }

        var step: String { task.taskId + "/delegate/1" }
        var delegationID: String {
            get throws { try MobileTeamBotWait.hash(["delegation", task.taskId, step]) }
        }

        func check(_ current: Work.Request) throws {
            guard task.eligible, current.taskId == task.taskId, current.requester == task.requester,
                  current.sharedBotId == task.sharedBotId, current.conversationId == task.conversationId,
                  (current.optional == true) == (task.optional == true), current.delegation == task.delegation,
                  current.messageId == nil || current.messageId == task.messageId,
                  current.messageSeq == nil || current.messageSeq == task.messageSeq
            else { throw Work.Failure.invalidTask }
        }
    }

    /// The server returns the handoff only in prepareTask and continueTask.
    /// Never substitute a chat message for a withheld, failed or late answer.
    struct Result: Codable, Equatable {
        struct Reply: Codable, Equatable {
            let targetBotId: String
            let outcome: String
            let delegationId, text, code: String?
        }
        let waitId: String
        let delegation: Reply

        func checked(for source: Source, resume: Work.Request.Resume?) throws -> Work.Prompt.Delegation {
            let reply = delegation
            guard waitId == source.waitId, reply.targetBotId == source.target,
                  resume == nil || resume?.waitId == waitId else { throw Work.Failure.invalidTask }
            if reply.outcome == "refused" {
                guard reply.delegationId == nil, let code = reply.code, !code.isEmpty, code.utf8.count <= 128,
                      resume == nil || (resume?.refusal == code && resume?.target == source.target && resume?.delegation == nil)
                else { throw Work.Failure.invalidTask }
            } else {
                let id = try source.delegationID
                guard reply.delegationId == id, reply.code == nil,
                      resume == nil || (resume?.delegation == id && resume?.refusal == nil),
                      ["done", "failed", "detached", "cancelled", "withheld"].contains(reply.outcome)
                else { throw Work.Failure.invalidTask }
            }
            if reply.outcome == "done" {
                guard let text = reply.text, text.utf8.count <= 7 * 1024, !text.utf8.contains(0)
                else { throw Work.Failure.invalidTask }
            } else if reply.text != nil { throw Work.Failure.invalidTask }
            return .init(target: reply.targetBotId, sent: reply.outcome != "refused",
                         outcome: reply.outcome, text: reply.text)
        }
    }

    /// When a receipt is lost, a new worker can prove the grant with exactly
    /// this nonce, or continue a superseded host grant at the next epoch.
    struct Attempt: Codable {
        let expectedEpoch: Int
        let accountEpoch: Int
        let nonce: String
        let reason: String
    }
    struct Delivery: Codable {
        let finishedAt: Int
        let text: String
        let success: Bool
    }
    enum State: Codable {
        case starting(nonce: String)
        case pausing(pausedAt: Int, accountEpoch: Int)
        case waiting(expiresAt: Int, holdsUntil: Int)
        case continuing(Attempt)
        case admitted
        case dispatched
        case delivering(Delivery)
    }
    let source: Source
    let checkpointDigest: String
    var epoch: Int
    var permitID: String
    var deadline: Int
    var startedAt: Int
    var answer: Result?
    var state: State

    /// A start acknowledgement is not replayable. Persist its nonce and the
    /// candidate permit before sending. Only the service can accept that permit.
    init(starting source: Source, nonce: String, permitID: String) throws {
        guard source.isInitial, !nonce.isEmpty else { throw Work.Failure.invalidTask }
        self.source = source
        checkpointDigest = try Self.hash(source)
        epoch = 1
        self.permitID = permitID
        deadline = source.task.deadline
        startedAt = 0
        state = .starting(nonce: nonce)
    }

    init(source: Source, permitID: String, deadline: Int, accountEpoch: Int, pausedAt: Int) throws {
        self.source = source
        self.checkpointDigest = try Self.hash(source)
        self.epoch = 1
        self.permitID = permitID
        self.deadline = deadline
        self.startedAt = deadline - 300_000
        self.state = .pausing(pausedAt: pausedAt, accountEpoch: accountEpoch)
    }

    /// A fresh start may still be queued when the server never saw our
    /// request. Re-use the same nonce if that start is still in flight.
    var startNonce: String? {
        if case .starting(let nonce) = state, source.isInitial { return nonce }
        return nil
    }

    mutating func dispatched(deadline: Int, startedAt: Int) {
        self.deadline = deadline
        self.startedAt = startedAt
        state = .dispatched
    }

    func completed(_ text: String?, at time: Int, fallback: String) throws -> Self {
        guard time <= deadline, startedAt <= deadline else { throw Work.Failure.invalidTask }
        var next = self
        next.state = .delivering(.init(finishedAt: max(time, startedAt), text: text ?? fallback, success: text != nil))
        return next
    }

    /// An overdue running task appears as interrupted to readers. A result
    /// completed on time is still deliverable with its original permit.
    func savedDelivery(for status: Work.Request) throws -> Delivery? {
        try source.check(status)
        guard case .delivering(let delivery) = state,
              status.state == "running" || status.state == "interrupted",
              status.epoch == epoch, status.deadline == deadline,
              delivery.finishedAt >= startedAt, delivery.finishedAt <= deadline else { return nil }
        return delivery
    }

    static func hash<T: Encodable>(_ value: T) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return SHA256.hash(data: try encoder.encode(value)).map { String(format: "%02x", $0) }.joined()
    }

    func commandID(_ action: String, accountEpoch: Int) throws -> String {
        try Self.hash([action, checkpointDigest, String(epoch), String(accountEpoch)])
    }

    struct PauseReceipt: Decodable {
        let taskId, waitId, state: String
        let expiresAt, holdsUntil: Int?
    }

    struct DetachReceipt: Decodable {
        let taskId, state: String
    }

    /// A background visit may have only one queue read. Save the pause before
    /// following a refusal or a timeout. Only prepareTask can supply the result,
    /// including when the other Bot answered just before detachDelegation.
    @MainActor
    func requeued(now: Int, after pause: PauseReceipt? = nil,
                  save: (Self) async throws -> Void,
                  detach: (String) async throws -> DetachReceipt) async throws -> Self? {
        guard let waitID = source.waitId else { throw Work.Failure.invalidTask }
        var record = self
        if let pause {
            guard case .pausing = state, pause.taskId == source.task.taskId, pause.waitId == waitID,
                  ["queued", "waiting"].contains(pause.state), let expiry = pause.expiresAt,
                  let until = pause.holdsUntil, expiry > 0, expiry <= until else { throw Work.Failure.invalidTask }
            record.state = .waiting(expiresAt: expiry, holdsUntil: until)
            record.deadline = until
            try await save(record)
        }
        guard case .waiting(let expiry, let until) = record.state else { throw Work.Failure.invalidTask }
        guard now < until else { return nil }
        if pause?.state == "queued" { return record }
        guard now >= expiry else { return nil }
        let receipt = try await detach(waitID)
        guard receipt.taskId == source.task.taskId else { throw Work.Failure.invalidTask }
        return receipt.state == "queued" ? record : nil
    }

    /// Authority is a deterministic digest of the whole signed-in publication
    /// except its rotating account epoch. Credentials are never serialized.
    struct Store {
        let authority: String
        let root: URL
        enum Operation { case open, enumerate, read, save, remove }
        private let observe: (@Sendable (Operation) -> Void)?
        private struct Entry: Codable {
            let record: MobileTeamBotWait
            let digest: String
        }

        init(authority: String, base: URL? = nil, observe: (@Sendable (Operation) -> Void)? = nil) throws {
            self.observe = observe
            observe?(.open)
            let fm = FileManager.default
            let support = try base ?? fm.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                             appropriateFor: nil, create: true)
            self.authority = authority
            var folder = support.appendingPathComponent("PersonalBotWaits", isDirectory: true)
            try fm.createDirectory(at: folder, withIntermediateDirectories: true)
            var attributes = URLResourceValues()
            attributes.isExcludedFromBackup = true
            try folder.setResourceValues(attributes)
            root = folder.appendingPathComponent(try MobileTeamBotWait.hash(authority), isDirectory: true)
            try fm.createDirectory(at: root, withIntermediateDirectories: true)
        }

        private func file(_ task: String) throws -> URL {
            root.appendingPathComponent(try MobileTeamBotWait.hash(task)).appendingPathExtension("json")
        }

        func load() throws -> [MobileTeamBotWait] {
            observe?(.enumerate)
            let urls = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys:
                [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey], options: [.skipsHiddenFiles])
            return try urls.compactMap(read)
        }

        func load(taskID: String) throws -> MobileTeamBotWait? {
            try read(file(taskID))
        }

        private func read(_ url: URL) throws -> MobileTeamBotWait? {
            guard url.pathExtension == "json" else { return nil }
            observe?(.read)
            let data: Data
            do {
                let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
                guard info.isRegularFile == true, info.isSymbolicLink != true, (info.fileSize ?? Int.max) <= 256 * 1024
                else { return nil }
                data = try Data(contentsOf: url)
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
                return nil
            }
            guard let entry = try? JSONDecoder().decode(Entry.self, from: data),
                  entry.digest == (try? MobileTeamBotWait.hash(entry.record)) else { return nil }
            let record = entry.record
            guard record.source.authority == authority, record.epoch > 0, record.epoch < 9_007_199_254_740_991,
                  record.source.task.eligible, record.source.watermark > 0,
                  record.checkpointDigest == (try? MobileTeamBotWait.hash(record.source)),
                  url.lastPathComponent == (try? file(record.source.task.taskId).lastPathComponent)
            else { return nil }
            return record
        }

        func save(_ record: MobileTeamBotWait) throws {
            observe?(.save)
            guard record.source.authority == authority, record.checkpointDigest == (try MobileTeamBotWait.hash(record.source))
            else { throw Work.Failure.invalidTask }
            let data = try JSONEncoder().encode(Entry(record: record, digest: MobileTeamBotWait.hash(record)))
            guard data.count <= 256 * 1024 else { throw Work.Failure.invalidTask }
            var options: Data.WritingOptions = [.atomic]
            #if os(iOS)
            options.insert(.completeFileProtectionUntilFirstUserAuthentication)
            #endif
            try data.write(to: file(record.source.task.taskId), options: options)
        }

        struct Cancellation: Decodable {
            let taskId: String
            let state: String
        }

        func remove(_ record: MobileTeamBotWait) throws {
            guard record.source.authority == authority else { throw Work.Failure.invalidTask }
            observe?(.remove)
            try FileManager.default.removeItem(at: file(record.source.task.taskId))
        }
    }

    /// The host enqueues from the main actor. All file access and mutable
    /// inspection state are confined to the publication's serial queue. A
    /// replacement worker queues its initial read behind any final writes.
    final class Journal: @unchecked Sendable {
        private struct Lane { weak var queue: DispatchQueue? }
        @MainActor private static var lanes: [String: Lane] = [:]
        private let queue: DispatchQueue
        let authority: String
        private let open: @Sendable () throws -> Store
        private var storage: Store?

        private struct Inspection {
            let deadline: Int
            let waiting: Bool
            var due: Int

            init(_ ticket: MobileTeamBotWait, now: Int?) {
                deadline = ticket.deadline
                if case .waiting(let expiry, _) = ticket.state {
                    waiting = true
                    due = now.map { min(expiry, $0 + 30_000) } ?? 0
                } else {
                    waiting = false
                    due = 0
                }
            }
        }
        private var index: [String: Inspection] = [:]
        private var loaded = false
        private var earliest = Int.max

        @MainActor
        init(authority: String, base: URL? = nil, observe: (@Sendable (Store.Operation) -> Void)? = nil) {
            self.authority = authority
            Self.lanes = Self.lanes.filter { $0.value.queue != nil }
            queue = Self.lanes[authority]?.queue ?? DispatchQueue(label: "com.lingxi.ios.team-bot-waits", qos: .utility)
            Self.lanes[authority] = Lane(queue: queue)
            open = { try Store(authority: authority, base: base, observe: observe) }
        }

        private func store() throws -> Store {
            if let storage { return storage }
            let value = try open()
            storage = value
            return value
        }

        @MainActor
        private func perform<T: Sendable>(_ work: @escaping @Sendable (Store) throws -> T) async throws -> T {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                queue.async { [self] in
                    do { continuation.resume(returning: try work(store())) }
                    catch { continuation.resume(throwing: error) }
                }
            }
        }

        private func schedule(_ ticket: MobileTeamBotWait, now: Int?) {
            let inspection = Inspection(ticket, now: now)
            index[ticket.source.task.taskId] = inspection
            earliest = min(earliest, inspection.due)
        }

        /// Only metadata survives a poll. Queue hints bypass the timer so a
        /// resumed delegation and a lost start nonce are never skipped. Limit
        /// unrelated status requests and rotate failures behind untouched work.
        @MainActor
        func recover(queued: [Work.Request], now: Int) async throws -> [(MobileTeamBotWait, Work.Request?)] {
            try await perform { [self] store in
                var initial: [String: MobileTeamBotWait] = [:]
                if !loaded {
                    for ticket in try store.load() {
                        initial[ticket.source.task.taskId] = ticket
                        schedule(ticket, now: nil)
                    }
                    loaded = true
                }
                guard !index.isEmpty else { return [] }
                var hints: [String: Work.Request] = [:]
                var ids: [String] = []
                for row in queued where index[row.taskId] != nil && hints[row.taskId] == nil {
                    hints[row.taskId] = row
                    ids.append(row.taskId)
                }
                if earliest <= now {
                    let due = index.lazy.filter { $0.value.due <= now && hints[$0.key] == nil }.sorted {
                        let a = $0.value, b = $1.value
                        if a.due != b.due { return a.due < b.due }
                        if a.waiting != b.waiting { return !a.waiting }
                        return a.deadline < b.deadline
                    }
                    ids.append(contentsOf: due.prefix(8).map(\.key))
                }
                var result: [(MobileTeamBotWait, Work.Request?)] = []
                for id in ids {
                    guard let ticket = try initial[id] ?? store.load(taskID: id) else {
                        index.removeValue(forKey: id)
                        continue
                    }
                    index[id]?.due = now + 5_000
                    result.append((ticket, hints[id]))
                }
                if earliest <= now || !ids.isEmpty {
                    earliest = index.values.lazy.map(\.due).min() ?? Int.max
                }
                return result
            }
        }

        @MainActor
        func inspected(_ record: MobileTeamBotWait, now: Int) {
            queue.async { [self] in schedule(record, now: now) }
        }

        @MainActor
        func save(_ record: MobileTeamBotWait, now: Int) async throws {
            try await perform { [self] store in
                try store.save(record)
                schedule(record, now: now)
            }
        }

        @MainActor
        func remove(_ record: MobileTeamBotWait) async throws {
            try await perform { [self] store in
                try store.remove(record)
                index.removeValue(forKey: record.source.task.taskId)
            }
        }

        /// A stop can race a completed delivery or a pause already queued for
        /// persistence. Never replace either with an interruption.
        @MainActor
        func interrupt(_ failed: MobileTeamBotWait) {
            queue.async { [self] in
                guard let store = try? store(),
                      let live = try? store.load(taskID: failed.source.task.taskId),
                      case .dispatched = live.state, live.permitID == failed.permitID,
                      live.epoch == failed.epoch, live.checkpointDigest == failed.checkpointDigest else { return }
                try? store.save(failed)
            }
        }

        @MainActor
        func discard() {
            queue.async { [self] in
                guard let store = try? store(), let tickets = try? store.load() else { return }
                for ticket in tickets { try? store.remove(ticket) }
                index.removeAll()
                loaded = false
            }
        }

        /// A changed source can never satisfy the original watermark. Ask
        /// the ledger to release that conversation before dropping its ticket.
        /// A running cancellation still needs a final permit receipt.
        @MainActor
        func reconcileFailure(_ code: String, record: MobileTeamBotWait,
                              cancel: (String) async throws -> Store.Cancellation) async throws {
            guard record.source.authority == authority else { throw Work.Failure.invalidTask }
            switch code {
            case "SOURCE_CHANGED":
                let taskID = record.source.task.taskId
                let reply = try await cancel(taskID)
                guard reply.taskId == taskID else { throw Work.Failure.invalidTask }
                if reply.state == "cancelled" { try await remove(record) }
            case "TASK_REQUIRED", "TASK_FINISHED", "EXECUTION_PERMIT_REQUIRED", "TASK_RESULT_CONFLICT":
                try await remove(record)
            default: break
            }
        }
    }
}
