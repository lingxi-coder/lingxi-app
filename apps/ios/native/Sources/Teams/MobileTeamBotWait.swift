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
                  current.optional != true, current.delegation == task.delegation,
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

    /// Authority is a deterministic digest of the whole signed-in publication
    /// except its rotating account epoch. Credentials are never serialized.
    struct Store {
        let authority: String
        let root: URL
        private struct Entry: Codable {
            let record: MobileTeamBotWait
            let digest: String
        }

        init(authority: String, base: URL? = nil) throws {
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
            let urls = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys:
                [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey], options: [.skipsHiddenFiles])
            return urls.compactMap { url -> MobileTeamBotWait? in
                guard url.pathExtension == "json",
                      let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
                      info.isRegularFile == true, info.isSymbolicLink != true, (info.fileSize ?? Int.max) <= 256 * 1024,
                      let entry = try? JSONDecoder().decode(Entry.self, from: Data(contentsOf: url)),
                      entry.digest == (try? MobileTeamBotWait.hash(entry.record))
                else { return nil }
                let record = entry.record
                guard record.source.authority == authority, record.epoch > 0, record.epoch < 9_007_199_254_740_991,
                      record.source.task.eligible, record.source.watermark > 0,
                      record.checkpointDigest == (try? MobileTeamBotWait.hash(record.source)),
                      url.lastPathComponent == (try? file(record.source.task.taskId).lastPathComponent)
                else { return nil }
                return record
            }.sorted { $0.deadline < $1.deadline }
        }

        func save(_ record: MobileTeamBotWait) throws {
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

        /// A changed source can never satisfy the original watermark. Ask
        /// the ledger to release that conversation before dropping its ticket.
        /// A running cancellation still needs a final permit receipt.
        @MainActor
        func reconcileFailure(_ code: String, record: MobileTeamBotWait,
                              cancel: (String) async throws -> Cancellation) async throws {
            guard record.source.authority == authority else { throw Work.Failure.invalidTask }
            switch code {
            case "SOURCE_CHANGED":
                let taskID = record.source.task.taskId
                let reply = try await cancel(taskID)
                guard reply.taskId == taskID else { throw Work.Failure.invalidTask }
                if reply.state == "cancelled" { try remove(record) }
            case "TASK_REQUIRED", "TASK_FINISHED", "EXECUTION_PERMIT_REQUIRED", "TASK_RESULT_CONFLICT":
                try remove(record)
            default: break
            }
        }

        func remove(_ record: MobileTeamBotWait) throws {
            guard record.source.authority == authority else { throw Work.Failure.invalidTask }
            try FileManager.default.removeItem(at: file(record.source.task.taskId))
        }
    }
}
