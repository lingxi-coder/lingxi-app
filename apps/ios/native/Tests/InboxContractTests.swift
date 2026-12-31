import Foundation
import XCTest
@testable import LingxiCode

final class InboxContractTests: XCTestCase {
    private let ref = InboxRef(kind: .team, sourceId: "pair", conversationId: "friend_chat", generation: 3)

    private func friendRow() -> InboxRow {
        InboxRow(key: ref.key, ref: ref, category: .friend, title: "Friend",
                 sourceCursor: 18, readThrough: 11, unreadCount: 4, pendingActionCount: 1,
                 manualUnread: true, manualUnreadRevision: 5)
    }

    @MainActor
    func testDraftWritesAreCoalescedOrderedAndIndependentOfTheInboxQueue() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = InboxDraftFiles(root: directory)
        let drafts = InboxDrafts(files: files)
        drafts.select("alice")
        for index in 1...100 { drafts.save(Data("input-\(index)".utf8), for: "thread") }
        let before = try await files.load("alice")
        XCTAssertTrue(before.isEmpty)
        drafts.flush()
        drafts.save(nil, for: "thread")
        drafts.save(Data("kept".utf8), for: "second")
        drafts.select("bob")
        XCTAssertNil(drafts.draft(for: "second"))
        drafts.save(Data("other".utf8), for: "thread")
        drafts.select("alice")
        try await drafts.restore()
        XCTAssertNil(drafts.draft(for: "thread"))
        XCTAssertEqual(drafts.draft(for: "second"), Data("kept".utf8))
        let bob = try await files.load("bob")
        XCTAssertEqual(bob, ["thread": Data("other".utf8)])
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appending(path: InboxFiles.accountKey("alice") + "/state.json").path))
    }

    func testPrivateChatDraftPreviewOmitsTaskAnswersAndKeepsUnicodeIntact() {
        var draft = TeamComposerDraft(text: "  hello\n  everyone  ")
        XCTAssertEqual(draft.inboxPreview, "hello everyone")
        draft.text = " \n "
        XCTAssertNil(draft.inboxPreview)
        draft.text = String(repeating: "a", count: 159) + "🐦"
        XCTAssertEqual(draft.inboxPreview, String(repeating: "a", count: 159))
        draft.answer = TeamAnswerBinding(uid: "me", teamId: ref.sourceId, generation: ref.generation,
                                        conversationId: ref.conversationId, channelGeneration: nil,
                                        taskId: "task", questionId: "question", waitId: "wait")
        XCTAssertNil(draft.inboxPreview)
    }

    func testPrivateChatSummaryPutsDraftBeforeRecallAndAvoidsRepeatedSources() {
        var row = friendRow()
        row.sourceLabel = "  Pair  "
        row.preview = "Old message"
        row.previewRecalled = true
        row.notificationMode = .none
        let draft = "Great idea"
        let summary = InboxConversationSummary(row, draft: draft)
        XCTAssertEqual(summary.preview.byline, "Pair")
        XCTAssertEqual(summary.preview.text, String(localized: "inbox_draft \(draft)"))
        XCTAssertEqual(summary.context, String(localized: "inbox_muted"))
        XCTAssertFalse(summary.attention)

        row.sourceLabel = "Friend"
        let recalled = InboxConversationSummary(row, draft: nil)
        XCTAssertNil(recalled.preview.byline)
        XCTAssertEqual(recalled.preview.text, String(localized: "teams_message_recalled"))
        row.previewRecalled = false
        row.preview = ""
        row.title = ""
        row.sourceLabel = "Pair"
        let empty = InboxConversationSummary(row, draft: nil)
        XCTAssertEqual(empty.title, String(localized: "friends_title"))
        XCTAssertNil(empty.preview.byline)
        XCTAssertEqual(empty.preview.text, "Pair")
    }

    func testPrivateChatSummaryStatusPrecedenceAndEmphasis() {
        var row = friendRow()
        row.preview = "Reviewed"
        row.state = "running"
        let running = InboxConversationSummary(row, draft: nil)
        XCTAssertEqual(running.preview.text, String(localized: "chat_agent_group_running") + " · Reviewed")
        XCTAssertFalse(running.attention)
        row.offline = true
        let offline = InboxConversationSummary(row, draft: nil)
        XCTAssertEqual(offline.preview.text, String(localized: "remote_offline") + " · Reviewed")
        XCTAssertTrue(offline.attention)
        row.state = "failed"
        XCTAssertEqual(InboxConversationSummary(row, draft: nil).preview.text, String(localized: "inbox_failure") + " · Reviewed")
        row.attentionKind = "input"
        XCTAssertEqual(InboxConversationSummary(row, draft: nil).preview.text, String(localized: "inbox_input") + " · Reviewed")
        row.state = "waiting_for_approval"
        XCTAssertEqual(InboxConversationSummary(row, draft: nil).preview.text, String(localized: "inbox_approval") + " · Reviewed")
    }

    func testPrivateChatsRequireTheHumanFriendConversation() {
        var row = friendRow()
        XCTAssertTrue(row.isPrivateChat)
        row.conversationKind = "dm"
        XCTAssertTrue(row.isPrivateChat)
        for kind in ["channel", "group", "bot_dm"] {
            row.conversationKind = kind
            XCTAssertFalse(row.isPrivateChat)
        }
        row.conversationKind = "dm"
        row.category = .team
        XCTAssertFalse(row.isPrivateChat)
    }

    func testCanonicalFriendIdentityAndGeneration() throws {
        let row = friendRow()
        XCTAssertTrue(row.valid)
        XCTAssertEqual(row.id, "team:pair:friend_chat")
        XCTAssertEqual(InboxRef(key: row.key, generation: 3), ref)
        XCTAssertNotEqual(InboxRef(key: row.key, generation: 4), ref)
        XCTAssertNil(InboxRef(key: "friend:pair:friend_chat", generation: 3))
        XCTAssertNil(InboxRef(key: "team:pair:../friend_chat", generation: 3))
        XCTAssertNil(InboxRef(key: row.key, generation: 0))
        let wire = try JSONEncoder().encode(row)
        XCTAssertEqual(try JSONDecoder().decode(InboxRow.self, from: wire), row)
    }

    func testFrozenReadAndNewManualReminderRemainIndependent() {
        let row = friendRow()
        let frozen = row.frozenRead()
        XCTAssertEqual(frozen.through, 18)
        XCTAssertEqual(frozen.manualUnreadRevision, 5)
        var state = InboxAccountState()
        state.applyLocal(.init(action: .markUnread, ref: ref), row: row)
        state.applyLocal(.init(frozen), row: row)
        XCTAssertEqual(state.personal[row.key]?.readThrough, 18)
        XCTAssertTrue(state.personal[row.key]?.manualUnread == true)
        XCTAssertEqual(state.personal[row.key]?.manualUnreadRevision, 6)
        XCTAssertTrue(row.needsAttention)
    }

    func testArchivedMutedConversationsRemainDiscoverableByUnreadOrAttention() {
        var row = friendRow()
        row.archived = true
        row.notificationMode = .none
        XCTAssertFalse(InboxFilter.all.accepts(row, archivedOnly: false))
        XCTAssertTrue(InboxFilter.all.accepts(row, archivedOnly: true))
        XCTAssertTrue(InboxFilter.unread.accepts(row, archivedOnly: false))
        XCTAssertTrue(InboxFilter.attention.accepts(row, archivedOnly: false))
        XCTAssertTrue(InboxFilter.unread.accepts(row, archivedOnly: true))
        XCTAssertTrue(InboxFilter.attention.accepts(row, archivedOnly: true))

        row.unreadCount = 0
        row.manualUnread = false
        XCTAssertFalse(InboxFilter.unread.accepts(row, archivedOnly: false))
        XCTAssertTrue(InboxFilter.attention.accepts(row, archivedOnly: false))
        XCTAssertTrue(row.archived)
        XCTAssertEqual(row.notificationMode, .none)

        row.archived = false
        XCTAssertTrue(InboxFilter.all.accepts(row, archivedOnly: false))
        XCTAssertFalse(InboxFilter.attention.accepts(row, archivedOnly: true))
    }

    func testJournalOnlyTouchesAdmittedOrConfirmedRows() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = InboxOperationJournal(directory: directory)
        let initial = try journal.load()
        var saved = initial
        saved.assistantSync = true
        let wire = InboxOperation(friendRow().frozenRead(through: 12))
        try saved.enqueue([wire])
        try journal.save(saved, replacing: initial)
        saved = try journal.load()
        let other = InboxOperationJournal(directory: directory)
        let stale = try other.load()
        var next = saved
        try next.enqueue([InboxOperation(friendRow().frozenRead(through: 14))], inFlight: wire.id)
        try next.enqueue([InboxOperation(friendRow().frozenRead(through: 16))], inFlight: wire.id)
        XCTAssertEqual(next.queue.changed, [1])
        XCTAssertEqual(next.queue.encodedBytes, try JSONEncoder().encode(next.queue).count)
        try journal.save(next, replacing: saved)
        XCTAssertThrowsError(try other.save(stale, replacing: stale))
        saved = try journal.load()
        XCTAssertEqual(saved.queue.map(\.through), [12, 16])
        next = saved
        next.queue.acknowledgeFirst()
        XCTAssertEqual(next.queue.changed, [0])
        try journal.save(next, replacing: saved)
        let restored = try InboxOperationJournal(directory: directory).load()
        XCTAssertEqual(restored.queue.map(\.through), [16])
        XCTAssertTrue(restored.assistantSync)
    }

    func testQueueByteBudgetAndMergeIndexSurvivePageBoundaries() throws {
        let operations = (0..<300).map { n in
            InboxOperation(action: .markRead, ref: InboxRef(kind: .team, sourceId: "scope", conversationId: "chat\(n)", generation: 3))
        }
        let expected = try JSONEncoder().encode(operations).count
        var state = InboxAccountState()
        XCTAssertThrowsError(try state.enqueue(operations, maxBytes: expected - 1))
        XCTAssertTrue(state.queue.isEmpty)
        try state.enqueue(operations, maxBytes: expected)
        for _ in 0..<145 { state.queue.acknowledgeFirst() }
        state.queue.markPersisted()
        var merged = operations[200]
        merged.through = 7
        try state.enqueue([merged])
        XCTAssertEqual(state.queue.changed, [200])
        XCTAssertEqual(state.queue[200].through, 7)
        XCTAssertEqual(state.queue.encodedBytes, try JSONEncoder().encode(state.queue).count)
        state.queue.removeAll { $0.id == operations[200].id }
        try state.enqueue([merged])
        XCTAssertEqual(state.queue.last?.through, 7)
        XCTAssertEqual(state.queue.encodedBytes, try JSONEncoder().encode(state.queue).count)
    }

    func testOutboxCoalescesReadsAndKeepsOrderAcrossReminderAndInFlight() throws {
        let row = friendRow()
        let first = InboxOperation(row.frozenRead(through: 14))
        var state = InboxAccountState()
        try state.enqueue([first, .init(row.frozenRead(through: 12))])
        XCTAssertEqual(state.queue.map(\.through), [14])
        let wire = state.queue[0]
        let reminder = InboxOperation(action: .markUnread, ref: ref)
        try state.enqueue([.init(row.frozenRead(through: 16)), reminder, .init(row.frozenRead(through: 18))], inFlight: wire.id)
        XCTAssertEqual(state.queue.map(\.action), [.markRead, .markRead, .markUnread, .markRead])
        XCTAssertEqual(state.queue.map(\.through), [14, 16, nil, 18])
    }

    func testDisablingAnAssistantSourceDropsCloudWritesButKeepsLocalReadAndOtherSources() throws {
        let local = InboxRef(kind: .assistant, sourceId: "device", conversationId: "a", generation: 1)
        let other = InboxRef(kind: .assistant, sourceId: "other", conversationId: "b", generation: 1)
        var row = InboxRow(key: local.key, ref: local, category: .assistant, title: "Assistant")
        row.sourceCursor = 11
        let localRead = InboxOperation(row.frozenRead())
        let unrelated = InboxOperation(action: .markUnread, ref: other)
        let close = InboxOperation(action: .assistantSync, ref: local)
        var state = InboxAccountState()
        state.applyLocal(localRead, row: row)
        try state.enqueue([localRead, unrelated, close, InboxOperation(friendRow().frozenRead())])
        state.retireAssistantWrites(for: [local.sourceId])
        let restored = try JSONDecoder().decode(InboxAccountState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restored.personal[local.key]?.readThrough, 11)
        XCTAssertEqual(restored.queue.map(\.action), [.markUnread, .assistantSync, .markRead])
    }

    func testReceiptConflictRebasesLaterOptOutAndRequiresFreshOptIn() throws {
        var state = InboxAccountState()
        let rejected = InboxOperation(action: .peerReceipts, enabled: true)
        let team = InboxOperation(friendRow().frozenRead())
        var later = InboxOperation(action: .peerReceipts, enabled: false)
        later.precedingDMReceiptsOperationID = rejected.id
        try state.enqueue([rejected, team, later], inFlight: rejected.id)
        state.reconcileReceiptConflict(enabled: true, revision: 4)
        XCTAssertEqual(state.queue.first, team)
        let retried = try XCTUnwrap(state.queue.last)
        XCTAssertFalse(try XCTUnwrap(retried.enabled))
        XCTAssertEqual(retried.expectedDMReceiptsRevision, 4)
        XCTAssertNil(retried.precedingDMReceiptsOperationID)
        XCTAssertNotEqual(retried.id, later.id)

        state.queue = [rejected]
        state.reconcileReceiptConflict(enabled: false, revision: 5)
        XCTAssertTrue(state.queue.isEmpty)
        XCTAssertFalse(state.peerReceipts)
    }

    func testPublicationRestoresLocalReadInItsNewGenerationWithoutConsumingCloudAttention() throws {
        let ref = InboxRef(kind: .assistant, sourceId: "device", conversationId: "session", generation: 1)
        var row = InboxRow(key: ref.key, ref: ref, category: .assistant, title: "Assistant")
        row.sourceCursor = 11
        var state = InboxAccountState()
        state.applyLocal(InboxOperation(row.frozenRead(through: 11)), row: row)
        let activity = InboxAssistantActivity(sourceId: ref.sourceId, cursor: 10, baselineCursor: 7,
                                              lastMeaningfulAt: 200, previewKind: "reply", pendingActionCount: 0,
                                              failed: false, sourceRevision: 4)
        let upload = InboxOperation(action: .assistantSummary, ref: ref, summary: InboxAssistantSummary(activity: activity))
        XCTAssertNil(state.assistantReadAfterPublication(upload, generation: 3))
        state.assistantSync = true
        let read = try XCTUnwrap(state.assistantReadAfterPublication(upload, generation: 3))
        XCTAssertEqual(read.generation, 3)
        XCTAssertEqual(read.through, 10)
        XCTAssertEqual(read.preserveManualUnread, true)
        XCTAssertNil(read.observedPendingActionRevision)
        XCTAssertNil(read.observedFailureRevision)
    }

    func testTallInboxMessageCanMeetDwellGeometry() {
        XCTAssertTrue(InboxReadVisibility.isExposed(top: -2000, bottom: 8000, viewport: 500))
        XCTAssertFalse(InboxReadVisibility.isExposed(top: 451, bottom: 8000, viewport: 500))
        XCTAssertTrue(InboxReadVisibility.isExposed(top: 450, bottom: 8000, viewport: 500))
        XCTAssertFalse(InboxReadVisibility.isExposed(top: -100, bottom: 0, viewport: 500))
    }

    func testAdmissionBackpressureLeavesDurableQueueUnchanged() throws {
        var state = InboxAccountState()
        try state.enqueue([.init(friendRow().frozenRead())])
        let saved = state
        XCTAssertThrowsError(try state.enqueue([.init(action: .markUnread, ref: ref)], maxEntries: 1))
        XCTAssertThrowsError(try state.enqueue([.init(action: .markUnread, ref: ref)], maxBytes: 1))
        XCTAssertEqual(saved, state)
        XCTAssertEqual(try JSONDecoder().decode(InboxAccountState.self, from: JSONEncoder().encode(state)), saved)
    }

    func testUnpinSurvivesRestartAndMergesWithPreferenceChanges() throws {
        var state = InboxAccountState()
        try state.enqueue([.init(action: .preferences, ref: ref, preferences: .init(pinOrder: 30, notificationMode: .all)),
                           .init(action: .preferences, ref: ref, preferences: .init(clearPin: true, archived: true))])
        let persisted = try JSONEncoder().encode(state)
        state = try JSONDecoder().decode(InboxAccountState.self, from: persisted)
        let operation = try XCTUnwrap(state.queue.first)
        let patch = try XCTUnwrap(operation.preferences)
        let original = try operation.preferenceRequest()
        let retry = try JSONDecoder().decode(InboxOperation.self, from: JSONEncoder().encode(operation)).preferenceRequest()
        XCTAssertEqual(original["operationId"] as? String, operation.id)
        XCTAssertEqual(try JSONSerialization.data(withJSONObject: original, options: .sortedKeys),
                       try JSONSerialization.data(withJSONObject: retry, options: .sortedKeys))
        XCTAssertTrue(patch.clearPin == true)
        XCTAssertNil(patch.pinOrder)
        XCTAssertEqual(patch.notificationMode, .all)
        XCTAssertTrue(patch.archived == true)
        let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? [String: Any])
        XCTAssertTrue(wire["pinOrder"] is NSNull)
    }

    func testVisibilityNeverJumpsOverUnseenMiddle() {
        var visibility = InboxReadVisibility()
        XCTAssertEqual(visibility.observe([17, 18], after: 11), 11)
        XCTAssertEqual(visibility.observe([12, 13], after: 11), 13)
        XCTAssertEqual(visibility.observe([15, 16], after: 13), 13)
        XCTAssertEqual(visibility.observe([14], after: 13), 18)
        XCTAssertEqual(visibility.observe([3], after: 18), 18)
    }

    func testAssistantOnlyCountsCommittedActivityAboveBaseline() {
        let assistant = InboxRef(kind: .assistant, sourceId: "device", conversationId: "session", generation: 1)
        let row = InboxRow(key: assistant.key, ref: assistant, category: .assistant, title: "Assistant")
        let activity = InboxAssistantActivity(sourceId: assistant.sourceId, cursor: 9, baselineCursor: 7,
                                              lastMeaningfulAt: 600, previewKind: "reply", pendingActionCount: 1,
                                              failed: false, sourceRevision: 20)
        let ready = InboxAssistantSummary(activity: activity).updating(row)
        XCTAssertEqual(ready.readThrough, 7)
        XCTAssertEqual(ready.unreadCount, 2)
        XCTAssertTrue(ready.needsAttention)
        XCTAssertEqual(ready.sourceRevision, 20)
    }

    func testPrivateAssistantPublicationOnlySuppressesRetainedExactEvents() {
        let key = "assistant:device:chat"
        let approval = InboxAssistantPendingAction(id: String(repeating: "a", count: 64), kind: .approval)
        let input = InboxAssistantPendingAction(id: String(repeating: "b", count: 64), kind: .input)
        let result = NotificationRow(id: NotificationRow.localID(key: key, kind: "completion", revision: 10), key: key,
                                     generation: 1, through: 6, kind: "completion", title: "Chat", sourceLabel: "Assistant",
                                     lastActivityAt: 30, localResultRevision: 10)
        let pending = fixtureActionNotice(key: key, action: approval, at: 31)
        let activity = InboxAssistantActivity(sourceId: "device", cursor: 6, baselineCursor: 0, lastMeaningfulAt: 30,
                                               previewKind: "reply", pendingActionCount: 2, failed: false, sourceRevision: 11,
                                               pendingActionKind: .approval, pendingActionRevision: 2,
                                               exactPendingActions: .init(at: 31, actions: [approval, input]))
        let next = InboxAssistantActivity(sourceId: "device", cursor: 7, baselineCursor: 0, lastMeaningfulAt: 32,
                                           previewKind: "reply", pendingActionCount: 1, failed: false, sourceRevision: 12,
                                           pendingActionKind: .input, pendingActionRevision: 3,
                                           exactPendingActions: .init(at: 32, actions: [input]))
        XCTAssertEqual(InboxAssistantSummary(activity: activity).privateNoticeVersions(key: key, retained: [pending, result]),
                       InboxPrivateNoticeVersions(through: 6, pendingActionIds: [approval.id]))
        XCTAssertTrue(InboxAssistantSummary(activity: next).privateNoticeVersions(key: key, retained: [pending, result]).isEmpty)
    }

    func testExactActionSidecarValidatesRevisionCountKindsAndNormalizedDigests() throws {
        let activity = InboxAssistantActivity(sourceId: "device", cursor: 0, baselineCursor: 0, lastMeaningfulAt: 0,
            previewKind: nil, pendingActionCount: 2, failed: false, sourceRevision: 8, pendingActionRevision: 4)
        let a = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE"
        let b = "11111111-2222-4333-8444-555555555555"
        func sidecar(revision: Int = 4, leases: [[String: String]]) throws -> Data {
            try JSONSerialization.data(withJSONObject: ["revision": revision, "at": 5, "leases": leases])
        }
        let leases = [["key": a, "kind": "approval"], ["key": b, "kind": "input"]]
        let result = try XCTUnwrap(InboxAssistantPendingActions.decode(sidecar(leases: leases), for: activity))
        XCTAssertEqual(result.at, 5)
        XCTAssertEqual(Set(result.actions.map(\.id)), Set([a, b].map { InboxFiles.accountKey($0.lowercased()) }))
        XCTAssertEqual(Set(result.actions.map(\.kind)), [.approval, .input])
        XCTAssertNil(try InboxAssistantPendingActions.decode(sidecar(revision: 3, leases: leases), for: activity))
        XCTAssertNil(try InboxAssistantPendingActions.decode(sidecar(leases: Array(leases.prefix(1))), for: activity))
        XCTAssertNil(try InboxAssistantPendingActions.decode(sidecar(leases: [leases[0], ["key": a.lowercased(), "kind": "input"]]), for: activity))
        XCTAssertNil(try InboxAssistantPendingActions.decode(sidecar(leases: [leases[0], ["key": b, "kind": "prompt"]]), for: activity))
        XCTAssertNil(InboxAssistantPendingActions.decode(Data(repeating: 0, count: 16_385), for: activity))
        XCTAssertNil(activity.notificationActions)
    }

    func testPendingNotificationSurvivesGuestInitializationAndOnlyRestoresItsOwner() {
        let pending = PendingInboxNotification(id: fixtureNotice(1).id, recipient: "owner")
        XCTAssertTrue(pending.belongsToAccountTransition(from: nil, to: nil))
        XCTAssertTrue(pending.belongsToAccountTransition(from: nil, to: "owner"))
        XCTAssertFalse(pending.belongsToAccountTransition(from: nil, to: "another"))
        XCTAssertFalse(pending.belongsToAccountTransition(from: "owner", to: nil))
    }

    func testNotificationIDRequiresTheCorrectAccountRouteAndExpiry() {
        let id = String(repeating: "a", count: 64)
        let payload: [AnyHashable: Any] = [
            "kind": "notification", "recipientUid": "account", "expiresAt": "3000",
            "route": "notifications/" + id, "notificationId": id
        ]
        XCTAssertEqual(InboxPush.notificationID(payload, currentUID: "account", now: 2000), id)
        XCTAssertNil(InboxPush.notificationID(payload, currentUID: "different", now: 2000))
        XCTAssertNil(InboxPush.notificationID(payload, currentUID: "account", now: 3000))
        var invalid = payload
        invalid["route"] = "inbox/" + id
        XCTAssertNil(InboxPush.notificationID(invalid, currentUID: "account", now: 2000))
    }

    func testOrdinaryNotificationsFollowTheSharedGroupingFixture() throws {
        struct Vectors: Decodable { let kindsNewestFirst: [String]; let groups: [Int]; let initialCount: Int }
        let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "notification-vectors", withExtension: "json"))
        let scenario = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: file))
        let rows = scenario.kindsNewestFirst.enumerated().map { index, kind in
            NotificationRow(id: String(format: "%064x", index), key: ref.key, generation: ref.generation,
                            through: index, kind: kind, title: "Channel", sourceLabel: "Team", lastActivityAt: 100 - Int64(index))
        }
        XCTAssertEqual(notificationGroups(rows).map(\.count), scenario.groups)
        XCTAssertEqual(rows.filter { $0.seenAt == nil }.count, scenario.initialCount)
    }

    func testNotificationGroupKeepsLatestTimeAndReflectsUnseenChildren() {
        var latest = fixtureNotice(1), older = fixtureNotice(2)
        latest.seenAt = 1000
        let group = NotificationGroup(id: "room", rows: [latest, older])
        let summary = NotificationSummary(latest, group: group)
        XCTAssertTrue(summary.unread)
        XCTAssertEqual(summary.lastActivityAt, latest.lastActivityAt)
        XCTAssertEqual(summary.subtitle, "Team · " + String(localized: "notifications_messages \(group.rows.count)"))
        XCTAssertFalse(NotificationSummary(latest).unread)
        older.seenAt = 0 // Local optimistic receipt.
        XCTAssertFalse(NotificationSummary(latest, group: .init(id: "room", rows: [latest, older])).unread)
    }

    func testResolvedNotificationsReplacePendingInstructions() {
        var action = NotificationRow(id: "a", key: ref.key, generation: ref.generation, through: 1,
                                     kind: "approval", title: "Deploy", sourceLabel: "", lastActivityAt: 1,
                                     result: "pending")
        XCTAssertEqual(NotificationSummary(action).tone, .pending)
        XCTAssertEqual(NotificationSummary(action).subtitle, String(localized: "notifications_kind_approval"))
        action.result = "approved"
        XCTAssertEqual(NotificationSummary(action).tone, .positive)
        XCTAssertEqual(NotificationSummary(action).subtitle,
                       String(localized: "teams_approval_tag") + " · " + String(localized: "notifications_result_approved"))
        action.result = "unavailable"
        XCTAssertEqual(NotificationSummary(action).tone, .neutral)
        let input = NotificationRow(id: "b", key: ref.key, generation: ref.generation, through: 2,
                                    kind: "input", title: "Deploy", sourceLabel: "Project", lastActivityAt: 3,
                                    result: "processed")
        XCTAssertEqual(NotificationSummary(input).subtitle, ["Project", String(localized: "services_question"),
                                                              String(localized: "notifications_result_processed")].joined(separator: " · "))
    }

    func testAssistantTwoCommittedResultsSeenOutOfOrderAdvanceOnlyContiguously() {
        let first = UUID()
        let second = UUID()
        let earlierBlockOfFirstResult = UUID()
        let page = [
            InboxAssistantReadEntry(cursor: 12, resultUuids: [earlierBlockOfFirstResult.uuidString, first.uuidString]),
            InboxAssistantReadEntry(cursor: 13, resultUuids: [second.uuidString])
        ]
        var exposure = InboxAssistantReadWindow()
        exposure.confirm([second, earlierBlockOfFirstResult])
        XCTAssertEqual(exposure.advance(page, after: 11), 11)
        exposure.confirm([first])
        XCTAssertEqual(exposure.advance(page, after: 11), 13)
        XCTAssertEqual(exposure.advance(page, after: 11), 13)

        var differentPresentation = InboxAssistantReadWindow()
        differentPresentation.confirm([first])
        XCTAssertEqual(differentPresentation.advance(page, after: 11), 12)
    }

    func testAssistantApprovalHasIndependentRevisionAndTimestamp() {
        let assistant = InboxRef(kind: .assistant, sourceId: "device", conversationId: "session", generation: 1)
        let row = InboxRow(key: assistant.key, ref: assistant, category: .assistant, title: "Assistant")
        let activity = InboxAssistantActivity(sourceId: assistant.sourceId, cursor: 0, baselineCursor: 0,
                                              lastMeaningfulAt: 0, previewKind: nil, pendingActionCount: 1,
                                              failed: false, sourceRevision: 3, pendingActionKind: .approval,
                                              pendingActionAt: 6_000, pendingActionRevision: 2)
        let summary = InboxAssistantSummary(activity: activity).updating(row)
        XCTAssertEqual(summary.state, "waiting_for_approval")
        XCTAssertEqual(summary.lastActivityAt, 6_000)
        XCTAssertEqual(summary.frozenRead().observedPendingActionRevision, 2)
        XCTAssertEqual(summary.frozenRead().through, 0)
        XCTAssertTrue(summary.needsAttention)
        XCTAssertFalse(summary.isUnread)
    }

    func testNestedStaleMembershipPrunesOnlyRejectedSourceGeneration() throws {
        let failure = InboxAuthorityFailure(status: 409,
            data: Data(#"{"error":{"code":"STALE_MEMBERSHIP"}}"#.utf8))
        XCTAssertEqual(failure.code, "STALE_MEMBERSHIP")
        XCTAssertTrue(failure.authorityDenied)
        let anotherThread = InboxRef(kind: .team, sourceId: ref.sourceId, conversationId: "channel", generation: ref.generation)
        let otherSource = InboxRef(kind: .team, sourceId: "elsewhere", conversationId: "channel", generation: ref.generation)
        let newGeneration = InboxRef(kind: .team, sourceId: ref.sourceId, conversationId: "channel", generation: ref.generation + 1)
        let refused = InboxOperation(action: .markUnread, ref: ref)
        let independent = InboxOperation(action: .markUnread, ref: otherSource)
        let renewal = InboxOperation(action: .markUnread, ref: newGeneration)
        var state = InboxAccountState()
        try state.enqueue([refused, .init(action: .markUnread, ref: anotherThread), independent, renewal])
        state.discardRejected(refused, rejected: ref, failure: failure)
        XCTAssertEqual(state.queue, [independent, renewal])
    }

    func testCacheEncodesEscapedRowsOnceAndKeepsTheOriginalBudgetBoundary() throws {
        var row = friendRow()
        row.title = "测试 🐦\n\"quoted\" \\ /"
        let first = InboxCachedRow(row: row, verifiedAt: 5_000)
        let second = InboxCachedRow(row: friendRow(), verifiedAt: 6_000)
        let rows = [first, second]
        let exact = try rows.reduce(2) { try $0 + JSONEncoder().encode($1).count + 1 }
        XCTAssertEqual(InboxFiles.encodeCache([]), Data("[]".utf8))
        for (budget, expected) in [(2, []), (exact - 1, [first]), (exact, rows)] {
            let data = InboxFiles.encodeCache(rows, budget: budget)
            XCTAssertLessThanOrEqual(data.count, budget)
            XCTAssertEqual(try JSONDecoder().decode([InboxCachedRow].self, from: data), expected)
        }
    }

    func testCachedCloudRowExpiresAndDenialRevokesBeforeLease() throws {
        let row = friendRow()
        let record = InboxCachedRow(row: row, verifiedAt: 5_000)
        let restored = try JSONDecoder().decode(InboxCachedRow.self, from: JSONEncoder().encode(record))
        XCTAssertTrue(restored.isAuthorized(at: 5_000 + InboxCachedRow.lease - 1))
        XCTAssertFalse(restored.isAuthorized(at: 5_000 + InboxCachedRow.lease))
        XCTAssertFalse(restored.isAuthorized(at: 4_999))
        let denied = InboxAuthorityFailure(status: 403, data: Data(#"{"error":{"code":"SOURCE_ACCESS_REQUIRED"}}"#.utf8))
        XCTAssertTrue(denied.revokes(row.ref, rejected: row.ref))
        let other = InboxRef(kind: .team, sourceId: row.ref.sourceId, conversationId: "different", generation: row.ref.generation)
        XCTAssertFalse(denied.revokes(other, rejected: row.ref))
    }

    func testPrivateChatSearchCombinesArchiveAndUnread() {
        let prefix = InboxTitleSearch.prefix("  ＦＲ ")
        var match = friendRow()
        match.archived = true
        var read = match
        read.unreadCount = 0
        read.manualUnread = false
        let request = InboxListRequest(filter: .unread, category: nil, archived: true, searchPrefix: prefix, after: nil)
        XCTAssertTrue(InboxFilter.unread.accepts(match, archivedOnly: true))
        XCTAssertFalse(InboxFilter.unread.accepts(read, archivedOnly: true))
        XCTAssertFalse(InboxFilter.unread.accepts(friendRow(), archivedOnly: true))
        XCTAssertEqual(request.requestValues["filter"] as? String, "unread")
        XCTAssertEqual(request.requestValues["archived"] as? Bool, true)
        XCTAssertEqual(request.requestValues["searchPrefix"] as? String, "fr")
    }

    func testIndexedTitleSearchUsesGlobalQueryAndReplaysServerCursor() throws {
        XCTAssertEqual(InboxTitleSearch.limited("  ＦＩｌｅ  "), "  ＦＩｌｅ  ")
        let longInput = String(repeating: "X", count: 119)
        XCTAssertEqual(InboxTitleSearch.limited(longInput + "🐦"), longInput)
        let prefix = InboxTitleSearch.prefix("  ＦＩｌｅ  ")
        XCTAssertEqual(prefix, "file")
        XCTAssertNil(InboxTitleSearch.prefix("  "))
        XCTAssertEqual(InboxTitleSearch.prefix(String(repeating: "x", count: 119) + "🐦")?.utf16.count, 119)

        let first = InboxListRequest(filter: .unread, category: .assistant, archived: false, searchPrefix: prefix, after: nil)
        XCTAssertEqual(first.requestValues["action"] as? String, "list")
        XCTAssertEqual(first.requestValues["searchPrefix"] as? String, "file")
        XCTAssertEqual(first.requestValues["filter"] as? String, "unread")
        XCTAssertEqual(first.requestValues["category"] as? String, "assistant")
        XCTAssertNil(first.requestValues["after"])

        let cursorJSON = Data(#"{"lastActivityAt":27,"key":"assistant:source:thread","titleSort":"file plan"}"#.utf8)
        let cursor = try JSONDecoder().decode(InboxCursor.self, from: cursorJSON)
        XCTAssertEqual(try JSONDecoder().decode(InboxCursor.self, from: JSONEncoder().encode(cursor)), cursor)
        let next = InboxListRequest(filter: .unread, category: .assistant, archived: false, searchPrefix: prefix, after: cursor)
        let after = try XCTUnwrap(next.requestValues["after"] as? [String: Any])
        XCTAssertEqual(after["titleSort"] as? String, "file plan")
        XCTAssertEqual(after["key"] as? String, cursor.key)
        XCTAssertNil(after["pinOrder"])
        XCTAssertTrue(InboxCursor(lastActivityAt: 27, key: cursor.key).requestValues["pinOrder"] is NSNull)
    }

    func testIdleCloudLeaseRenewsBeforeTheHardDeadline() {
        let seenAt: Int64 = 100_000
        let first = InboxCachedRow(row: friendRow(), verifiedAt: seenAt)
        let renewal = InboxCachedRow.renewAt(verifiedAt: seenAt, attemptedAt: nil)
        let deadline = seenAt + InboxCachedRow.lease
        XCTAssertLessThan(renewal, deadline)
        XCTAssertTrue(first.isAuthorized(at: renewal))
        XCTAssertFalse(first.isAuthorized(at: deadline))
        XCTAssertGreaterThan(InboxCachedRow.renewAt(verifiedAt: seenAt, attemptedAt: renewal), renewal)
        let authenticatedAgain = InboxCachedRow(row: first.row, verifiedAt: renewal + 1)
        XCTAssertTrue(authenticatedAgain.isAuthorized(at: deadline))
    }

    func testFrozenManualAndPreferenceCommandsRetainSeparateCASRevisions() throws {
        var row = friendRow()
        row.preferencesRevision = 7
        let reminder = InboxOperation(markingUnread: row)
        let pin = InboxOperation(preferences: .init(pinOrder: 3), row: row)
        XCTAssertEqual(reminder.expectedManualUnreadRevision, 5)
        XCTAssertEqual(pin.expectedPreferencesRevision, 7)
        row.preferencesRevision = 8
        let newer = InboxOperation(preferences: .init(archived: true), row: row)
        XCTAssertNil(pin.coalescing(newer))
        var state = InboxAccountState()
        try state.enqueue([reminder, pin, newer])
        let restored = try JSONDecoder().decode(InboxAccountState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restored.queue.map(\.expectedPreferencesRevision), [nil, 7, 8])
        XCTAssertEqual(restored.queue.first?.expectedManualUnreadRevision, 5)
    }

    func testGlobalReadBatchResumesOnlyJobCreatedAtIntentAndFreezesLocalCursor() throws {
        let assistant = InboxRef(kind: .assistant, sourceId: "device", conversationId: "session", generation: 1)
        let row = InboxRow(key: assistant.key, ref: assistant, category: .assistant, title: "Archived Assistant",
                           sourceCursor: 18, readThrough: 11, unreadCount: 7, pendingActionCount: 1,
                           pendingActionRevision: 4, manualUnread: true, manualUnreadRevision: 5,
                           notificationMode: .none, archived: true)
        let batch = InboxReadBatch(id: "intent", requestedAt: 1234)
        XCTAssertEqual(batch.createRequest["operationId"] as? String, "intent")
        XCTAssertEqual(batch.createRequest["requestedAt"] as? Int64, 1234)
        XCTAssertNil(batch.createRequest["archived"])

        var state = InboxAccountState()
        state.beginReadBatch(batch, localRows: [row])
        let restarted = try JSONDecoder().decode(InboxAccountState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restarted.readBatch?.statusRequest, ["action": "readBatchStatus", "jobId": "intent"])
        XCTAssertNil(restarted.readBatch?.statusRequest["requestedAt"])
        var arriving = row
        arriving.sourceCursor += 1
        XCTAssertEqual(restarted.personal[row.key]?.readThrough, row.sourceCursor)
        XCTAssertEqual(restarted.personal[row.key]?.archived, true)
        XCTAssertEqual(restarted.personal[row.key]?.notificationMode, InboxNotificationMode.none)
        XCTAssertEqual(restarted.personal[row.key]?.manualUnread, false)
        XCTAssertLessThan(restarted.personal[row.key]?.readThrough ?? 0, arriving.sourceCursor)
        XCTAssertTrue(arriving.needsAttention)
    }

    func testAssistantThreadSharingAndStatusOnlyFailureSurviveRoundTrip() throws {
        let assistant = InboxRef(kind: .assistant, sourceId: "device", conversationId: "session", generation: 1)
        var state = InboxAccountState()
        XCTAssertTrue(state.sharesAssistant(assistant.key))
        let privateChoice = state.setSharing(false, for: assistant.key)
        state = try JSONDecoder().decode(InboxAccountState.self, from: JSONEncoder().encode(state))
        XCTAssertFalse(state.sharesAssistant(assistant.key))
        XCTAssertGreaterThan(state.setSharing(true, for: assistant.key).revision, privateChoice.revision)

        let failure = InboxAssistantActivity(sourceId: assistant.sourceId, cursor: 0, baselineCursor: 0,
            lastMeaningfulAt: 0, previewKind: nil, pendingActionCount: 0, failed: true, sourceRevision: 1,
            failureAt: 1234, failureRevision: 1)
        let restored = try JSONDecoder().decode(InboxAssistantActivity.self, from: JSONEncoder().encode(failure))
        let row = InboxRow(key: assistant.key, ref: assistant, category: .assistant, title: "Assistant")
        let failed = InboxAssistantSummary(activity: restored).updating(row)
        XCTAssertEqual(failed.lastActivityAt, 1234)
        XCTAssertEqual(restored.failureRevision, 1)
        XCTAssertEqual(failed.state, "failed")
        XCTAssertEqual(failed.frozenRead().observedFailureRevision, 1)
        XCTAssertEqual(InboxOperation(failed.frozenRead()).observedFailureRevision, 1)
        XCTAssertNil(failed.frozenRead(through: failed.sourceCursor, observesFailure: false).observedFailureRevision)
        XCTAssertTrue(failed.needsAttention)
        XCTAssertFalse(failed.isUnread)
    }

    func testNoticePreviewRetainsBoundedAnchorAndRejectsWrongIdentity() throws {
        let target = InboxNoticeTarget(through: 18, messageId: "result", taskId: "task")
        XCTAssertEqual(target.exclusiveBefore, 19)
        XCTAssertTrue(target.matches(seq: 18, messageID: "result", taskIDs: ["task"]))
        XCTAssertFalse(target.matches(seq: 19, messageID: "result", taskIDs: ["task"]))
        XCTAssertFalse(target.matches(seq: 18, messageID: "other", taskIDs: ["task"]))
        XCTAssertFalse(target.matches(seq: 18, messageID: "result", taskIDs: []))
        let response = #"{"available":true,"messages":[{"role":"assistant","transcript_uuid":"result","blocks":[{"type":"text","text":"Committed answer"},{"type":"tool_use","input_json":"private"}]}]}"#
        XCTAssertEqual(InboxAssistantPreviewBody.text(from: response, verifying: "result"), ["Committed answer"])
        XCTAssertEqual(InboxAssistantPreviewBody.text(from: response, verifying: "other"), [])
    }
}

private func fixtureActionNotice(key: String, action: InboxAssistantPendingAction, at: Int64) -> NotificationRow {
    NotificationRow(id: NotificationRow.localActionNoticeID(key: key, actionID: action.id), key: key,
                    generation: 1, through: 6, kind: action.kind.rawValue, title: "Chat", sourceLabel: "Assistant",
                    lastActivityAt: at, result: "pending", localActionID: action.id)
}

private func fixtureNotice(_ index: Int) -> NotificationRow {
    NotificationRow(id: String(format: "%064x", index), key: "team:team:room", generation: 1,
                    through: index + 1, kind: "message", title: "Test", sourceLabel: "Team",
                    lastActivityAt: Int64(1000 - index), messageId: "m\(index)")
}

@MainActor
private final class NotificationAPIFixture: NotificationAPI {
    private struct Detail: Encodable { let item: NotificationRow }
    private struct Seen: Encodable { let seen: [NotificationReceipt] }
    var rows = (0..<500).map(fixtureNotice)
    var requests: [[String: Any]] = []
    var serverCount = 9
    var holdNextReceipt = false
    var receiptGate: CheckedContinuation<Void, Never>?
    var holdNextCount = false
    var failHeldCount = false
    var countGate: CheckedContinuation<Void, Never>?
    var holdNextPage = false
    var pageGate: CheckedContinuation<Void, Never>?

    func fetch<T: Decodable>(_ body: [String: Any]) async throws -> T {
        requests.append(body)
        let bytes: Data
        switch body["action"] as? String {
        case "notices":
            let after = body["after"] as? [String: Any]
            let start = after.flatMap { value in rows.firstIndex { $0.id == value["key"] as? String } }.map { $0 + 1 } ?? 0
            let slice = Array(rows.dropFirst(start).prefix(50))
            let cursor = start + slice.count < rows.count ? slice.last.map { InboxCursor(lastActivityAt: $0.lastActivityAt, key: $0.id) } : nil
            bytes = try JSONEncoder().encode(NotificationPage(items: slice, next: cursor))
            if holdNextPage {
                holdNextPage = false
                await withCheckedContinuation { pageGate = $0 }
            }
        case "notificationItems":
            let ids = Set(body["ids"] as? [String] ?? [])
            bytes = try JSONEncoder().encode(NotificationPage(items: rows.filter { ids.contains($0.id) }, next: nil))
        case "notice":
            let row = try XCTUnwrap(rows.first(where: { $0.id == body["id"] as? String }))
            bytes = try JSONEncoder().encode(Detail(item: row))
        case "notificationCount":
            bytes = try JSONEncoder().encode(["count": serverCount])
            if holdNextCount {
                holdNextCount = false
                await withCheckedContinuation { countGate = $0 }
                if failHeldCount { throw URLError(.timedOut) }
            }
        case "notificationSeen", "notificationObserved":
            if holdNextReceipt {
                holdNextReceipt = false
                await withCheckedContinuation { receiptGate = $0 }
            }
            let ids = Set(body["ids"] as? [String] ?? [])
            let messageIDs = Set(body["messageIds"] as? [String] ?? [])
            let stamp = InboxPush.now
            var seen: [NotificationReceipt] = []
            for index in rows.indices {
                let row = rows[index]
                let matchesTarget = row.key == body["key"] as? String && row.generation == body["generation"] as? Int &&
                    row.messageId.map(messageIDs.contains) == true
                guard ids.contains(row.id) || matchesTarget else { continue }
                if rows[index].seenAt == nil { rows[index].seenAt = stamp; serverCount -= 1 }
                seen.append(NotificationReceipt(id: row.id, seenAt: rows[index].seenAt ?? stamp))
            }
            bytes = try JSONEncoder().encode(Seen(seen: seen))
        default: bytes = Data(#"{"ok":true}"#.utf8)
        }
        return try JSONDecoder().decode(T.self, from: bytes)
    }
}

extension InboxContractTests {
    @MainActor
    private func awaitNotification(timeout: Duration = .seconds(5), _ predicate: () -> Bool) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        while !predicate() && clock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(predicate())
    }

    private func fixtureNotificationDisk(_ root: URL) -> NotificationDisk {
        NotificationDisk(root: root, accountKey: InboxFiles.accountKey("account:fixture"), io: .main)
    }

    @MainActor
    func testNotificationShardsReconcileSameItemAcrossDevicesWithoutReplayingHistory() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        var counts: [Int] = []
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { counts.append($0) })
        await center.configure("fixture")
        center.receive(["0": NotificationBadgeShard(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        for page in 1...10 {
            if page > 1 { center.more() }
            try await awaitNotification { center.items.count == page * 50 && !center.loading }
        }
        let groupID = try XCTUnwrap(center.groups.first?.id)
        let observed = await center.observe(try XCTUnwrap(api.rows[0].ref), messageID: "m0")
        XCTAssertTrue(observed)
        XCTAssertEqual(center.count, 8)
        api.rows[0].seenAt = 1
        center.receive(["0": NotificationBadgeShard(data: ["count": 8, "revision": 2, "changes": [["id": api.rows[0].id, "state": "seen"]]])])
        try await awaitNotification { api.requests.contains { $0["action"] as? String == "notificationItems" } }
        XCTAssertEqual(center.count, 8)
        XCTAssertEqual(counts, [9, 8])
        XCTAssertEqual(center.groups.first?.id, groupID)
        XCTAssertEqual(api.requests.filter { $0["action"] as? String == "notices" }.count, 10)
        XCTAssertFalse(api.requests.contains { $0["action"] as? String == "notificationCount" })
        let targets = api.requests.filter { $0["action"] as? String == "notificationItems" }.compactMap { $0["ids"] as? [String] }
        XCTAssertEqual(targets, [[api.rows[0].id]])
        let pureReceipt = api.rows[1].id
        center.receive(["0": .init(data: ["count": 7, "revision": 3,
            "changes": [["id": pureReceipt, "state": "seen", "seenAt": 123]]])])
        XCTAssertEqual(center.count, 7)
        XCTAssertEqual(center.items.first { $0.id == pureReceipt }?.seenAt, 123)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(api.requests.filter { $0["action"] as? String == "notificationItems" }.count, 1)
        await center.configure(nil)
    }

    @MainActor
    func testReceiptBeforeHistoryRefreshesTheBadgeWithoutAListenerChange() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        api.serverCount = 18
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        let snapshot = ["0": NotificationBadgeShard(data: ["count": 18, "revision": 1, "changes": []])]
        center.receive(snapshot)
        XCTAssertEqual(center.count, 18)
        let saved = await center.observe(try XCTUnwrap(api.rows[0].ref), messageID: "m0")
        XCTAssertTrue(saved)
        try await awaitNotification { center.count == 17 }
        center.receive(snapshot)
        XCTAssertEqual(center.count, 17)
        XCTAssertTrue(center.items.isEmpty)
        XCTAssertEqual(api.requests.compactMap { $0["action"] as? String }, ["notificationObserved", "notificationCount"])
        await center.configure(nil)
    }

    @MainActor
    func testHistoryArrivingDuringReceiptStillReconcilesBadge() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        api.serverCount = 18
        api.holdNextReceipt = true
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 18, "revision": 1, "changes": []])])
        let saved = await center.observe(try XCTUnwrap(api.rows[0].ref), messageID: "m0")
        XCTAssertTrue(saved)
        try await awaitNotification { api.receiptGate != nil }
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        api.receiptGate?.resume()
        try await awaitNotification { center.count == 17 }
        XCTAssertNotNil(center.items.first?.seenAt)
        await center.configure(nil)
    }

    @MainActor
    func testLoadedReceiptDuringCountRequiresFreshCount() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        api.serverCount = 18
        api.holdNextCount = true
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 18, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        let ref = try XCTUnwrap(api.rows[0].ref)
        let first = await center.observe(ref, messageID: "m70")
        XCTAssertTrue(first)
        try await awaitNotification { api.countGate != nil }
        let second = await center.observe(ref, messageID: "m0")
        XCTAssertTrue(second)
        try await awaitNotification { api.serverCount == 16 }
        api.countGate?.resume()
        try await awaitNotification { center.count == 16 }
        XCTAssertEqual(api.requests.filter { $0["action"] as? String == "notificationCount" }.count, 2)
        await center.configure(nil)
    }

    @MainActor
    func testNewerBadgeWinsOverDelayedReadReconciliation() async throws {
        try await checkDelayedCount(fail: false)
    }

    @MainActor
    func testFailedStaleCountDoesNotMarkTheNewerBadgeOffline() async throws {
        try await checkDelayedCount(fail: true)
    }

    @MainActor
    private func checkDelayedCount(fail: Bool) async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        api.serverCount = 18
        api.holdNextCount = true
        api.failHeldCount = fail
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 18, "revision": 1, "changes": []])])
        let saved = await center.observe(try XCTUnwrap(api.rows[0].ref), messageID: "m0")
        XCTAssertTrue(saved)
        try await awaitNotification { api.countGate != nil }
        center.receive(["0": .init(data: ["count": 16, "revision": 2,
            "changes": [["id": api.rows[0].id, "state": "seen", "seenAt": InboxPush.now]]])])
        api.countGate?.resume()
        center.show(true)
        try await awaitNotification { !center.items.isEmpty && !center.loading }
        XCTAssertEqual(center.count, 16)
        XCTAssertFalse(center.offline)
        await center.configure(nil)
    }

    @MainActor
    func testNotificationObservationMatchesOnlyLoadedSourceGenerationAndRefreshesAfterPaging() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        let row = api.rows[0], ref = try XCTUnwrap(row.ref)
        let other = try XCTUnwrap(InboxRef(key: row.key, generation: 2))
        let saved = await center.observe(other, messageID: "m0")
        XCTAssertTrue(saved)
        XCTAssertEqual(center.count, 9)
        XCTAssertNil(center.items.first?.seenAt)
        center.more()
        try await awaitNotification { center.items.count == 100 && !center.loading }
        let seen = await center.observe(ref, messageID: "m70")
        XCTAssertTrue(seen)
        XCTAssertEqual(center.count, 8)
        XCTAssertNotNil(center.items[70].seenAt)
        XCTAssertNil(center.items.first?.seenAt)
        await center.configure(nil)
    }

    func testAnUnreadableNotificationHistoryRowDoesNotBlockQueuedOperations() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = NotificationDisk(root: root, accountKey: "fixture", io: .main)
        let good = fixtureNotice(1), damaged = fixtureNotice(2)
        let snapshot = NotificationCache(rows: [good.id: good, damaged.id: damaged],
                                         verified: [good.id: 10, damaged.id: 10])
        try disk.save(snapshot, previous: NotificationCache())
        let file = disk.directory.appending(path: "entries").appending(path: damaged.id + ".json")
        try Data("broken".utf8).write(to: file)
        try disk.add(NotificationOperation(id: 43, mutation: NotificationMutation(good.id)))
        let (restored, operations, _) = try disk.load()
        XCTAssertEqual(restored.rows, [good.id: good])
        XCTAssertEqual(operations.map(\.id), [43])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    @MainActor
    func testNotificationDiskQueueSurvivesRestartAndReplaysOnlyExactMessages() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let offline = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: false, setAppBadge: { _ in })
        await offline.configure("fixture")
        let ref = try XCTUnwrap(api.rows[0].ref)
        for message in ["m3", "m7", "m50"] {
            let saved = await offline.observe(ref, messageID: message)
            XCTAssertTrue(saved)
        }
        XCTAssertTrue(api.requests.isEmpty)
        let online = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await online.configure("fixture")
        online.receive(["0": NotificationBadgeShard(data: ["count": 0, "revision": 1, "changes": []])])
        try await awaitNotification { api.requests.contains { $0["action"] as? String == "notificationObserved" } }
        let observed = api.requests.filter { $0["action"] as? String == "notificationObserved" }
        XCTAssertEqual(observed.count, 1)
        XCTAssertEqual(observed.first?["messageIds"] as? [String], ["m3", "m7", "m50"])
        XCTAssertEqual(observed.first?["key"] as? String, ref.key)
        XCTAssertEqual(observed.first?["generation"] as? Int, ref.generation)
        await online.configure(nil)
    }

    @MainActor
    func testDeviceOnlyActionsCloseIndependentlyAndPreserveUnknownSnapshot() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let center = NotificationInboxStore(storageRoot: root, syncEnabled: false, setAppBadge: { _ in })
        await center.configure("fixture")
        let key = "assistant:device:chat"
        let approval = InboxAssistantPendingAction(id: String(repeating: "a", count: 64), kind: .approval)
        let input = InboxAssistantPendingAction(id: String(repeating: "b", count: 64), kind: .input)
        let first = fixtureActionNotice(key: key, action: approval, at: InboxPush.now)
        let second = fixtureActionNotice(key: key, action: input, at: InboxPush.now)
        center.reconcileLocalActions(active: [key: [approval.id, input.id]], rows: [first, second])
        XCTAssertEqual(center.count, 2)
        center.reconcileLocalActions(active: [:], rows: [])
        XCTAssertEqual(center.count, 2)
        center.reconcileLocalActions(active: [key: [input.id]], rows: [second])
        XCTAssertEqual(center.count, 1)
        XCTAssertEqual(center.items.first { $0.id == first.id }?.result, "processed")
        XCTAssertEqual(center.items.first { $0.id == second.id }?.result, "pending")
        center.reconcileLocalActions(active: [key: []], rows: [])
        XCTAssertEqual(center.count, 0)
        let retained = await center.retainedLocalNotices(key: key)
        XCTAssertEqual(retained.count, 2)
        XCTAssertTrue(retained.allSatisfy { $0.result == "processed" && $0.seenAt != nil })
    }

    @MainActor
    func testHTTPNotificationReceiptKeepsAnOlderPageSeenAcrossFallbackAndRestart() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": NotificationBadgeShard(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        center.more()
        try await awaitNotification { center.items.count == 100 && !center.loading }
        let older = api.rows[75].id, neighbor = api.rows[76].id
        center.listenerUnavailable()
        let opened = await center.open(older)
        XCTAssertNotNil(opened)
        try await awaitNotification {
            api.requests.contains { $0["action"] as? String == "notificationCount" } &&
                center.items.first(where: { $0.id == older })?.seenAt.map { $0 > 0 } == true && center.count == 8
        }
        XCTAssertNil(center.items.first(where: { $0.id == neighbor })?.seenAt)
        await center.configure(nil)
        let restarted = NotificationInboxStore(storageRoot: root, syncEnabled: false, setAppBadge: { _ in })
        await restarted.configure("fixture")
        XCTAssertEqual(restarted.items.first(where: { $0.id == older })?.seenAt, api.rows[75].seenAt)
        XCTAssertNil(restarted.items.first(where: { $0.id == neighbor })?.seenAt)
    }

    func testDurableAcknowledgementFencesAnOutboxFileLeftAfterCheckpoint() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = NotificationDisk(root: root, accountKey: "fixture", io: .main)
        let target = fixtureNotice(42).id
        let old = NotificationOperation(id: 42, mutation: NotificationMutation(target))
        let next = NotificationOperation(id: 43, mutation: NotificationMutation(fixtureNotice(43).id))
        try disk.add(old)
        try disk.add(next)
        let now = InboxPush.now
        _ = try disk.acknowledge([old], seen: [NotificationReceipt(id: target, seenAt: now)], now: now)
        try disk.add(old)
        XCTAssertEqual(try disk.load().1.map(\.id), [next.id])
        XCTAssertEqual(try disk.loadAcknowledgement().seen, [target: now])
    }

    @MainActor
    func testFirstAuthoritativeZeroClearsTheOSBadge() async {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        var badges: [Int] = []
        let center = NotificationInboxStore(storageRoot: root, syncEnabled: false, setAppBadge: { badges.append($0) })
        await center.configure("fixture")
        XCTAssertTrue(badges.isEmpty)
        center.receive([:])
        XCTAssertEqual(badges, [0])
    }

    @MainActor
    func testHiddenNotificationOverflowFencesPagingAndKeepsDurableReceipts() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        api.holdNextPage = true
        center.more()
        try await awaitNotification { api.pageGate != nil }
        center.show(false)
        let saved = await center.observe(try XCTUnwrap(api.rows[0].ref), messageID: "m0")
        XCTAssertTrue(saved)
        for revision in 2...6 {
            let start = revision * 50
            let changes = (start..<(start + 50)).map { ["id": api.rows[$0].id, "state": "changed"] }
            center.receive(["0": .init(data: ["count": 9, "revision": revision, "changes": changes])])
        }
        XCTAssertEqual(center.count, 8)
        XCTAssertTrue(center.items.isEmpty)
        XCTAssertFalse(center.hasMore)
        api.pageGate?.resume()
        try await awaitNotification { api.requests.contains { $0["action"] as? String == "notificationObserved" } }
        XCTAssertTrue(center.items.isEmpty)
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        XCTAssertNotNil(center.items.first?.seenAt)
        XCTAssertTrue(center.hasMore)
        XCTAssertEqual(api.requests.filter { $0["action"] as? String == "notices" }.count, 3)
        XCTAssertFalse(api.requests.contains { $0["action"] as? String == "notificationItems" })
        await center.configure(nil)
    }

    @MainActor
    func testReopeningHistoryFetchesOnlyChangesOutsideTheFreshPage() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        center.show(false)
        let changes = [0, 70].map { ["id": api.rows[$0].id, "state": "changed"] }
        center.receive(["0": .init(data: ["count": 9, "revision": 2, "changes": changes])])
        center.show(true)
        try await awaitNotification { center.items.count == 51 && !center.loading }
        let calls = api.requests.filter { $0["action"] as? String == "notificationItems" }
        XCTAssertEqual(calls.compactMap { $0["ids"] as? [String] }, [[api.rows[70].id]])
        await center.configure(nil)
    }

    @MainActor
    func testNotificationRevocationFencesAnOutstandingPage() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": NotificationBadgeShard(data: ["count": 9, "revision": 1, "changes": []])])
        api.holdNextPage = true
        center.show(true)
        try await awaitNotification { api.pageGate != nil }
        api.rows = []
        api.serverCount = 0
        center.revoke { _ in true }
        XCTAssertEqual(center.count, 0)
        center.receive(["0": NotificationBadgeShard(data: ["count": 9, "revision": 1, "changes": []])])
        XCTAssertEqual(center.count, 0)
        api.pageGate?.resume()
        try await awaitNotification { api.requests.filter { $0["action"] as? String == "notices" }.count == 2 && !center.loading }
        XCTAssertTrue(api.requests.contains { $0["action"] as? String == "notificationCount" })
        XCTAssertTrue(center.items.isEmpty)
        await center.configure(nil)
    }

    @MainActor
    func testNotificationCloudBadgeExpiresWithoutRowsAndKeepsLocalBadge() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let local = NotificationRow(id: String(repeating: "f", count: 64), key: "assistant:host:chat", generation: 1,
                                    through: 1, kind: "completion", title: "Local result", sourceLabel: "", lastActivityAt: InboxPush.now)
        let cache = NotificationCache(local: [local], count: 8, countAt: InboxPush.now - 299_000)
        try fixtureNotificationDisk(root).save(cache, previous: nil)
        let center = NotificationInboxStore(storageRoot: root, syncEnabled: false, setAppBadge: { _ in })
        await center.configure("fixture")
        XCTAssertEqual(center.count, 9)
        try await awaitNotification { center.count == 1 }
        XCTAssertEqual(center.items, [local])
        await center.configure(nil)
    }

    @MainActor
    func testColdOpenWaitsForDiskAndOfflineReadSurvivesRestart() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let now = InboxPush.now
        let row = fixtureNotice(0), untouched = fixtureNotice(1)
        let rows = [row.id: row, untouched.id: untouched]
        let cached = NotificationCache(rows: rows, verified: [row.id: now, untouched.id: now], count: 9, countAt: now)
        try fixtureNotificationDisk(root).save(cached, previous: nil)
        let disk = DispatchQueue(label: "notification-cold-open-test")
        let release = DispatchSemaphore(value: 0)
        disk.async { release.wait() }
        defer { release.signal() }
        let first = NotificationInboxStore(storageRoot: root, syncEnabled: false, diskQueue: disk, setAppBadge: { _ in })
        let loading = Task { await first.configure("fixture") }
        try await awaitNotification { first.offline }
        var started = false
        let opening = Task {
            started = true
            return await first.open(row.id)
        }
        try await awaitNotification { started }
        release.signal()
        await loading.value
        let opened = await opening.value
        XCTAssertEqual(opened?.id, row.id)
        XCTAssertEqual(first.count, 8)

        let restarted = NotificationInboxStore(storageRoot: root, syncEnabled: false, diskQueue: disk, setAppBadge: { _ in })
        await restarted.configure("fixture")
        XCTAssertEqual(restarted.count, 8)
        XCTAssertNotNil(restarted.items.first(where: { $0.id == row.id })?.seenAt)
        XCTAssertNil(restarted.items.first(where: { $0.id == untouched.id })?.seenAt)
        await restarted.configure(nil)
    }

    @MainActor
    func testNoticeRemovedDuringDurableOpenIsNeverReturned() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let disk = DispatchQueue(label: "notification-open-receipt-test")
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true,
                                            diskQueue: disk, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        let row = api.rows[0]
        let release = DispatchSemaphore(value: 0)
        disk.async { release.wait() }
        defer { release.signal() }
        let opening = Task { await center.open(row.id) }
        try await awaitNotification { api.requests.contains { $0["action"] as? String == "notice" } }
        center.receive(["0": .init(data: ["count": 8, "revision": 2, "changes": [["id": row.id, "state": "removed"]]])])
        release.signal()
        let opened = await opening.value
        XCTAssertNil(opened)
        XCTAssertFalse(center.items.contains { $0.id == row.id })
        XCTAssertEqual(center.count, 8)
        await center.configure(nil)
    }

    @MainActor
    func testLiveNotificationHistoryKeepsItsPagesUntilCachedAccessExpires() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        var now = InboxPush.now
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true,
                                            clock: { now }, setAppBadge: { _ in })
        await center.configure("fixture")
        let snapshot = ["0": NotificationBadgeShard(data: ["count": 9, "revision": 1, "changes": []])]
        center.receive(snapshot)
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        now += 200_000
        center.more()
        try await awaitNotification { center.items.count == 100 && !center.loading }
        now += 100_001
        center.receive(snapshot)
        XCTAssertEqual(center.items.count, 100)
        XCTAssertTrue(center.hasMore)
        XCTAssertEqual(api.requests.filter { $0["action"] as? String == "notices" }.count, 2)
        center.listenerUnavailable()
        XCTAssertEqual(center.items, Array(api.rows[50..<100]))
        await center.configure(nil)
    }

    @MainActor
    func testIndependentDeviceReceiptsConvergeAndRevisionGapOnlyReloadsHead() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        center.receive(["0": .init(data: ["count": 9, "revision": 1, "changes": []])])
        center.show(true)
        try await awaitNotification { center.items.count == 50 && !center.loading }
        center.more()
        try await awaitNotification { center.items.count == 100 && !center.loading }
        let saved = await center.observe(try XCTUnwrap(api.rows[0].ref), messageID: "m0")
        XCTAssertTrue(saved)
        api.rows[1].seenAt = 1
        center.receive(["0": .init(data: ["count": 8, "revision": 2, "changes": [["id": api.rows[1].id, "state": "seen"]]])])
        XCTAssertEqual(center.count, 7)
        api.rows[0].seenAt = 1
        center.receive(["0": .init(data: ["count": 7, "revision": 3, "changes": [["id": api.rows[0].id, "state": "seen"]]])])
        XCTAssertEqual(center.count, 7)
        center.receive(["0": .init(data: ["count": 6, "revision": 5, "changes": []])])
        try await awaitNotification { center.items.count == 50 && !center.loading }
        XCTAssertEqual(api.requests.filter { $0["action"] as? String == "notices" }.count, 3)
        XCTAssertFalse(api.requests.contains { $0["action"] as? String == "notificationCount" })
        await center.configure(nil)
    }

    func testTeamUnreadSignalsIgnoreUnrelatedChangesAndScopeContinuousRevisions() {
        let old = ["0": TeamUnreadSignal(revision: 5, sourceID: "red")]
        XCTAssertNil(TeamUnreadSignal.affected(previous: nil, current: old))
        XCTAssertEqual(TeamUnreadSignal.affected(previous: old, current: old), [])
        XCTAssertEqual(TeamUnreadSignal.affected(previous: old, current: ["0": .init(revision: 6, sourceID: "blue")]), ["blue"])
        XCTAssertNil(TeamUnreadSignal.affected(previous: old, current: ["0": .init(revision: 7, sourceID: "blue")]))
        XCTAssertNil(TeamUnreadSignal.affected(previous: old, current: [:]))
    }

    func testNotificationLeaseAndGroupIdentitySurviveAdjacentPageAndHeadChanges() {
        var cache = NotificationCache()
        let old = fixtureNotice(2), new = fixtureNotice(1), newest = fixtureNotice(0)
        cache.merge([old], at: 1)
        cache.merge([new], at: 300_000)
        cache.expire(at: 300_001)
        XCTAssertNil(cache.rows[old.id])
        XCTAssertEqual(cache.rows[new.id], new)
        let previous = stableNotificationGroups([new, old], previous: [])
        let updated = stableNotificationGroups([newest, new, old], previous: previous)
        XCTAssertEqual(previous.first?.id, updated.first?.id)
    }
}

extension InboxContractTests {
    @MainActor
    func testDamagedNotificationOperationKeepsAGapWithoutBlockingNeighborsOrPush() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let disk = NotificationDisk(root: root, accountKey: InboxFiles.accountKey("account:fixture"), io: .main)
        let first = NotificationOperation(id: 1, mutation: NotificationMutation(api.rows[1].id))
        let third = NotificationOperation(id: 3, mutation: NotificationMutation(api.rows[3].id))
        try disk.add(first)
        try InboxFiles.write(Data("{".utf8), to: disk.file(2))
        try disk.add(third)
        try InboxFiles.write(JSONEncoder().encode(first), to: disk.file(4))
        try InboxFiles.write(JSONEncoder().encode(first), to: disk.operations.appending(path: "bad.json"))
        try disk.add(NotificationOperation(id: 5, mutation: NotificationMutation("invalid")))
        let damaged = api.rows[2], now = InboxPush.now
        try disk.save(NotificationCache(rows: [damaged.id: damaged], verified: [damaged.id: now],
            count: 9, countAt: now, optimisticReads: [damaged.id]), previous: nil)
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        XCTAssertEqual(center.count, 9)
        XCTAssertNil(center.items.first(where: { $0.id == damaged.id })?.seenAt)
        let item = await center.open(api.rows[10].id, markSeen: false)
        XCTAssertEqual(item?.id, api.rows[10].id)
        try await awaitNotification { (try? disk.loadAcknowledgement().through) == 3 }
        await center.configure(nil)
        let (_, pending, checkpoint) = try disk.load()
        XCTAssertTrue(pending.isEmpty)
        XCTAssertEqual(checkpoint.unresolved, [2, 4, 5])
        XCTAssertTrue(checkpoint.includes(1))
        XCTAssertFalse(checkpoint.includes(2))
        XCTAssertTrue(checkpoint.includes(3))
        XCTAssertTrue(api.rows[1].seenAt != nil && api.rows[3].seenAt != nil)
        let batches = try FileManager.default.contentsOfDirectory(at: disk.quarantine, includingPropertiesForKeys: nil)
        XCTAssertEqual(batches.count, 1)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(batches.first).appending(path: "2.json")), Data("{".utf8))
        // An explicitly recovered gap must survive the newer watermark.
        let repair = NotificationOperation(id: 2, mutation: NotificationMutation(api.rows[2].id))
        try disk.add(repair)
        XCTAssertEqual(try disk.load().1.map(\.id), [2])
        XCTAssertTrue(try disk.acknowledge([repair], seen: [], now: InboxPush.now).includes(2))
    }

    @MainActor
    func testUnreadableNotificationOperationKeepsFileAndAllowsReadOnlyHistory() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let api = NotificationAPIFixture()
        let disk = NotificationDisk(root: root, accountKey: InboxFiles.accountKey("account:fixture"), io: .main)
        try FileManager.default.createDirectory(at: disk.file(1), withIntermediateDirectories: true)
        let center = NotificationInboxStore(storageRoot: root, client: { _ in api }, syncEnabled: true, setAppBadge: { _ in })
        await center.configure("fixture")
        XCTAssertTrue(center.storageFailed)
        let item = await center.open(api.rows[1].id)
        XCTAssertNil(item)
        center.show(true)
        try await awaitNotification { center.items.count == 50 }
        XCTAssertTrue(FileManager.default.fileExists(atPath: disk.file(1).path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: disk.quarantine.path))
        try FileManager.default.removeItem(at: disk.file(1))
        try disk.add(NotificationOperation(id: 1, mutation: NotificationMutation(api.rows[1].id)))
        try await awaitNotification(timeout: .seconds(10)) { api.rows[1].seenAt != nil }
        XCTAssertFalse(center.storageFailed)
        await center.configure(nil)
    }

    func testLocalInboxRefreshReadsOnlyChangedOwnersAndMissingSidecars() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = UUID().uuidString.lowercased()
        try InboxFiles.write(Data(source.utf8), to: root.appending(path: "source-id"))
        let catalog = (0..<32).map { index in
            InboxLocalSession(session: ProjectSessionSummary(sessionId: UUID().uuidString.lowercased(), title: "S\(index)",
                messageCount: 1, relativeTime: "", updatedAt: Date()), scope: .global, context: nil)
        }
        let active = catalog[3].sessionID
        var opened: [String] = []
        var version = 1
        func load(_ old: InboxLocalSession.Projection? = nil, refresh: String? = nil, account: String = "a",
                  entries: [InboxLocalSession]? = nil, retry: Bool = false) -> InboxLocalSession.Projection {
            opened.removeAll()
            return InboxLocalSession.load(entries ?? catalog, account: account, previous: old, refreshing: refresh,
                                          retryPendingOnly: retry, from: root) { url in
                let id = url.deletingLastPathComponent().lastPathComponent
                opened.append(id)
                return try JSONEncoder().encode(InboxAssistantActivity(sourceId: source, cursor: 2, baselineCursor: 0,
                    lastMeaningfulAt: 1, previewKind: nil, pendingActionCount: id == active ? 1 : 0,
                    failed: false, sourceRevision: version, pendingActionRevision: version))
            }
        }
        let first = load()
        XCTAssertEqual(opened.count, 32)
        let pending = load(first, refresh: active)
        XCTAssertEqual(opened, [active])
        let key = try XCTUnwrap(pending.sessions.first { $0.value.sessionID == active }?.key)
        XCTAssertNil(pending.activity[key]?.notificationActions)
        let action = root.appending(path: active).appending(path: "actions.json")
        try InboxFiles.write(Data(#"{"revision":1,"at":1,"leases":[{"key":"11111111-1111-1111-1111-111111111111","kind":"input"}]}"#.utf8), to: action)
        version = 2
        let stale = load(pending, retry: true)
        XCTAssertEqual(opened, [active])
        XCTAssertNil(stale.activity[key]?.notificationActions)
        try InboxFiles.write(Data(#"{"revision":2,"at":1,"leases":[{"key":"11111111-1111-1111-1111-111111111111","kind":"input"}]}"#.utf8), to: action)
        let resolved = load(stale, retry: true)
        XCTAssertEqual(opened, [active])
        XCTAssertEqual(resolved.activity[key]?.notificationActions?.count, 1)
        var changed = Array(catalog.dropLast())
        var archived = changed[7].session
        archived.isArchived = true
        changed[7] = InboxLocalSession(session: archived, scope: .global, context: nil)
        let trimmed = load(resolved, entries: changed)
        XCTAssertEqual(opened, [catalog[7].sessionID])
        XCTAssertEqual(trimmed.rows.count, 31)
        _ = load(trimmed, account: "b")
        XCTAssertEqual(opened.count, 32)
        try InboxFiles.write(Data(UUID().uuidString.utf8), to: root.appending(path: "source-id"))
        XCTAssertTrue(load(resolved).activity.isEmpty)
        XCTAssertEqual(opened.count, 32)
    }
}
