import XCTest
@testable import LingxiCode

final class TeamsDirectoryReadTests: XCTestCase {
    private let ref = InboxRef(kind: .team, sourceId: "team", conversationId: "dm", generation: 3)

    private func state(_ id: String, shard: String, fields: [String: Any] = [:]) throws -> TeamDirectoryReadState {
        var record: [String: Any] = ["id": id, "shard": shard, "lastReadSeq": 2, "unreadCount": 0]
        record.merge(fields) { _, new in new }
        return try JSONDecoder().decode(TeamDirectoryReadState.self, from: JSONSerialization.data(withJSONObject: record))
    }

    @MainActor
    func testShardsRefetchOnlyAffectedRowsAndDiscardAnOutdatedResponse() throws {
        let cache = TeamDirectoryReadCache()
        let a = try state("a", shard: "1")
        let b = try state("b", shard: "9")
        cache.updateSignals(["1": 4, "9": 2])
        cache.updateDirectory(["a", "b"])
        let initial = try XCTUnwrap(cache.takeRequest())
        XCTAssertEqual(Set(initial.ids), ["a", "b"])
        cache.updateSignals(["1": 5, "9": 2])
        cache.receive([a, b], for: initial)
        XCTAssertEqual(cache.states, ["b": b])
        let retry = try XCTUnwrap(cache.takeRequest())
        XCTAssertEqual(retry.ids, ["a"])
        cache.receive([a], for: retry)
        cache.updateSignals(["1": 5, "9": 2])
        XCTAssertNil(cache.takeRequest())
        cache.updateSignals(["1": 5, "9": 3])
        let revoked = try XCTUnwrap(cache.takeRequest())
        XCTAssertEqual(revoked.ids, ["b"])
        cache.updateDirectory(["a"])
        cache.receive([b], for: revoked)
        cache.retry(revoked)
        XCTAssertEqual(cache.states, ["a": a])
        XCTAssertNil(cache.takeRequest())
    }

    @MainActor
    func testDirectoryBeyondFirstInboxPageHasBoundedNonoverlappingRequests() throws {
        let cache = TeamDirectoryReadCache()
        let ids = Set((0..<110).map { "id-\($0)" })
        cache.updateDirectory(ids)
        var received: Set<String> = []
        var sizes: [Int] = []
        while let request = cache.takeRequest() {
            sizes.append(request.ids.count)
            XCTAssertTrue(received.isDisjoint(with: request.ids))
            received.formUnion(request.ids)
        }
        XCTAssertEqual(sizes, [51, 51, 8])
        XCTAssertEqual(received, ids)
        cache.updateDirectory(ids)
        XCTAssertNil(cache.takeRequest())
    }

    @MainActor
    func testHotShardPublishesMonotonicCountsDuringEveryInflightInvalidation() throws {
        let cache = TeamDirectoryReadCache()
        cache.updateDirectory(["dm"])
        for revision in 1...3 {
            let request = try XCTUnwrap(cache.takeRequest())
            cache.updateSignals(["2": revision])
            let newer = try state("dm", shard: "2", fields: [
                "unreadCount": revision, "unreadSourceRevision": revision, "unreadStateRevision": revision
            ])
            cache.receive([newer], for: request)
            XCTAssertEqual(cache.states["dm"]?.unreadCount, revision)
        }
        let stale = try state("dm", shard: "2", fields: ["unreadCount": 0, "unreadSourceRevision": 4, "unreadStateRevision": 2])
        cache.receive([stale], for: try XCTUnwrap(cache.takeRequest()))
        XCTAssertEqual(cache.states["dm"]?.unreadCount, 3)
        XCTAssertFalse(cache.hasPending)
    }

    @MainActor
    func testOfflineOrRevokedDirectoryDropsValuesAndCannotAcceptAnEarlierAdmission() throws {
        let cache = TeamDirectoryReadCache()
        cache.updateDirectory(["dm"])
        let old = try XCTUnwrap(cache.takeRequest())
        let value = try state("dm", shard: "2")
        cache.receive([value], for: old)
        cache.updateDirectory([])
        XCTAssertNil(cache.states["dm"])
        cache.updateDirectory(["dm"])
        cache.receive([value], for: old)
        XCTAssertNil(cache.states["dm"])
        let fresh = try XCTUnwrap(cache.takeRequest())
        cache.receive([], for: fresh)
        XCTAssertEqual(cache.denied, ["dm"])
        XCTAssertNil(cache.states["dm"])
    }

    func testManualReminderHasNoNumericWeightWhenAggregatingRows() {
        let reminder = InboxUnread(count: 0, manual: true)
        XCTAssertTrue(reminder.isUnread)
        XCTAssertEqual((reminder + reminder).count, 0)
        XCTAssertEqual(reminder + InboxUnread(count: 4), InboxUnread(count: 4, manual: true))
    }

    func testProjectedCountsFreezeOnlyTheObservedBounds() throws {
        let projected = try state("dm", shard: "1", fields: [
            "unreadCount": 1, "manualUnread": true, "manualUnreadRevision": 7,
            "unreadSourceCursor": 12, "unreadSourceRevision": 15, "unreadStateRevision": 3,
            "pendingActionRevision": 4
        ]).inboxRow(for: ref, title: "DM", lastSeq: 14)
        XCTAssertEqual(projected.unread, InboxUnread(count: 1, manual: true))
        XCTAssertEqual(projected.frozenRead().through, 12)
        XCTAssertEqual(projected.frozenRead().manualUnreadRevision, 7)
        XCTAssertEqual(projected.frozenRead().observedPendingActionRevision, 4)

        let missing = try state("dm", shard: "1", fields: ["personalMissing": true, "lastReadSeq": 0, "unreadCount": 0])
            .inboxRow(for: ref, title: "DM", lastSeq: 30)
        XCTAssertEqual(missing.unread.count, 0)
        XCTAssertEqual(missing.frozenRead().through, 0)
        XCTAssertTrue(projected.isNewer(than: missing))
    }

    @MainActor
    func testMissingPersonalProjectionCannotClearAnObservedCount() throws {
        let cache = TeamDirectoryReadCache()
        cache.updateDirectory(["dm"])
        let projected = try state("dm", shard: "1", fields: [
            "unreadCount": 4, "unreadSourceCursor": 15, "unreadSourceRevision": 16, "unreadStateRevision": 2
        ])
        cache.receive([projected], for: try XCTUnwrap(cache.takeRequest()))
        cache.updateSignals(["1": 2])
        let missing = try state("dm", shard: "1", fields: ["personalMissing": true, "lastReadSeq": 0])
        cache.receive([missing], for: try XCTUnwrap(cache.takeRequest()))
        XCTAssertEqual(cache.states["dm"], projected)
    }

    func testQualifyingCellsWaitForTheInboxAndNeverJumpAVisibilityGap() {
        var seen = InboxReadVisibility()
        XCTAssertEqual(seen.observe([14, 15], after: 12), 12)
        XCTAssertEqual(seen.observe([], after: 13), 15)
        let row = InboxRow(key: ref.key, ref: ref, category: .team, title: "DM", sourceCursor: 14, readThrough: 13)
        XCTAssertEqual(row.frozenRead(through: 15).through, 14)
    }

    func testRecalledPreviewRowsDecode() throws {
        var row = InboxRow(key: ref.key, ref: ref, category: .team, title: "DM")
        row.previewRecalled = true
        let updated = try JSONEncoder().encode(row)
        XCTAssertEqual(try JSONDecoder().decode(InboxRow.self, from: updated).previewRecalled, true)
    }
}
