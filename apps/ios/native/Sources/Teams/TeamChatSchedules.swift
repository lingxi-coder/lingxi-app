import Foundation

struct TeamChatSchedule: Decodable, Equatable, Identifiable, Sendable {
    enum Status: String, Decodable, Sendable {
        case active, paused, cancelled
    }

    struct Run: Decodable, Equatable, Sendable {
        let scheduledFor: Double
        let state: String
        let taskId: String?
        let reason: String?
        let resultText: String?
    }

    struct Missed: Decodable, Equatable, Sendable {
        let from: Double
        let through: Double
        let reason: String
    }

    let id: String
    let sharedBotId: String
    let conversationId: String
    let creatorUid: String
    let title: String
    let prompt: String
    let cron: String
    let timeZone: String
    let status: Status
    let revision: Int
    let nextRunAt: Double?
    let pauseReason: String?
    let lastRun: Run?
    let pendingRun: Run?
    let lastMissed: Missed?
    let canManage: Bool
    let canDisable: Bool

    static func supports(kind: String) -> Bool { kind == "bot_dm" || kind == "channel" }

    static func submitTimeZone(kind: String, targets: [String], zone: TimeZone = .autoupdatingCurrent) -> String? {
        supports(kind: kind) && !targets.isEmpty ? zone.identifier : nil
    }

    var canPause: Bool { status == .active && (canManage || canDisable) }
    var canResume: Bool { status == .paused && canManage }
    var canEdit: Bool { status != .cancelled && canManage }
    var canCancel: Bool { status != .cancelled && (canManage || canDisable) }

    func isDetail(id: String, conversationId: String, afterRevision: Int = 0) -> Bool {
        self.id == id && self.conversationId == conversationId && revision > afterRevision
            && ((!title.isEmpty && !prompt.isEmpty) || (title.isEmpty && prompt.isEmpty && !canManage))
    }
}

enum TeamChatScheduleChange: String, Hashable, Sendable {
    case update, pause, resume, cancel
}

struct TeamChatScheduleCommands {
    struct Change: Hashable {
        let conversationId: String
        let channelGeneration: Int?
        let scheduleId: String
        let revision: Int
        let action: TeamChatScheduleChange
        let fields: [String: Data]

        init(conversationId: String, channelGeneration: Int?, scheduleId: String, revision: Int,
             action: TeamChatScheduleChange, fields: [String: String]) {
            self.conversationId = conversationId
            self.channelGeneration = channelGeneration
            self.scheduleId = scheduleId
            self.revision = revision
            self.action = action
            // The receipt fingerprints UTF-8. Swift String equality also matches canonically equivalent text.
            self.fields = fields.mapValues { Data($0.utf8) }
        }
    }

    private var pending: [Change: String] = [:]

    mutating func id(for change: Change) -> String {
        if let id = pending[change] { return id }
        let id = UUID().uuidString
        pending[change] = id
        return id
    }

    mutating func resolve(_ change: Change, id: String) {
        if pending[change] == id { pending.removeValue(forKey: change) }
    }
}

struct TeamChatScheduleEdit {
    var title: String
    var prompt: String
    var cron: String
    var timeZone: String

    init(_ schedule: TeamChatSchedule) {
        title = schedule.title
        prompt = schedule.prompt
        cron = schedule.cron
        timeZone = schedule.timeZone
    }

    func changes(from schedule: TeamChatSchedule) -> [String: String] {
        var updates: [String: String] = [:]
        for (key, value, previous) in [("title", title, schedule.title), ("prompt", prompt, schedule.prompt),
                                        ("cron", cron, schedule.cron), ("timeZone", timeZone, schedule.timeZone)] {
            let trimmed = JSText.trim(value)
            if trimmed != previous { updates[key] = trimmed }
        }
        return updates
    }

    static func valid(_ changes: [String: String]) -> Bool {
        !changes.isEmpty && changes.allSatisfy { field, value in
            let trimmed = JSText.trim(value)
            guard !trimmed.isEmpty, !value.contains("\0") else { return false }
            switch field {
            case "title": return trimmed.utf16.count <= 120
            case "prompt": return trimmed.utf8.count <= 8192
            case "cron": return trimmed.utf8.count <= 160
            case "timeZone": return validTimeZone(value)
            default: return false
            }
        }
    }

    static func validTimeZone(_ value: String) -> Bool {
        value.utf8.count <= 128 && value.range(of: #"^[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*\z"#,
                                                   options: .regularExpression) != nil
    }
}

struct TeamChatSchedulesResult: Decodable, Sendable {
    static let pageSize = 20

    var schedules: [TeamChatSchedule]
    let nextCursor: String?

    static func validCursor(_ value: String) -> Bool {
        let parts = value.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, (1...16).contains(parts[0].utf8.count),
              parts[0].utf8.allSatisfy({ (48...57).contains($0) }),
              let timestamp = UInt64(parts[0]), timestamp <= 9_007_199_254_740_991 else { return false }
        return parts[1].range(of: #"\A[A-Za-z0-9_-]{8,64}\z"#, options: .regularExpression) != nil
    }
}
struct TeamChatScheduleResult: Decodable, Sendable { let schedule: TeamChatSchedule }
