import Foundation
import CryptoKit

/// The newest message of a conversation as the backend stamps it onto the conversation document
/// (`lastMessage`, spec §8.4). `nil` on the conversation means "no message yet".
struct TeamLastMessage: Equatable, Sendable {
    let id: String
    let seq: Int
    /// Epoch milliseconds; `nil` while the server has not stamped a write made on this device.
    let atMs: Int64?
    /// Product principal that published the message.
    let authorKind: String
    let authorUid: String
    /// Set for Bot authors.
    let authorSharedBotId: String?
    /// May be empty (a non-text message).
    let preview: String
    let recalled: Bool
    var authorTaskName: String? = nil
}

/// The Bots of a Chat that judge for themselves whether to answer it. `maxReplies` (1 to 5) is how many of them may answer one message nobody asked them about, and
/// `humanMentions` (`quiet` or `judge`) whether a message that mentions only people is judged like any other; both are `nil` until someone sets them, which reads as 1 and `quiet`.
struct TeamConversationAutoReply: Equatable, Sendable { let revision: Int; let targets: [String]; var maxReplies: Int? = nil; var humanMentions: String? = nil }
struct TeamMessageConversation: Equatable, Identifiable, Sendable {
    let id: String
    let kind: String
    let title: String
    let participants: [String]
    var lastSeq: Int
    var lastChangeSeq: Int
    var lastReadSeq: Int
    var confirmedReadSeq = 0
    /// The `sharedBotId` field of a Bot DM document.
    var sharedBotId: String? = nil
    var channelDescription: String = ""
    var channelGrants: [String: ChannelDutyGrant] = [:]
    var channelPosting: ChannelPostingRule = .init()
    var channelMemberGenerations: [String: Int] = [:]
    var inviteRevision: Int = 0
    var applicationRevision: Int = 0
    func channelGeneration(for uid: String) -> Int {
        let principal = "user:\(uid)"
        guard participants.contains(principal), let generation = channelMemberGenerations[principal], generation > 0 else { return 0 }
        return generation
    }
    /// The pointer to the newest message; `nil` = no message yet. Parsed strictly (`TeamsPointerParser`).
    var lastMessage: TeamLastMessage? = nil
    /// Who can read it, as written when it was made: its people and the maintainers its Bots had then. `nil` when the source does not say.
    var readers: [String]? = nil
    /// The Bots of this Chat that judge for themselves whether to answer its messages. `nil` until someone first sets it.
    var autoReply: TeamConversationAutoReply? = nil
    /// What this Chat narrowed each of its Bots to use here, by shared Bot id, within what the Bot published. A Bot with no entry is not narrowed.
    var botScopes: [String: TeamBotScopeEntry]? = nil
    func merging(_ old: TeamMessageConversation?) -> TeamMessageConversation {
        guard let old else { return self }
        var value = self
        value.lastReadSeq = max(old.lastReadSeq, lastReadSeq)
        value.confirmedReadSeq = max(old.confirmedReadSeq, confirmedReadSeq)
        if (lastSeq, lastChangeSeq) < (old.lastSeq, old.lastChangeSeq) {
            value.lastSeq = old.lastSeq
            value.lastChangeSeq = old.lastChangeSeq
            value.lastMessage = old.lastMessage
        }
        return value
    }
    func badge(_ row: InboxRow, directoryCursor: Int?) -> InboxUnread {
        let upper = max(row.sourceCursor, directoryCursor ?? 0)
        guard row.sourceRevision <= lastChangeSeq || directoryCursor != nil else { return row.unread }
        return InboxUnread(count: InboxReadPolicy.count(kind: kind, messages: row.unreadCount,
            confirmed: confirmedReadSeq, upper: upper), manual: row.manualUnread)
    }

    /// The raw SharedBot ID stored on a DM or carried by its explicit `shared_bot:` participant.
    var effectiveSharedBotId: String? { sharedBotId ?? participants.first { $0.hasPrefix("shared_bot:") }.map { String($0.dropFirst(11)) } }
}
/// A Bot's request to change its list: the list and exactly the changes the approval is for.
struct TeamListApproval: Decodable, Equatable, Sendable {
    struct Change: Decodable, Equatable, Sendable {
        let op: String
        var text: String? = nil
        var done: Bool? = nil
        /// The item as it read when the Bot asked: `nil` for an added item, and for one that was already gone.
        var item: String? = nil
    }
    let title: String
    let changes: [Change]
    let privateReview: Bool
    init(title: String, changes: [Change], privateReview: Bool = false) {
        self.title = title; self.changes = changes; self.privateReview = privateReview
    }
    private enum CodingKeys: String, CodingKey { case title, changes, privateReview }
    /// Never fails: one unreadable request must not hide the conversation it is in. It then has no changes and is not shown as a request.
    init(from decoder: Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        title = (try? c?.decode(String.self, forKey: .title)) ?? ""
        changes = (try? c?.decode([Change].self, forKey: .changes)) ?? []
        privateReview = (try? c?.decode(Bool.self, forKey: .privateReview)) ?? false
    }
    /// Every change is one the list knows, so each can be said in words.
    var readable: Bool {
        if changes.isEmpty { return privateReview && !title.isEmpty }
        return changes.allSatisfy { ["add", "update", "remove"].contains($0.op) && ($0.op != "add" || $0.text != nil) && ($0.op != "update" || $0.text != nil || $0.done != nil) }
    }
}
/// The requester's reply to such a request. Anything but the two decisions reads as no decision.
struct TeamWaitDecision: Decodable, Equatable, Sendable {
    let approved: Bool?
    init(approved: Bool?) { self.approved = approved }
    init(from decoder: Decoder) throws {
        let raw = try? decoder.singleValueContainer().decode(String.self)
        approved = raw == "approve" ? true : raw == "deny" ? false : nil
    }
}
struct TeamPostStats: Decodable, Equatable, Sendable {
    let replies: Int
    let likes: Int
    let views: Int?
    let revision: Int?
}

struct TeamMessage: Decodable, Equatable, Identifiable, Sendable {
    struct Author: Decodable, Equatable, Sendable {
        let kind: String; let uid: String; let sharedBotId: String?; let displayName: String?
        var taskId: String? = nil
        var logicalRun: String? = nil
        func isUser(_ account: String) -> Bool { kind == "user" && uid.utf8.elementsEqual(account.utf8) }
        private enum CodingKeys: String, CodingKey { case kind, uid, sharedBotId, displayName, taskId, logicalRun }
        init(kind: String, uid: String = "", sharedBotId: String? = nil, displayName: String? = nil) {
            self.kind = kind; self.uid = uid; self.sharedBotId = sharedBotId; self.displayName = displayName
        }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self); kind = try c.decode(String.self, forKey: .kind)
            displayName = try c.decodeIfPresent(String.self, forKey: .displayName)
            switch kind {
            case "user": uid = try c.decode(String.self, forKey: .uid); sharedBotId = nil
            case "task":
                uid = ""; sharedBotId = nil
                taskId = try c.decode(String.self, forKey: .taskId)
                logicalRun = try c.decode(String.self, forKey: .logicalRun)
                guard taskId?.isEmpty == false, logicalRun?.isEmpty == false, displayName?.isEmpty == false else { throw TeamMessageFailure(code: "INVALID_DATA") }
            case "shared_bot": uid = ""; sharedBotId = try c.decode(String.self, forKey: .sharedBotId)
            default: throw TeamMessageFailure(code: "INVALID_DATA")
            }
        }
    }
    let id: String
    let seq: Int
    let author: Author
    let kind: String
    let text: String
    let replyTo: String?
    let createdAt: String?
    let editedAt: String?
    let recalled: Bool?
    let changeSeq: Int
    let changeId: String
    var mentions: [String]? = nil
    var mentionEntities: [TeamMentionEntity]? = nil
    var formats: [TeamMessageFormat]? = nil
    var taskIds: [String]? = nil
    var taskId: String? = nil
    var artifactId: String? = nil
    /// On a Bot's question and on the answer to it: the wait they belong to.
    var waitId: String? = nil
    /// On a Bot's request to approve a list change.
    var approval: TeamListApproval? = nil
    /// On the requester's reply to such a request.
    var decision: TeamWaitDecision? = nil
    /// Files the message carries, in the order they were added.
    var attachments: [TeamMessageAttachment]? = nil
    /// On a Bot's reply: the files of this conversation its model was given.
    var readFiles: [TeamReadFile]? = nil
    var resourceRef: DatasetResourceRef? = nil
    var resourceGrant: String? = nil
    var visualization: TeamVisualizationReference? = nil
    var channelPost: Bool? = nil
    var postId: String? = nil
    var postStats: TeamPostStats? = nil
    var chatScheduleId: String? = nil
    struct VoiceReply: Decodable, Equatable, Sendable {
        let state: String
        let expiresAt: Int64?
        let retryUntil: Int64?
    }
    var voiceReply: VoiceReply? = nil
    var restrictedReply: Bool? = nil
    var visibleVoice: VoiceReply? {
        guard author.kind == "shared_bot", recalled != true, restrictedReply != true, taskId?.isEmpty == false else { return nil }
        return voiceReply
    }
    func newerVersion(_ candidate: TeamMessage) -> TeamMessage {
        if candidate.changeSeq != changeSeq { return candidate.changeSeq > changeSeq ? candidate : self }
        return (candidate.postStats?.revision ?? 0) >= (postStats?.revision ?? 0) ? candidate : self
    }

    static func mergeVersions(_ messages: [TeamMessage]) -> [TeamMessage] {
        Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { $0.newerVersion($1) })
            .values.sorted { $0.seq < $1.seq }
    }

    var discussionRoot: String? { postId ?? (channelPost == true ? id : nil) }
    /// The files to show: none on a recalled message.
    var files: [TeamMessageAttachment] {
        recalled == true || (author.kind == "shared_bot" && restrictedReply == true) ? [] : (attachments ?? [])
    }
    /// A hosted service has no Team task list. In a Team only a matching run can own a Bot notice.
    func notificationObservationID(viewer: String, teamTaskNotices: Set<String>? = nil) -> String? {
        guard recalled != true else { return nil }
        if author.kind == "user" {
            guard author.uid != viewer,
                  ["text", "status", "question", "task_ref", "app_ref", "visualization"].contains(kind) else { return nil }
            return id
        }
        if let teamTaskNotices {
            return author.kind == "shared_bot" && teamTaskNotices.contains(id) ? id : nil
        }
        guard taskId != nil || author.taskId != nil || waitId != nil else { return nil }
        return id
    }

    /// The request to show under this message, if it is one a Bot made and it can be read.
    var approvalRequest: TeamListApproval? {
        guard author.kind != "user", recalled != true, waitId != nil, let approval, approval.readable else { return nil }
        return approval
    }

}
/// The transcript is always one contiguous range. The current live tail is kept separately
/// while the reader pages back so a bounded window never concatenates two disjoint pages.
struct TeamMessageWindow {
    static let capacity = 200
    private(set) var messages: [TeamMessage] = []
    private(set) var confirmed = false
    private var live: [TeamMessage] = []
    var hasOlder: Bool { confirmed && (messages.first?.seq ?? 0) > 1 }
    var hasLater: Bool { (messages.last?.seq ?? 0) < (live.last?.seq ?? 0) }

    private static func contiguousTail(_ rows: [TeamMessage]) -> [TeamMessage] {
        var start = rows.count
        while start > 0 && rows.count - start < capacity {
            if start < rows.count, rows[start].seq - rows[start - 1].seq != 1 { break }
            start -= 1
        }
        return Array(rows[start...])
    }

    mutating func receive(_ page: [TeamMessage], fromCache: Bool, paging: Bool = false) {
        guard !fromCache || !confirmed else { return }
        let browsing = hasLater || paging
        live = Self.contiguousTail(TeamMessage.mergeVersions(page))
        if !confirmed {
            messages = live
            confirmed = !fromCache
        } else if browsing {
            update(live)
        } else {
            messages = Self.contiguousTail(TeamMessage.mergeVersions(messages + live))
        }
    }

    mutating func update(_ changes: [TeamMessage]) {
        let changed = Dictionary(changes.map { ($0.id, $0) }, uniquingKeysWith: { $0.newerVersion($1) })
        func applying(_ row: TeamMessage) -> TeamMessage { changed[row.id].map(row.newerVersion) ?? row }
        messages = messages.map(applying)
        live = live.map(applying)
    }

    mutating func extend(_ page: [TeamMessage], older: Bool) throws {
        let merged = TeamMessage.mergeVersions(messages + page)
        guard zip(merged, merged.dropFirst()).allSatisfy({ $1.seq - $0.seq == 1 }) else {
            throw TeamMessageFailure(code: "INVALID_MESSAGE_SNAPSHOT")
        }
        messages = older ? Array(merged.prefix(Self.capacity)) : Array(merged.suffix(Self.capacity))
        update(live)
    }

    mutating func jumpToLatest() { messages = live }
}

struct TeamMessageIntent: Codable, Equatable, Identifiable, Sendable {
    // Local journal only. The outbox worker can run before the directory
    // loads, so it must not infer an absence of Bots from an empty cache.
    var sharingDigest: String? = nil
    var sharingEpoch: String? = nil
    /// Frozen at queue time. A directory refresh must never enlarge this set.
    var approvedAutoReplyBotIds: [String]? = nil
    var action = "mutate"
    let teamId: String
    let generation: Int
    let conversationId: String
    let messageId: String
    var changeId: String
    let operation: String
    let text: String
    let replyTo: String?
    var targets: [String]? = nil
    /// Set when the message answers a Bot's question: it is sent as `answerWait` and continues that task instead of starting one.
    /// `replyTo` then names the question only for the pending bubble; the server links the answer itself.
    var waitId: String? = nil
    /// Checked uploads of this sender for this conversation that the new message carries. It may then have no text and ask no Bot.
    var attachments: [String]? = nil
    /// Their names, for the pending bubble only.
    var attachmentNames: [String]? = nil
    var mentionEntities: [TeamMentionEntity]? = nil
    var formats: [TeamMessageFormat]? = nil
    var error: String?
    var retryableError: String? = nil
    var leaseUntil: Double?
    var attempted: Bool?
    var channelMode: String? = nil
    var channelGeneration: Int? = nil
    var recoveryFiles: [TeamRecoveryFile]? = nil
    var timeZone: String? = nil
    var recoverableChannelFailure: Bool {
        operation == "create" && waitId == nil && (
            ["CHANNEL_MODE_CHANGED", "STALE_CHANNEL_MEMBERSHIP", "CHANNEL_POST_REQUIRED"].contains(error ?? "") ||
                error == "CONVERSATION_REQUIRED" && channelGeneration != nil)
    }
    var id: String { changeId }
    var body: [String: Any] {
        let targets = targets ?? [], attachments = attachments ?? []
        var payload: [String: Any] = ["conversationId": conversationId, "messageId": messageId, "changeId": changeId, "text": text]
        if let formats { payload["formats"] = formats.map(\.json) }
        if let channelGeneration { payload["channelGeneration"] = channelGeneration }
        if let waitId {
            payload["waitId"] = waitId
            return ["schemaVersion": 1, "commandId": changeId, "teamId": teamId, "generation": generation, "action": "answerWait", "payload": payload]
        }
        if let replyTo { payload["replyTo"] = replyTo }
        if operation == "create", let channelMode { payload["channelMode"] = channelMode }
        if operation == "create", targets.isEmpty, recoveryFiles?.contains(where: { $0.voiceMessage == true }) != true,
           let approvedAutoReplyBotIds, !approvedAutoReplyBotIds.isEmpty {
            payload["approvedAutoReplyBotIds"] = approvedAutoReplyBotIds
        }
        if let mentionEntities { payload["mentionEntities"] = mentionEntities.map(\.json) }
        if operation == "create", !targets.isEmpty || !attachments.isEmpty {
            payload["targets"] = targets
            if !attachments.isEmpty { payload["attachments"] = attachments }
            if !targets.isEmpty, let timeZone { payload["timeZone"] = timeZone }
            return ["schemaVersion": 1, "commandId": changeId, "teamId": teamId, "generation": generation, "action": "submit", "payload": payload]
        }
        payload["action"] = "mutate"; payload["operation"] = operation
        return payload
    }
}
struct TeamMessageCreation: Codable, Equatable, Sendable {
    var action = "create"
    let teamId: String
    let generation: Int
    let conversationId: String
    let kind: String
    let title: String
    let participantUids: [String]
    var sharedBotIds: [String]? = nil
    var error: String?
    var leaseUntil: Double?
    var attempted: Bool?
    func invalidatesPair(after code: String) -> Bool {
        code == "CONVERSATION_REQUIRED" && teamId.hasPrefix("f_") && kind == "bot_dm"
    }
    var body: [String: Any] {
        var payload: [String: Any] = ["conversationId": conversationId, "kind": kind, "title": title, "participantUids": participantUids]
        if let sharedBotIds, !sharedBotIds.isEmpty {
            payload["sharedBotIds"] = sharedBotIds
            return ["schemaVersion": 1, "commandId": conversationId, "teamId": teamId, "generation": generation, "action": "createConversation", "payload": payload]
        }
        payload["action"] = "create"
        return payload
    }
}
struct TeamExecutionIntent: Codable, Equatable, Identifiable, Sendable {
    let commandId: String
    let action: String
    let sharedBotId: String
    let expectedRevision: Int
    var error: String?
    var leaseUntil: Double?
    var attempted: Bool?
    var id: String { commandId }
    var payload: [String: Any] { ["sharedBotId": sharedBotId, "expectedRevision": expectedRevision] }
}
struct TeamMessageProjection: Codable, Equatable, Sendable {
    struct Thread: Equatable, Sendable { var messages: [TeamMessage] = [] }
    let version: Int
    let uid: String
    let teamId: String
    let generation: Int
    private enum CodingKeys: String, CodingKey { case version, uid, teamId, generation, outbox, creation, commands }
    var conversations: [TeamMessageConversation] = []
    var threads: [String: Thread] = [:]
    var outbox: [TeamMessageIntent] = []
    var creation: TeamMessageCreation?
    var commands: [TeamExecutionIntent]? = nil

    var attachmentIds: Set<String> { Set(outbox.flatMap { $0.attachments ?? [] }) }

    mutating func recordSendFailure(_ id: String, code: String, terminal: Bool) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        outbox[index].leaseUntil = nil
        if terminal { outbox[index].error = code }
        // A host update can make the same submit admissible. Keep it eligible for automatic retry.
        outbox[index].retryableError = !terminal && code == "CHAT_SCHEDULE_HOST_UNSUPPORTED" ? code : nil
    }
}
struct TeamMessageFailure: Error {
    let code: String
    let retryAfterMs: Int?
    let statusCode: Int?

    init(code: String, retryAfterMs: Int? = nil, statusCode: Int? = nil) {
        self.code = code
        self.retryAfterMs = retryAfterMs
        self.statusCode = statusCode
    }

    init(response: HTTPURLResponse?, data: Data, now: Date = Date()) {
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let error = object?["error"] as? [String: Any]
        var delay = error?["retryAfterMs"] as? Int ?? 0
        if let header = response?.value(forHTTPHeaderField: "Retry-After")?.trimmingCharacters(in: .whitespaces) {
            if let seconds = Int(header), (0...Int.max / 1_000).contains(seconds) {
                delay = max(delay, seconds * 1_000)
            } else {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.timeZone = TimeZone(secondsFromGMT: 0)
                formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss z"
                if let date = formatter.date(from: header) {
                    delay = max(delay, Int(ceil(date.timeIntervalSince(now) * 1_000)))
                }
            }
        }
        self.init(code: error?["code"] as? String ?? "SERVICE_UNAVAILABLE",
                  retryAfterMs: delay > 0 ? delay : nil, statusCode: response?.statusCode)
    }
}

/// Only pending HTTP commands survive restart. Firestore owns the message cache.
struct TeamCommandScope: Hashable, Sendable {
    let teamId: String
    let generation: Int
}

actor TeamCommandFiles {
    static let shared = TeamCommandFiles()
    private let directory: URL?
    private let retryByteLimit: Int
    private var retryDirectory: URL?
    init(directory: URL? = nil, retryByteLimit: Int = 4 * TeamAttachments.messageBytes) {
        self.directory = directory
        self.retryByteLimit = retryByteLimit
    }
    private func storageDirectory() throws -> URL {
        let directory = try self.directory ?? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("TeamMessages", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        var folder = directory; try folder.setResourceValues(values)
        return directory
    }
    private func attachmentURL(uid: String, id: String) throws -> URL {
        let key = try JSONEncoder().encode([uid, id])
        let hash = SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
        return try storageDirectory().appendingPathComponent(hash + ".attachment")
    }

    private func draftURL(uid: String, id: String) throws -> URL {
        try prepareRetryDirectory().appendingPathComponent(attachmentURL(uid: uid, id: id).lastPathComponent)
    }

    /// Uploading, failed and ready drafts share one bounded, process-local area.
    func storeAttachmentSource(_ data: Data, uid: String, id: String) throws {
        let url = try draftURL(uid: uid, id: id)
        let manager = FileManager.default
        let used = try manager.contentsOfDirectory(at: url.deletingLastPathComponent(), includingPropertiesForKeys: [.fileSizeKey])
            .filter { $0.lastPathComponent != url.lastPathComponent }
            .reduce(0) { $0 + (try $1.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
        guard (1...TeamAttachments.fileBytes).contains(data.count), data.count <= retryByteLimit - used else {
            throw TeamMessageFailure(code: "UPLOAD_QUOTA_EXCEEDED")
        }
        try data.write(to: url, options: [.atomic, .completeFileProtectionUnlessOpen])
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    func attachmentSource(uid: String, id: String) throws -> Data {
        try Data(contentsOf: attachmentURL(uid: uid, id: id))
    }

    /// Replay every current queue, including terminal rows that can still be recovered. If a
    /// journal is unavailable, retain durable files until the next complete inventory.
    func prepareRetryDirectory() throws -> URL {
        if let retryDirectory { return retryDirectory }
        let directory = try storageDirectory()
        let root = directory.appendingPathComponent("upload-retries", isDirectory: true)
        let manager = FileManager.default
        let files = try manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        var retained = Set<String>(), complete = true
        for file in files where file.pathExtension == "json" {
            guard let data = try? Data(contentsOf: file),
                  let queue = try? JSONDecoder().decode(TeamMessageProjection.self, from: data), queue.version == 1 else {
                complete = false
                continue
            }
            for id in queue.attachmentIds {
                retained.insert(try attachmentURL(uid: queue.uid, id: id).lastPathComponent)
            }
        }
        if complete {
            for file in files where file.pathExtension == "attachment" && !retained.contains(file.lastPathComponent) {
                try manager.removeItem(at: file)
            }
        }
        if manager.fileExists(atPath: root.path) { try manager.removeItem(at: root) }
        try manager.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        retryDirectory = root
        return root
    }

    func hasDraftSource(uid: String, id: String) -> Bool {
        guard let url = try? draftURL(uid: uid, id: id) else { return false }
        return FileManager.default.fileExists(atPath: url.path)
    }

    func resumeAttachment(uid: String, id: String, byteLength: Int) throws -> Data {
        let url = try draftURL(uid: uid, id: id)
        guard (1...TeamAttachments.fileBytes).contains(byteLength),
              try url.resourceValues(forKeys: [.fileSizeKey]).fileSize == byteLength else {
            throw TeamMessageFailure(code: "UPLOAD_EXPIRED")
        }
        let data = try Data(contentsOf: url)
        guard data.count == byteLength else { throw TeamMessageFailure(code: "UPLOAD_EXPIRED") }
        return data
    }

    func removeDraftSources(uid: String, ids: [String]) {
        for id in ids {
            if let url = try? draftURL(uid: uid, id: id) { try? FileManager.default.removeItem(at: url) }
        }
    }

    func pendingScopes(uid: String) throws -> [TeamCommandScope] {
        try discoverPending(uid: uid).scopes
    }

    struct Discovery: Sendable {
        var scopes: [TeamCommandScope] = []
        var incomplete = false
    }

    func discoverPending(uid: String) throws -> Discovery {
        let directory = try storageDirectory()
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        var result = Discovery(), seen = Set<TeamCommandScope>()
        for file in files where file.pathExtension == "json" {
            try Task.checkCancellation()
            guard let data = try? Data(contentsOf: file) else { result.incomplete = true; continue }
            // A readable but incompatible journal is never rewritten or retried on a timer.
            guard let value = try? JSONDecoder().decode(TeamMessageProjection.self, from: data),
                  value.uid == uid, value.version == 1,
                  value.outbox.contains(where: { $0.error == nil }) ||
                    value.creation.map({ $0.error == nil }) == true ||
                    value.commands?.contains(where: { $0.error == nil }) == true else { continue }
            let scope = TeamCommandScope(teamId: value.teamId, generation: value.generation)
            if seen.insert(scope).inserted { result.scopes.append(scope) }
        }
        return result
    }
    func url(uid: String, teamId: String, generation: Int) throws -> URL {
        let directory = try storageDirectory()
        let key = try JSONEncoder().encode([uid, teamId, String(generation)])
        let name = SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(name + ".json")
    }
    func load(uid: String, teamId: String, generation: Int) throws -> TeamMessageProjection {
        let file = try url(uid: uid, teamId: teamId, generation: generation)
        guard FileManager.default.fileExists(atPath: file.path) else { return TeamMessageProjection(version: 1, uid: uid, teamId: teamId, generation: generation) }
        let data = try Data(contentsOf: file)
        let value = try JSONDecoder().decode(TeamMessageProjection.self, from: data)
        guard value.version == 1, value.uid == uid, value.teamId == teamId, value.generation == generation else { throw TeamMessageFailure(code: "STORAGE_FAILED") }
        return value
    }

    /// Promote only new outbox sources before the atomic journal write. A failed write leaves
    /// every draft retryable. Any interrupted link is collected by the startup inventory.
    func update(uid: String, teamId: String, generation: Int, _ reduce: @Sendable (inout TeamMessageProjection) throws -> Void) throws -> TeamMessageProjection {
        let old = try load(uid: uid, teamId: teamId, generation: generation)
        var value = old
        try reduce(&value)
        guard value != old else { return old }
        let file = try url(uid: uid, teamId: teamId, generation: generation)
        let contents = try JSONEncoder().encode(value)
        let before = old.attachmentIds, after = value.attachmentIds
        let added = after.subtracting(before)
        var links = [URL]()
        do {
            for id in added {
                let source = try draftURL(uid: uid, id: id)
                let destination = try attachmentURL(uid: uid, id: id)
                try FileManager.default.linkItem(at: source, to: destination)
                links.append(destination)
            }
            try contents.write(to: file, options: [.atomic, .completeFileProtectionUnlessOpen])
        } catch {
            for link in links { try? FileManager.default.removeItem(at: link) }
            throw error
        }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        removeDraftSources(uid: uid, ids: Array(added))
        for id in before.subtracting(after) {
            if let source = try? attachmentURL(uid: uid, id: id) { try? FileManager.default.removeItem(at: source) }
        }
        return value
    }
}

struct ChannelDutyGrant: Decodable, Equatable, Sendable {
    var generation: Int
    var duties: [String]
    var delegate: Bool
    var revision: Int? = nil

    var protectsMember: Bool { delegate || !duties.isEmpty }

    static func decode(_ fields: Any?) -> [String: Self] {
        (fields as? [String: [String: Any]])?.compactMapValues { value in
            guard let generation = (value["generation"] as? NSNumber)?.intValue,
                  let duties = value["duties"] as? [String], let delegate = value["delegate"] as? Bool else { return nil }
            return Self(generation: generation, duties: duties, delegate: delegate, revision: (value["revision"] as? NSNumber)?.intValue)
        } ?? [:]
    }
}

struct ChannelPostingRule: Equatable, Sendable {
    var mode: String
    var senders: String
    var selected: [String]
    var replies: String
    init(_ fields: [String: Any]? = nil) {
        mode = fields?["mode"] as? String ?? "chat"
        senders = fields?["senders"] as? String ?? "all"
        selected = fields?["selected"] as? [String] ?? []
        replies = fields?["replies"] as? String ?? "all"
    }
    var fields: [String: Any] { ["mode": mode, "senders": senders, "replies": replies, "selected": senders == "all" ? [] : selected] }
    func allows(principal: String, replying: Bool) -> Bool {
        let canStart = senders == "all" || selected.contains(principal)
        return replying ? replies == "all" || (replies == "authors" && canStart) : canStart
    }
}
