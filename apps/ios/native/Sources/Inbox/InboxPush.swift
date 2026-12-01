import Foundation

struct InboxNoticeTarget: Equatable, Sendable {
    let through: Int
    var messageId: String?
    var taskId: String?

    var exclusiveBefore: Int? {
        guard through > 0, through < 9_007_199_254_740_991 else { return nil }
        return through + 1
    }

    func matches(seq: Int, messageID: String, taskIDs: [String]) -> Bool {
        guard through >= seq, seq > 0 else { return false }
        if let messageId, messageId != messageID { return false }
        if let taskId { return taskIDs.contains(taskId) }
        return seq == through
    }
}

struct InboxAssistantPreviewBody: Decodable {
    struct Message: Decodable {
        struct Block: Decodable {
            let type: String
            let text: String?
        }

        let role: String
        let transcriptUUID: String?
        let blocks: [Block]

        private enum CodingKeys: String, CodingKey {
            case role, blocks
            case transcriptUUID = "transcript_uuid"
        }
    }

    let available: Bool
    let messages: [Message]

    static func text(from raw: String, verifying messageID: String?) -> [String] {
        let bytes = Data(raw.utf8)
        guard bytes.count <= 262_144,
              let body = try? JSONDecoder().decode(Self.self, from: bytes),
              body.available, body.messages.count <= 16,
              body.messages.allSatisfy({ $0.role == "assistant" }),
              messageID.map({ expected in body.messages.contains { $0.transcriptUUID == expected } }) ?? true
        else { return [] }
        return body.messages.flatMap { message in
            message.blocks.filter { $0.type == "text" }.compactMap(\.text).filter { !$0.isEmpty }
        }
    }
}

struct InboxNotificationPreview: Equatable, Identifiable, Sendable {
    let row: InboxRow
    let target: InboxNoticeTarget
    let id: String
}

struct PendingInboxNotification {
    let id: String
    let recipient: String

    func belongsToAccountTransition(from previous: String?, to next: String?) -> Bool {
        if let next { return next == recipient }
        return previous == nil
    }
}

struct InboxPush: Equatable, Sendable {
    let ref: InboxRef
    let recipient: String
    let through: Int
    let eventKind: String
    let eventID: String
    let expiresAt: Int64
    var messageId: String?
    var taskId: String?

    var target: InboxNoticeTarget { InboxNoticeTarget(through: through, messageId: messageId, taskId: taskId) }

    static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }

    var isAction: Bool {
        ["approval", "input"].contains(eventKind)
    }

    static func notificationID(_ payload: [AnyHashable: Any], currentUID: String?,
                               now: Int64 = Self.now) -> String? {
        guard let currentUID, payload["kind"] as? String == "notification",
              payload["recipientUid"] as? String == currentUID,
              let id = payload["notificationId"] as? String, NotificationRow.validID(id),
              payload["route"] as? String == "notifications/" + id,
              let raw = payload["expiresAt"] as? String, let expires = Int64(raw), expires > now else { return nil }
        return id
    }
}
