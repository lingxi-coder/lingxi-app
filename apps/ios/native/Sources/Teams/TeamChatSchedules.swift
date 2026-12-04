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
}

enum TeamChatScheduleChange: String, Sendable {
    case update, pause, resume, cancel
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
            case "title": return trimmed.utf8.count <= 120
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

struct TeamChatSchedulesResult: Decodable, Sendable { let schedules: [TeamChatSchedule] }
struct TeamChatScheduleResult: Decodable, Sendable { let schedule: TeamChatSchedule }
