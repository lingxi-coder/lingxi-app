import Foundation

/// The bucket a recent session is listed under. Declaration order is display order.
enum RecentBucket: Int, CaseIterable, Comparable, Sendable {
    case pinned
    case today
    case yesterday
    case lastWeek
    case earlier

    static func < (lhs: RecentBucket, rhs: RecentBucket) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// What the drawer can honestly say about a session's live state. The engine is
/// bound to a single session at a time, so only the visible session can be
/// running or waiting for the user.
enum RecentStatus: Equatable, Sendable {
    case idle
    case running
    case awaitingConfirmation
}

/// One row of the unified recent-sessions list.
struct RecentSession: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let mode: SessionMode
    let scope: ConversationScope
    let workspaceName: String
    let messageCount: Int
    let relativeTime: String
    let modifiedAt: Date?
    let pinnedAt: Date?
    let status: RecentStatus
    let transcriptPath: String?
    var draftPreview: String?
    var displayTitle: String { draftPreview ?? title }

    var workspaceKey: String { scope.workspaceKey }
    var orderKey: String { "\(mode.rawValue):\(workspaceKey)" }

    func matchesSearch(_ needle: String) -> Bool {
        needle.isEmpty || displayTitle.localizedStandardContains(needle) || relativeTime.localizedStandardContains(needle)
            || workspaceName.localizedStandardContains(needle)
    }

    /// A paired computer can expose the same UUID. Only the exact local catalog entry owns this row.
    func matchesInboxEntry(_ entry: InboxLocalSession, row: InboxRow) -> Bool {
        guard let path = transcriptPath, !path.isEmpty, let ref = entry.ref else { return false }
        return entry.sessionID == canonicalSessionID(id) && entry.scope == scope && entry.session.mode == mode
            && entry.session.transcriptPath == path && !entry.session.isArchived
            && ref.kind == .assistant && ref.conversationId == entry.sessionID && ref.key == row.ref.key
            && row.remoteHostId == nil && !row.archived
    }
}

struct RecentGroup: Identifiable, Equatable, Sendable {
    let bucket: RecentBucket
    let sessions: [RecentSession]

    var id: RecentBucket { bucket }
}

/// A pinned entry of the Code page: a project or a session.
enum CodePin: Identifiable, Equatable, Sendable {
    case project(String)
    case session(RecentSession)

    var id: String {
        switch self {
        case let .project(id): "project:" + id
        case let .session(row): "session:" + row.id
        }
    }
}

/// The Code page: what is pinned, then the other projects, then the sessions outside every project. An entry is in
/// one place only.
struct CodeHome: Equatable, Sendable {
    var pins: [CodePin] = []
    /// Project ids, most recently active first.
    var projects: [String] = []
    var loose: [RecentSession] = []
    /// The unpinned sessions of every project, newest first.
    var sessions: [String: [RecentSession]] = [:]
}

struct SessionOrder: Identifiable {
    let rows: [RecentSession]
    let visible: [RecentSession]
    var id: String { rows.first?.orderKey ?? "" }

    func reorderedIDs(_ sorted: [RecentSession]) -> [String]? {
        guard visible != sorted, !visible.isEmpty, visible.count == sorted.count else { return nil }
        let shown = Set(visible.map(\.id))
        guard shown.count == visible.count, Set(sorted.map(\.id)) == shown,
              rows.allSatisfy({ $0.orderKey == id }), rows.filter({ shown.contains($0.id) }) == visible else { return nil }
        let original = Dictionary(uniqueKeysWithValues: visible.map { ($0.id, $0) })
        guard sorted.allSatisfy({ original[$0.id] == $0 }) else { return nil }
        var index = 0
        return rows.map { row in
            guard shown.contains(row.id) else { return row.id }
            defer { index += 1 }
            return sorted[index].id
        }
    }
}

enum RecentSessionsBuilder {
    /// Unranked rows stay ahead in their existing newest-first order.
    static func ordered(_ rows: [RecentSession], by saved: [String]?) -> [RecentSession] {
        guard let saved, !saved.isEmpty, rows.count > 1 else { return rows }
        var ranks: [String: Int] = [:]
        for (index, id) in saved.enumerated() { ranks[id] = index }
        return rows.sorted { (ranks[$0.id] ?? -1) < (ranks[$1.id] ?? -1) }
    }

    /// A mixed Chat or search list keeps the slots belonging to other workspaces.
    static func orderedInScopes(_ rows: [RecentSession], orders: [String: [String]]) -> [RecentSession] {
        let grouped = Dictionary(grouping: rows, by: \.orderKey)
        var sorted = [String: [RecentSession]]()
        for (key, group) in grouped {
            sorted[key] = ordered(group, by: orders[key])
        }
        var indices = [String: Int]()
        return rows.map { row in
            let index = indices[row.orderKey, default: 0]
            indices[row.orderKey] = index + 1
            return sorted[row.orderKey]?[index] ?? row
        }
    }

    static func ordersForRows(_ rows: [RecentSession], visible: [RecentSession]) -> [String: SessionOrder] {
        let shown = Dictionary(grouping: visible, by: \.orderKey)
        return Dictionary(grouping: rows, by: \.orderKey).mapValues { group in
            SessionOrder(rows: group, visible: shown[group.first?.orderKey ?? ""] ?? [])
        }
    }

    /// Search and collapsed project previews leave hidden rows in their original slots.
    static func reorderedSessionIDs(_ rows: [RecentSession], visible: [RecentSession], from: Int, to: Int) -> [String]? {
        guard from != to, visible.indices.contains(from), visible.indices.contains(to) else { return nil }
        var sorted = visible
        let moved = sorted.remove(at: from)
        sorted.insert(moved, at: to)
        return SessionOrder(rows: rows, visible: visible).reorderedIDs(sorted)
    }

    /// Keep the active conversation and unread replies visible even outside the short preview.
    static func projectSessionPreview(_ sessions: [RecentSession], activeSession: String,
                                      unread: (RecentSession) -> Bool) -> [RecentSession] {
        sessions.enumerated().compactMap { index, row in
            index < 3 || row.id == activeSession || unread(row) ? row : nil
        }
    }

    /// Arrange `groups` (one mode's sessions) and `projects` for the Code page. Pins are ordered together, the latest first.
    static func codeHome(groups: [RecentGroup], projects: [ProjectSnapshot], projectPinnedAt: [String: Date]) -> CodeHome {
        var home = CodeHome()
        var pins: [(at: Date, pin: CodePin)] = []
        for project in sortedProjects(projects, pinnedAt: projectPinnedAt) {
            if let at = projectPinnedAt[ConversationScope.project(project.id).workspaceKey] {
                pins.append((at, .project(project.id)))
            } else {
                home.projects.append(project.id)
            }
        }
        for row in groups.flatMap(\.sessions) {
            if let at = row.pinnedAt { pins.append((at, .session(row))) }
            else if let id = row.scope.projectID { home.sessions[id, default: []].append(row) }
            else { home.loose.append(row) }
        }
        home.pins = pins.sorted { $0.at > $1.at }.map(\.pin)
        return home
    }

    /// Flatten the per-workspace session catalogs into one mode's recent list: pinned first, then today / yesterday / within seven days /
    /// earlier, newest first inside each bucket.
    ///
    /// Pure — the clock and calendar are parameters — so the bucket boundaries
    /// are unit-testable.
    ///
    /// - Parameter query: matches title, workspace name and relative time (localized,
    ///   case-insensitive); blank means no filtering.
    /// - Parameter pinnedAt: pin time per session id.
    /// - Parameter statusFor: live state per session id.
    static func groups(
        seeds: [WorkspaceGroupSeed],
        mode: SessionMode,
        query: String,
        pinnedAt: [String: Date],
        statusFor: (String) -> RecentStatus = { _ in .idle },
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> [RecentGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var seen = Set<String>()
        var rows: [RecentSession] = []
        for seed in seeds {
            for row in seed.sessions {
                guard row.mode == mode, seen.insert(canonicalSessionID(row.id)).inserted else { continue }
                if !needle.isEmpty,
                   !row.displayTitle.localizedStandardContains(needle),
                   !row.relativeTime.localizedStandardContains(needle),
                   !seed.title.localizedStandardContains(needle) {
                    continue
                }
                rows.append(
                    RecentSession(
                        id: row.id,
                        title: row.title,
                        mode: row.mode,
                        scope: seed.scope,
                        workspaceName: seed.title,
                        messageCount: row.messageCount,
                        relativeTime: row.relativeTime,
                        modifiedAt: row.modifiedAt,
                        pinnedAt: pinnedAt[row.id],
                        status: statusFor(row.id),
                        transcriptPath: row.transcriptPath,
                        draftPreview: row.draftPreview
                    )
                )
            }
        }
        rows.sort(by: isOrderedBefore)
        let today = calendar.startOfDay(for: now)
        let grouped = Dictionary(grouping: rows) { bucket(for: $0, today: today, calendar: calendar) }
        return RecentBucket.allCases.compactMap { bucket in
            guard let sessions = grouped[bucket], !sessions.isEmpty else { return nil }
            return RecentGroup(bucket: bucket, sessions: sessions)
        }
    }

    /// One workspace's sessions, of one mode, newest first.
    static func sessions(in rows: [WorkspaceSessionRow], mode: SessionMode) -> [WorkspaceSessionRow] {
        rows.filter { $0.mode == mode }.sorted { lhs, rhs in
            switch (lhs.modifiedAt, rhs.modifiedAt) {
            case let (l?, r?) where l != r: return l > r
            case (.some, .none): return true
            case (.none, .some): return false
            default: return lhs.title.localizedStandardCompare(rhs.title) == .orderedAscending
            }
        }
    }

    /// Pinned projects lead (latest pin first); the rest order by the newest
    /// session or the project's own update time, then name.
    static func sortedProjects(_ projects: [ProjectSnapshot], pinnedAt: [String: Date]) -> [ProjectSnapshot] {
        func activity(_ project: ProjectSnapshot) -> Date? {
            let newest = project.sessions.filter { !$0.isArchived }.map(\.updatedAt).max()
            return [newest, project.record.updatedAt].compactMap { $0 }.max()
        }
        return projects.sorted { lhs, rhs in
            let l = pinnedAt[ConversationScope.project(lhs.id).workspaceKey]
            let r = pinnedAt[ConversationScope.project(rhs.id).workspaceKey]
            switch (l, r) {
            case let (l?, r?) where l != r: return l > r
            case (.some, .none): return true
            case (.none, .some): return false
            default: break
            }
            switch (activity(lhs), activity(rhs)) {
            case let (l?, r?) where l != r: return l > r
            case (.some, .none): return true
            case (.none, .some): return false
            default: break
            }
            let byName = lhs.record.name.localizedStandardCompare(rhs.record.name)
            if byName != .orderedSame { return byName == .orderedAscending }
            return lhs.id < rhs.id
        }
    }

    private static func isOrderedBefore(_ lhs: RecentSession, _ rhs: RecentSession) -> Bool {
        switch (lhs.pinnedAt, rhs.pinnedAt) {
        case let (l?, r?) where l != r: return l > r
        case (.some, .none): return true
        case (.none, .some): return false
        default: break
        }
        switch (lhs.modifiedAt, rhs.modifiedAt) {
        case let (l?, r?) where l != r: return l > r
        case (.some, .none): return true
        case (.none, .some): return false
        default: break
        }
        let byTitle = lhs.title.localizedStandardCompare(rhs.title)
        if byTitle != .orderedSame { return byTitle == .orderedAscending }
        return lhs.id < rhs.id
    }

    private static func bucket(for session: RecentSession, today: Date, calendar: Calendar) -> RecentBucket {
        if session.pinnedAt != nil { return .pinned }
        guard let modified = session.modifiedAt else { return .earlier }
        let day = calendar.startOfDay(for: modified)
        let age = calendar.dateComponents([.day], from: day, to: today).day ?? 0
        switch age {
        // A stamp from the future (clock skew) reads as today.
        case ...0: return .today
        case 1: return .yesterday
        case 2...6: return .lastWeek
        default: return .earlier
        }
    }
}
