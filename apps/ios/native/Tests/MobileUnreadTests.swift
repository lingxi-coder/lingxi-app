import XCTest
@testable import LingxiCode

final class MobileUnreadTests: XCTestCase {
    func testConsecutiveNonCountingPagesKeepTheBoundaryAndRespectGaps() {
        var reader = InboxReadVisibility()
        for first in stride(from: 1, through: 250, by: 50) {
            XCTAssertEqual(reader.observe([], after: 0, bridges: Set(first..<(first + 50))), 0)
        }
        XCTAssertEqual(reader.observe([252], after: 0), 0)
        XCTAssertEqual(reader.observe([], after: 0, bridges: [251, 253]), 252)
    }

    func testKnownPageBoundarySurvivesPagingButAGapDoesNot() {
        for bridge in [Set<Int>(), Set([50])] {
            var reader = InboxReadVisibility()
            XCTAssertEqual(reader.observe([], after: 49, bridges: bridge), 49)
            XCTAssertEqual(reader.observe([51], after: 49), bridge.isEmpty ? 49 : 51)
        }
    }

    func testObserverAndRequesterHaveIndependentReadBoundaries() {
        for viewer in ["observer", "sender"] {
            var reader = InboxReadVisibility()
            let bridges: Set<Int> = InboxReadPolicy.bridge(recalled: false, authorKind: "user", authorUID: "sender", viewer: viewer) ? [1] : []
            let cursor = reader.observe(Array(2...31), after: 0, bridges: bridges)
            XCTAssertEqual(cursor, viewer == "observer" ? 0 : 31)
            XCTAssertEqual(reader.observe([1], after: 0), 31)
        }
    }

    func testRecallDoesNotBridgeUnloadedRowsOrAcknowledgeTheTail() {
        var reader = InboxReadVisibility()
        XCTAssertTrue(InboxReadPolicy.bridge(recalled: true, authorKind: "user", authorUID: "other", viewer: "me"))
        XCTAssertFalse(InboxReadPolicy.bridge(recalled: false, authorKind: "shared_bot", authorUID: "me", viewer: "me"))
        XCTAssertEqual(reader.observe([3], after: 0, bridges: [1]), 0)
        XCTAssertEqual(reader.observe([], after: 0, bridges: [1, 2, 4]), 3)
    }

    func testReceiptMustCoverTheWholePersonalRange() {
        XCTAssertEqual(InboxReadPolicy.count(kind: "bot_dm", messages: 31, confirmed: 0, upper: 31), 31)
        XCTAssertEqual(InboxReadPolicy.count(kind: "bot_dm", messages: 31, confirmed: 30, upper: 31), 31)
        XCTAssertEqual(InboxReadPolicy.count(kind: "bot_dm", messages: 31, confirmed: 31, upper: 31), 0)
        XCTAssertEqual(InboxReadPolicy.count(kind: "bot_dm", messages: 1, confirmed: 31, upper: 32), 1)
        XCTAssertEqual(InboxReadPolicy.count(kind: "channel", messages: 1, confirmed: 31, upper: 31), 1)
    }

    func testManualReminderSurvivesReceiptAndDirectoryReplay() {
        let ref = InboxRef(kind: .team, sourceId: "team", conversationId: "observed", generation: 1)
        let chat = TeamMessageConversation(id: "observed", kind: "bot_dm", title: "Bot",
            participants: ["user:other", "shared_bot:bot"], lastSeq: 31, lastChangeSeq: 40, lastReadSeq: 31)
        var row = InboxRow(key: ref.key, ref: ref, category: .team, title: "Bot", sourceCursor: 31,
                           unreadCount: 31, manualUnread: true)
        XCTAssertEqual(chat.badge(row, directoryCursor: 31).count, 31)
        var confirmed = chat
        confirmed.confirmedReadSeq = 31
        XCTAssertEqual(confirmed.badge(row, directoryCursor: 31), InboxUnread(count: 0, manual: true))
        row.unreadCount = 1
        XCTAssertEqual(confirmed.badge(row, directoryCursor: 32).count, 1)
        XCTAssertEqual(chat.merging(confirmed).confirmedReadSeq, 31)
    }

    func testLateReadinessAllowsSeekUntilUserNavigation() {
        func seek(_ baseline: Int, online: Bool = true, count: Int = 31, automatic: Bool = true) -> Int? {
            InboxReadPolicy.unreadStart(kind: "bot_dm", through: baseline, first: 751, last: 800, latest: 800,
                                        online: online, unread: count, automatic: automatic)
        }
        XCTAssertNil(seek(Int.max))
        XCTAssertNil(seek(10, online: false))
        XCTAssertNil(seek(10, count: 0))
        XCTAssertEqual(seek(10), 11)
        XCTAssertNil(seek(10, automatic: false))
        XCTAssertEqual(InboxReadPolicy.unreadStart(kind: "bot_dm", through: 90, first: 1, last: 50, latest: 100), 91)
    }

    func testHistoryAndNotificationBoundaries() {
        XCTAssertEqual(InboxReadPolicy.unreadStart(kind: "bot_dm", through: 10, first: 751, last: 800, latest: 800), 11)
        XCTAssertNil(InboxReadPolicy.unreadStart(kind: "bot_dm", through: 10, first: 11, last: 60, latest: 800))
        XCTAssertNil(InboxReadPolicy.unreadStart(kind: "bot_dm", through: 800, first: 751, last: 800, latest: 800))
        XCTAssertTrue(InboxReadPolicy.needsTally(count: 18, acknowledged: true, discounted: false))
        XCTAssertFalse(InboxReadPolicy.needsTally(count: 18, acknowledged: false, discounted: false))
        XCTAssertFalse(InboxReadPolicy.needsTally(count: 18, acknowledged: true, discounted: true))
    }
}
