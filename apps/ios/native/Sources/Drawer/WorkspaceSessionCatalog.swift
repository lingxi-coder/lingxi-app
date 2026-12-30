import Foundation

typealias WorkspaceSessionMode = SessionMode

enum WorkspaceGroupKind: String, Hashable, Sendable {
    case global
    case project
}

struct WorkspaceSessionRow: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let mode: WorkspaceSessionMode
    let modifiedAt: Date?
    let relativeTime: String
    let messageCount: Int
    let transcriptPath: String?
}

struct WorkspaceGroupSeed: Equatable, Sendable {
    let scope: ConversationScope
    let kind: WorkspaceGroupKind
    let title: String
    let subtitle: String?
    let updatedAt: Date?
    let sessions: [WorkspaceSessionRow]
}

enum WorkspaceGroupBuilder {
    static func mergedSessionRows(live: [EngineSession], cached: [ProjectSessionSummary]) -> [WorkspaceSessionRow] {
        guard !live.isEmpty else { return cached.filter { !$0.isArchived }.map(projectRow) }
        let archived = Set(cached.filter(\.isArchived).map { canonicalSessionID($0.sessionId) })
        let submissions = Dictionary(grouping: cached.lazy.filter(\.pendingCatalogConfirmation), by: { canonicalSessionID($0.sessionId) })
        let liveRows = live.filter { !archived.contains(canonicalSessionID($0.id)) }.map { row in
            if let submitted = submissions[canonicalSessionID(row.id)]?.first(where: { $0.messageCount > row.messageCount }) {
                return projectRow(submitted)
            }
            return engineRow(row)
        }
        let liveIDs = Set(liveRows.map { canonicalSessionID($0.id) })
        let pending = cached.filter { !$0.isArchived && !liveIDs.contains(canonicalSessionID($0.sessionId)) }
        return pending.map(projectRow) + liveRows
    }

    private static func engineRow(_ session: EngineSession) -> WorkspaceSessionRow {
        WorkspaceSessionRow(
            id: session.id,
            title: session.title,
            mode: session.mode,
            modifiedAt: session.modifiedAt,
            relativeTime: session.relativeTime,
            messageCount: session.messageCount,
            transcriptPath: session.transcriptPath
        )
    }

    private static func projectRow(_ session: ProjectSessionSummary) -> WorkspaceSessionRow {
        WorkspaceSessionRow(
            id: session.sessionId,
            title: session.title,
            mode: session.mode,
            modifiedAt: session.modifiedAt,
            relativeTime: session.relativeTime,
            messageCount: session.messageCount,
            transcriptPath: session.transcriptPath
        )
    }
}
