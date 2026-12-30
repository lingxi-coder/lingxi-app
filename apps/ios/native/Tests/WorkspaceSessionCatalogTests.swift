import Foundation
import XCTest
@testable import LingxiCode

@MainActor
final class WorkspaceSessionCatalogTests: XCTestCase {
    func testColdLaunchAnchorsStayOutOfHistoryAndSearchWithoutDeletingDraftOwners() {
        let labels = ["新对话", "New Conversation", "新對話", "新しい会話", "새 대화"]
        let anchors = (0..<50).map { n -> ProjectSessionSummary in
            var row = cached("s\(n)", pending: n >= 24)
            row.title = labels[n % labels.count]
            row.messageCount = 0
            row.transcriptPath = "/sessions/s\(n).jsonl"
            return row
        }
        let liveRows = anchors.prefix(10).map {
            EngineSession(id: $0.sessionId, title: "新对话", mode: .chat, messageCount: 0,
                          modifiedAt: nil, relativeTime: "", transcriptPath: $0.transcriptPath)
        }
        for live in [[], liveRows] {
            let all = WorkspaceGroupBuilder.mergedSessionRows(live: live, cached: anchors)
            XCTAssertEqual(all.count, 50)
            let hidden = WorkspaceGroupBuilder.visibleRows(all, mode: .chat, keep: { _ in false }, preview: { _ in nil })
            XCTAssertTrue(hidden.isEmpty)
            let visible = WorkspaceGroupBuilder.visibleRows(all, mode: .chat, keep: { ["s1", "s2"].contains($0) },
                                                          preview: { $0 == "s3" ? "unsent idea" : nil })
            XCTAssertEqual(Set(visible.map(\.id)), ["s1", "s2", "s3"])
            let seed = WorkspaceGroupSeed(scope: .global, kind: .global, title: "Global", subtitle: nil,
                                          updatedAt: nil, sessions: visible)
            let found = RecentSessionsBuilder.groups(seeds: [seed], mode: .chat, query: "idea", pinnedAt: [:])
                .flatMap(\.sessions)
            XCTAssertEqual(found.map(\.id), ["s3"])
            XCTAssertEqual(found.first?.displayTitle, "unsent idea")
            XCTAssertEqual(found.first?.transcriptPath, "/sessions/s3.jsonl")
            XCTAssertNotEqual(found.first?.title, "unsent idea")
        }
    }

    func testNamedEmptyAndSubmittedSessionsSurviveDraftFiltering() {
        var explicit = cached("explicit")
        explicit.messageCount = 0
        explicit.hasUserTitle = true
        explicit.title = "新对话"
        var named = cached("named")
        named.messageCount = 0
        var sent = cached("sent")
        sent.title = "New Conversation"
        var code = named
        code.mode = .code
        code.sessionId = "code"
        let all = WorkspaceGroupBuilder.mergedSessionRows(live: [], cached: [explicit, named, sent, code])
        let visible = WorkspaceGroupBuilder.visibleRows(all, mode: .chat, keep: { _ in false }, preview: { _ in nil })
        XCTAssertEqual(visible.map(\.id), ["explicit", "named", "sent"])
    }

    func testConfirmationWithAnchorTitleKeepsFirstPromptUntilAnActualRename() {
        let pending = cached("first", pending: true)
        var confirmed = live("first", title: "新对话")
        let merged = WorkspaceGroupBuilder.mergedSessionRows(live: [confirmed], cached: [pending])
        XCTAssertEqual(merged.map(\.title), ["First prompt"])
        XCTAssertEqual(merged.map(\.messageCount), [2])
        confirmed.hasUserTitle = true
        let renamed = WorkspaceGroupBuilder.mergedSessionRows(live: [confirmed], cached: [pending])
        XCTAssertEqual(renamed.map(\.title), ["新对话"])
    }

    func testRecentProjectionRetainsTheDisplayedPhysicalSource() {
        let id = "11111111-2222-4333-8444-555555555555"
        var active = live(id)
        active.transcriptPath = "/sessions/original/\(id).jsonl"
        let cachedCopy = ProjectSessionSummary(sessionId: id, title: "A different source", messageCount: 1,
            relativeTime: "Now", updatedAt: Date(), mode: .chat,
            transcriptPath: "/sessions/copy/\(id).jsonl")
        let liveRows = WorkspaceGroupBuilder.mergedSessionRows(live: [active], cached: [cachedCopy])
        let cachedRows = WorkspaceGroupBuilder.mergedSessionRows(live: [], cached: [cachedCopy])
        for (rows, expected) in [(liveRows, active.transcriptPath), (cachedRows, cachedCopy.transcriptPath)] {
            let seed = WorkspaceGroupSeed(scope: .global, kind: .global, title: "Global", subtitle: nil,
                                          updatedAt: nil, sessions: rows)
            let recent = RecentSessionsBuilder.groups(seeds: [seed], mode: .chat, query: "", pinnedAt: [:])
                .flatMap(\.sessions)
            XCTAssertEqual(recent.count, 1)
            XCTAssertEqual(recent.first?.transcriptPath, expected)
            XCTAssertEqual(recent.first?.scope, .global)
        }
    }

    func testPendingSessionIsVisibleWhileLiveCatalogIsStale() {
        let pending = cached("pending", pending: true)
        let rows = WorkspaceGroupBuilder.mergedSessionRows(live: [], cached: [pending])
        XCTAssertEqual(rows.map(\.id), ["pending"])
        XCTAssertEqual(rows.first?.title, pending.title)
        XCTAssertEqual(rows.first?.mode, .chat)
    }

    func testLiveConfirmationReplacesPendingRowWithoutDuplicate() {
        let rows = WorkspaceGroupBuilder.mergedSessionRows(
            live: [live("pending", title: "Confirmed title")],
            cached: [cached("pending", pending: true)]
        )
        XCTAssertEqual(rows.map(\.id), ["pending"])
        XCTAssertEqual(rows.first?.title, "Confirmed title")
        XCTAssertEqual(rows.first?.messageCount, 2)
    }

    func testArchivedCacheSuppressesLiveAndCachedRows() {
        let rows = WorkspaceGroupBuilder.mergedSessionRows(
            live: [live("archived"), live("visible")],
            cached: [cached("archived", archived: true), cached("offline-archived", archived: true)]
        )
        XCTAssertEqual(rows.map(\.id), ["visible"])
    }

    func testArchivedAndPendingRowsRecognizeUUIDCase() {
        let id = "11111111-aaaa-4333-8444-555555555555"
        let alias = id.uppercased()
        let old = EngineSession(id: alias, title: "Draft", mode: .chat, messageCount: 0,
                                modifiedAt: nil, relativeTime: "")
        XCTAssertTrue(WorkspaceGroupBuilder.mergedSessionRows(live: [old], cached: [cached(id, archived: true)]).isEmpty)
        let pending = WorkspaceGroupBuilder.mergedSessionRows(live: [old], cached: [cached(id, pending: true)])
        XCTAssertEqual(pending.map(\.title), ["First prompt"])
        let confirmed = WorkspaceGroupBuilder.mergedSessionRows(live: [live(alias)], cached: [cached(id, pending: true)])
        XCTAssertEqual(confirmed.map(\.title), ["Live"])
    }

    func testRestoredPendingRowAppearsBeforeCatalogCatchesUp() {
        let rows = WorkspaceGroupBuilder.mergedSessionRows(
            live: [live("existing")],
            cached: [cached("restored", pending: true), cached("existing")]
        )
        XCTAssertEqual(Set(rows.map(\.id)), ["restored", "existing"])
        XCTAssertEqual(rows.count, 2)
    }

    func testPendingSubmissionWinsAgainstExistingEmptyLiveRow() {
        let pending = cached("first", pending: true)
        let stale = EngineSession(id: "first", title: "New conversation", mode: .chat, messageCount: 0,
                                  modifiedAt: Date(timeIntervalSince1970: 999), relativeTime: "Before")
        let rows = WorkspaceGroupBuilder.mergedSessionRows(live: [stale], cached: [pending])
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows.first?.title, pending.title)
        XCTAssertEqual(rows.first?.messageCount, 1)
        let confirmed = WorkspaceGroupBuilder.mergedSessionRows(live: [live("first", title: "Confirmed")], cached: [pending])
        XCTAssertEqual(confirmed.first?.title, "Confirmed")
    }

    private func cached(_ id: String, archived: Bool = false, pending: Bool = false) -> ProjectSessionSummary {
        ProjectSessionSummary(sessionId: id, title: "First prompt", messageCount: 1, relativeTime: "Now",
                              updatedAt: Date(timeIntervalSince1970: 1000), mode: .chat,
                              isArchived: archived, pendingCatalogConfirmation: pending)
    }

    private func live(_ id: String, title: String = "Live") -> EngineSession {
        EngineSession(id: id, title: title, mode: .chat, messageCount: 2,
                      modifiedAt: Date(timeIntervalSince1970: 1001), relativeTime: "Now")
    }
}
