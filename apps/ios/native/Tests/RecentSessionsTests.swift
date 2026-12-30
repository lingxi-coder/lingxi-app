import XCTest
@testable import LingxiCode

final class RecentSessionsTests: XCTestCase {
    @MainActor
    func testConversationTitleUsesLiveCatalogEvenWhenTranscriptIsNew() {
        let model = ConversationModel(persistDisclosures: false)
        model.isNew = true
        model.engineSessions = [EngineSession(
            id: "named", title: "用户指定的 Session 名称", mode: .chat,
            messageCount: 0, modifiedAt: nil, relativeTime: ""
        )]
        XCTAssertEqual(model.sessionReference(for: "named", cachedTitle: "旧名称").title,
                       "用户指定的 Session 名称")
        model.engineSessions = [EngineSession(
            id: "named", title: "更新后的名称", mode: .chat,
            messageCount: 0, modifiedAt: nil, relativeTime: ""
        )]
        XCTAssertEqual(model.sessionReference(for: "named", cachedTitle: "旧名称").title,
                       "更新后的名称")
        var anchor = EngineSession(id: "named", title: "新对话", mode: .chat,
                                   messageCount: 2, modifiedAt: nil, relativeTime: "")
        model.engineSessions = [anchor]
        XCTAssertEqual(model.sessionReference(for: "named", cachedTitle: "First prompt").title, "First prompt")
        anchor.hasUserTitle = true
        model.engineSessions = [anchor]
        XCTAssertEqual(model.sessionReference(for: "named", cachedTitle: "First prompt").title, "新对话")
        // A delayed catalog for a different session never supplies this title.
        XCTAssertEqual(model.sessionReference(for: "other", cachedTitle: "全局缓存名称").title,
                       "全局缓存名称")
        XCTAssertEqual(model.sessionReference(for: "other").title,
                       String(localized: "chat_new_conversation"))
    }

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }

    /// 2026-01-15 12:00 UTC.
    private let now = Date(timeIntervalSince1970: 1_768_478_400)

    private func row(
        _ id: String,
        mode: SessionMode = .code,
        title: String? = nil,
        daysAgo: Double? = 0
    ) -> WorkspaceSessionRow {
        WorkspaceSessionRow(
            id: id,
            title: title ?? id,
            mode: mode,
            modifiedAt: daysAgo.map { now.addingTimeInterval(-$0 * 86_400) },
            relativeTime: "",
            messageCount: 1,
            transcriptPath: "/sessions/\(id).jsonl"
        )
    }

    private func seed(
        _ scope: ConversationScope,
        _ title: String,
        _ rows: [WorkspaceSessionRow]
    ) -> WorkspaceGroupSeed {
        WorkspaceGroupSeed(
            scope: scope,
            kind: scope == .global ? .global : .project,
            title: title,
            subtitle: nil,
            updatedAt: nil,
            sessions: rows
        )
    }

    private func groups(
        _ seeds: [WorkspaceGroupSeed],
        mode: SessionMode = .code,
        query: String = "",
        pinnedAt: [String: Date] = [:],
        statusFor: (String) -> RecentStatus = { _ in .idle }
    ) -> [RecentGroup] {
        RecentSessionsBuilder.groups(
            seeds: seeds,
            mode: mode,
            query: query,
            pinnedAt: pinnedAt,
            statusFor: statusFor,
            now: now,
            calendar: calendar
        )
    }

    func testBucketsFollowLocalCalendarDays() {
        let result = groups([
            seed(.global, "Global", [
                row("today", daysAgo: 0),
                row("yesterday", daysAgo: 1),
                row("two-days", daysAgo: 2),
                row("six-days", daysAgo: 6),
                row("seven-days", daysAgo: 7),
                row("unknown", daysAgo: nil),
            ])
        ])

        XCTAssertEqual(result.map(\.bucket), [.today, .yesterday, .lastWeek, .earlier])
        XCTAssertEqual(result[0].sessions.map(\.id), ["today"])
        XCTAssertEqual(result[1].sessions.map(\.id), ["yesterday"])
        XCTAssertEqual(result[2].sessions.map(\.id), ["two-days", "six-days"])
        XCTAssertEqual(result[3].sessions.map(\.id), ["seven-days", "unknown"])
    }

    func testPinnedSessionsLeadRegardlessOfAgeAndLatestPinIsFirst() {
        let result = groups(
            [
                seed(.global, "Global", [
                    row("recent", daysAgo: 0),
                    row("old-pin", daysAgo: 30),
                    row("new-pin", daysAgo: 20),
                ])
            ],
            pinnedAt: [
                "old-pin": now.addingTimeInterval(-500),
                "new-pin": now.addingTimeInterval(-10),
            ]
        )

        XCTAssertEqual(result.map(\.bucket), [.pinned, .today])
        XCTAssertEqual(result[0].sessions.map(\.id), ["new-pin", "old-pin"])
    }

    func testFilterNarrowsByModeAcrossWorkspaces() {
        let seeds = [
            seed(.global, "Global", [row("g-chat", mode: .chat), row("g-code", mode: .code)]),
            seed(.project("p"), "Alpha", [row("p-chat", mode: .chat, daysAgo: 1)]),
        ]

        XCTAssertEqual(groups(seeds, mode: .chat).flatMap(\.sessions).map(\.id), ["g-chat", "p-chat"])
        XCTAssertEqual(groups(seeds, mode: .code).flatMap(\.sessions).map(\.id), ["g-code"])
    }

    func testRowsCarryTheirWorkspaceAndMode() {
        let result = groups([
            seed(.project("p"), "Alpha", [row("s", mode: .chat)])
        ], mode: .chat)
        let session = try! XCTUnwrap(result.first?.sessions.first)

        XCTAssertEqual(session.scope, .project("p"))
        XCTAssertEqual(session.workspaceKey, "project.p")
        XCTAssertEqual(session.workspaceName, "Alpha")
        XCTAssertEqual(session.mode, .chat)
    }

    func testSearchMatchesTitleAndWorkspaceName() {
        let seeds = [
            seed(.global, "Global", [row("a", title: "Build spec"), row("b", title: "Notes")]),
            seed(.project("alpha"), "Alpha", [row("c", title: "Unrelated")]),
        ]

        XCTAssertEqual(groups(seeds, query: "spec").flatMap(\.sessions).map(\.id), ["a"])
        XCTAssertEqual(groups(seeds, query: "alpha").flatMap(\.sessions).map(\.id), ["c"])
        XCTAssertTrue(groups(seeds, query: "nothing-matches").isEmpty)
    }

    func testDuplicateSessionIDsAreListedOnce() {
        let result = groups([
            seed(.global, "Global", [row("dup")]),
            seed(.project("p"), "Alpha", [row("dup")]),
        ])

        XCTAssertEqual(result.flatMap(\.sessions).map(\.id), ["dup"])
        XCTAssertEqual(result.first?.sessions.first?.scope, .global)
    }

    func testModeSelectionPrecedesCanonicalUUIDDeduplication() {
        let id = "11111111-aaaa-4333-8444-555555555555"
        let result = groups([
            seed(.global, "Global", [row(id, mode: .chat)]),
            seed(.project("p"), "Alpha", [row(id), row(id.uppercased())]),
        ])
        XCTAssertEqual(result.flatMap(\.sessions).map(\.id), [id])
        XCTAssertEqual(result.first?.sessions.first?.scope, .project("p"))
    }

    func testProjectPreviewIncludesUnreadAndActiveRowsOnce() {
        let rows = (1...7).map { row("s\($0)", daysAgo: Double($0)) }
        let sessions = groups([seed(.project("p"), "Alpha", rows)]).flatMap(\.sessions)
        let preview = RecentSessionsBuilder.projectSessionPreview(sessions, activeSession: "s7") {
            ["s2", "s5", "s7"].contains($0.id)
        }
        XCTAssertEqual(preview.map(\.id), ["s1", "s2", "s3", "s5", "s7"])
    }

    func testStandaloneDragSpansDaysKeepsHiddenRowsAndIgnoresOtherOwners() throws {
        let global = (0...4).map { row("s\($0)", mode: .chat, daysAgo: Double($0)) }
        let rows = groups([
            seed(.global, "Global", global),
            seed(.project("p"), "Alpha", [row("p1", mode: .chat, daysAgo: 0.5)]),
        ], mode: .chat).flatMap(\.sessions)
        let shown = rows.filter { ["s0", "s2", "s4", "p1"].contains($0.id) }
        let choice = try XCTUnwrap(RecentSessionsBuilder.ordersForRows(rows, visible: shown)["chat:global"])
        let moved = try XCTUnwrap(choice.reorderedIDs([choice.visible[1], choice.visible[2], choice.visible[0]]))
        XCTAssertEqual(moved, ["s2", "s1", "s4", "s3", "s0"])
        let preferences = ["chat:global": moved, "code:global": ["s4", "s2"]]
        let ordered = RecentSessionsBuilder.orderedInScopes(rows, orders: preferences)
        XCTAssertEqual(ordered.map(\.id), ["s2", "p1", "s1", "s4", "s3", "s0"])
        XCTAssertNil(SessionOrder(rows: rows, visible: shown).reorderedIDs(Array(shown.reversed())))
    }

    func testManualOrderPreservesHiddenSlotsAndKeepsNewRowsFirst() throws {
        let rows = (1...6).map { row("s\($0)", daysAgo: Double($0)) }
        let sessions = groups([seed(.project("p"), "Alpha", rows)]).flatMap(\.sessions)
        let preview = RecentSessionsBuilder.projectSessionPreview(sessions, activeSession: "") { $0.id == "s6" }
        let order = try XCTUnwrap(RecentSessionsBuilder.reorderedSessionIDs(sessions, visible: preview, from: 3, to: 2))
        XCTAssertEqual(order, ["s1", "s2", "s6", "s4", "s5", "s3"])
        let fresh = groups([seed(.project("p"), "Alpha", [row("a"), row("b")])]).flatMap(\.sessions)
        XCTAssertEqual(RecentSessionsBuilder.ordered(fresh + sessions, by: order).map(\.id), ["a", "b"] + order)
        XCTAssertNil(RecentSessionsBuilder.reorderedSessionIDs(sessions, visible: preview, from: 0, to: -1))
        XCTAssertNil(RecentSessionsBuilder.reorderedSessionIDs(sessions, visible: preview, from: 3, to: 3))
        XCTAssertNil(RecentSessionsBuilder.reorderedSessionIDs(sessions, visible: Array(preview.reversed()), from: 1, to: 0))
    }

    func testSearchIncludesRelativeTime() {
        let timed = WorkspaceSessionRow(id: "s", title: "Build", mode: .code, modifiedAt: now,
                                        relativeTime: "Yesterday", messageCount: 1, transcriptPath: "/s")
        let result = groups([seed(.global, "Global", [row("other"), timed])], query: " yesterday ")
        XCTAssertEqual(result.flatMap(\.sessions).map(\.id), ["s"])
    }

    func testReadActionsStayWithTheExactLocalSourceAndTranscript() throws {
        let selected = try XCTUnwrap(groups([seed(.global, "Global", [row("s")])]).first?.sessions.first)
        let ref = InboxRef(kind: .assistant, sourceId: "local", conversationId: "s", generation: 1)
        let item = InboxRow(key: ref.key, ref: ref, category: .assistant, title: "Local", manualUnread: true)
        var cached = ProjectSessionSummary(sessionId: "s", title: "Local", messageCount: 1, relativeTime: "",
                                           updatedAt: now, transcriptPath: selected.transcriptPath)
        let entry = InboxLocalSession(session: cached, scope: .global, context: nil, ref: ref)
        XCTAssertTrue(selected.matchesInboxEntry(entry, row: item))
        var remote = item
        remote.remoteHostId = "host"
        XCTAssertFalse(selected.matchesInboxEntry(entry, row: remote))
        let mismatched = InboxLocalSession(session: cached, scope: .project("p"), context: nil, ref: ref)
        XCTAssertFalse(selected.matchesInboxEntry(mismatched, row: item))
        cached.transcriptPath = "/other.jsonl"
        let changed = InboxLocalSession(session: cached, scope: .global, context: nil, ref: ref)
        XCTAssertFalse(selected.matchesInboxEntry(changed, row: item))
    }

    func testStatusComesFromTheLiveSessionOnly() {
        let result = groups(
            [seed(.global, "Global", [row("live"), row("idle", daysAgo: 1)])],
            statusFor: { $0 == "live" ? .awaitingConfirmation : .idle }
        )

        XCTAssertEqual(result.flatMap(\.sessions).first { $0.id == "live" }?.status, .awaitingConfirmation)
        XCTAssertEqual(result.flatMap(\.sessions).first { $0.id == "idle" }?.status, .idle)
    }

    func testFutureTimestampsReadAsToday() {
        let result = groups([seed(.global, "Global", [row("skewed", daysAgo: -3)])])

        XCTAssertEqual(result.map(\.bucket), [.today])
    }

    func testProjectSessionsFilterAndOrderNewestFirst() {
        let rows = [
            row("old-code", mode: .code, daysAgo: 9),
            row("chat", mode: .chat, daysAgo: 5),
            row("new-code", mode: .code, daysAgo: 1),
        ]

        XCTAssertEqual(RecentSessionsBuilder.sessions(in: rows, mode: .chat).map(\.id), ["chat"])
        XCTAssertEqual(
            RecentSessionsBuilder.sessions(in: rows, mode: .code).map(\.id),
            ["new-code", "old-code"]
        )
    }

    private func project(
        _ id: String,
        name: String? = nil,
        updatedDaysAgo: Double = 100,
        sessions: [ProjectSessionSummary] = []
    ) -> ProjectSnapshot {
        ProjectSnapshot(
            record: ProjectRecord(
                id: id,
                name: name ?? id,
                storageKind: .internal,
                createdAt: now,
                updatedAt: now.addingTimeInterval(-updatedDaysAgo * 86_400)
            ),
            workspace: ProjectWorkspace(projectId: id, hostURL: URL(fileURLWithPath: "/tmp/\(id)")),
            sessions: sessions
        )
    }

    func testTheCodePageListsEveryEntryOnceWithProjectsAndSessionsPinnedTogether() {
        let result = groups(
            [
                seed(.global, "Global", [row("loose", mode: .code), row("pinned-loose", mode: .code)]),
                seed(.project("plain"), "Plain", [row("in-plain", mode: .code)]),
                seed(.project("pinned"), "Pinned", [row("in-pinned", mode: .code), row("pinned-in-pinned", mode: .code)]),
            ],
            pinnedAt: ["pinned-loose": now, "pinned-in-pinned": now.addingTimeInterval(-20)]
        )
        let home = RecentSessionsBuilder.codeHome(
            groups: result, projects: [project("plain"), project("pinned")],
            projectPinnedAt: [ConversationScope.project("pinned").workspaceKey: now.addingTimeInterval(-10)])

        XCTAssertEqual(home.pins.map(\.id), ["session:pinned-loose", "project:pinned", "session:pinned-in-pinned"])
        XCTAssertEqual(home.projects, ["plain"])
        XCTAssertEqual(home.loose.map(\.id), ["loose"])
        XCTAssertEqual(home.sessions.mapValues { $0.map(\.id) }, ["plain": ["in-plain"], "pinned": ["in-pinned"]])
    }

    func testPinnedProjectsLeadAndUnpinnedOrderByActivityThenName() {
        let busy = ProjectSessionSummary(
            sessionId: "s",
            title: "s",
            messageCount: 1,
            relativeTime: "",
            updatedAt: now.addingTimeInterval(-86_400)
        )
        let projects = [
            project("b", name: "Bravo"),
            project("a", name: "Alpha"),
            project("busy", sessions: [busy]),
            project("pinned", updatedDaysAgo: 400),
        ]

        let sorted = RecentSessionsBuilder.sortedProjects(
            projects,
            pinnedAt: ["project.pinned": now]
        )

        XCTAssertEqual(sorted.map(\.id), ["pinned", "busy", "a", "b"])
    }
}
