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
    var hasUserTitle = false
    var draftPreview: String?
    var displayTitle: String { draftPreview ?? title }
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
        let indexed = Dictionary(grouping: cached, by: { canonicalSessionID($0.sessionId) })
        let liveRows = live.filter { !archived.contains(canonicalSessionID($0.id)) }.map { row in
            let saved = indexed[canonicalSessionID(row.id)]?.first {
                $0.mode == row.mode && ($0.transcriptPath == nil || row.transcriptPath == nil || $0.transcriptPath == row.transcriptPath)
            }
            if let saved, saved.pendingCatalogConfirmation && saved.messageCount > row.messageCount {
                return projectRow(saved)
            }
            let fallback = SessionDraftPolicy.titleFallback(for: row.title, hasUserTitle: row.hasUserTitle, cached: saved)
            return engineRow(row, fallback: fallback)
        }
        let liveIDs = Set(liveRows.map { canonicalSessionID($0.id) })
        let pending = cached.filter { !$0.isArchived && !liveIDs.contains(canonicalSessionID($0.sessionId)) }
        return pending.map(projectRow) + liveRows
    }

    /// Keep empty engine anchors available for exact restoration, without
    /// publishing them as history. Never write composer text to the catalog.
    static func visibleRows(_ rows: [WorkspaceSessionRow], mode: SessionMode,
                            keep: (String) -> Bool, preview: (String) -> String?) -> [WorkspaceSessionRow] {
        rows.compactMap { row in
            guard row.mode == mode else { return nil }
            guard row.messageCount == 0, !row.hasUserTitle, SessionDraftPolicy.isPlaceholder(row.title) else { return row }
            var result = row
            result.draftPreview = preview(row.id)
            return result.draftPreview != nil || keep(row.id) ? result : nil
        }
    }

    private static func engineRow(_ session: EngineSession, fallback: ProjectSessionSummary?) -> WorkspaceSessionRow {
        WorkspaceSessionRow(
            id: session.id,
            title: fallback?.title ?? session.title,
            mode: session.mode,
            modifiedAt: session.modifiedAt,
            relativeTime: session.relativeTime,
            messageCount: session.messageCount,
            transcriptPath: session.transcriptPath,
            hasUserTitle: fallback?.hasUserTitle ?? session.hasUserTitle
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
            transcriptPath: session.transcriptPath,
            hasUserTitle: session.hasUserTitle
        )
    }
}
