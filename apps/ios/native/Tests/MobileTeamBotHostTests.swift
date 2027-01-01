import Foundation
import XCTest
@testable import LingxiCode

final class MobileTeamBotHostTests: XCTestCase {
    typealias Work = MobileTeamBotWork
    typealias JSON = [String: Any]

    private var request: JSON {
        ["taskId": "task-001", "conversationId": "chat-001", "sharedBotId": "bot-0001",
         "messageId": "message-0003", "messageSeq": 3, "state": "queued", "epoch": 0, "deadline": 2000,
         "requester": ["uid": "reader", "generation": 3]]
    }

    private var deployment: JSON {
        ["deploymentId": "deploy-01", "hostId": "phone-01", "hostSession": "v2_101_1234", "sharedBotId": "bot-0001",
         "accountEpoch": 9, "revision": 5, "instanceId": "project1", "definitionDigest": "snapshot",
         "owner": ["uid": "owner", "generation": 1], "enabled": true]
    }

    private var grant: JSON {
        ["grantId": "published", "resourceId": "role", "kind": "persona", "digest": "role-digest", "revision": 4]
    }

    private func decode<T: Decodable>(_ value: JSON) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: value))
    }

    private func context(_ task: JSON, kind: String = "bot_dm", host: JSON? = nil, inputs: [JSON]? = nil) throws -> Work.Context {
        try decode(["task": task, "messageId": "message-0003", "messageSeq": 3, "sourceLastChangeSeq": 8,
                    "conversationKind": kind, "deployment": host ?? deployment, "inputs": inputs ?? [grant],
                    "delegates": [["sharedBotId": "bot-0002", "name": "Travel"], ["sharedBotId": "bot-0003", "name": "Work"]]])
    }

    func testDocumentGrantsPinPublisherRevisionAndKindBeforeEveryTurn() throws {
        let queued: Work.Request = try decode(request)
        let expected: Work.Deployment = try decode(deployment)
        let role: Work.Input = try decode(grant)
        let file: JSON = ["grantId": "ref1", "resourceId": "guide", "kind": "file", "revision": 2,
                          "digest": "approved", "publisher": ["uid": "owner", "generation": 1]]
        let approved: Work.Input = try decode(file)
        func check(_ inputs: [JSON]) throws {
            try context(request, inputs: inputs).verify(queued, expected: expected, grant: role,
                documents: [approved], running: false, partition: nil, now: 1000)
        }
        try check([grant, file])
        XCTAssertThrowsError(try check([grant]))
        XCTAssertThrowsError(try check([grant, file, file]))
        for (key, value) in ["publisher": ["uid": "other", "generation": 1], "revision": 1,
                             "kind": "skill", "grantId": "old", "digest": "replaced"] as JSON {
            var changed = file
            changed[key] = value
            XCTAssertThrowsError(try check([grant, changed]), key)
        }
        let prompt = Work.Prompt(context: [], request: "Question")
        let answer = prompt.including([.init(name: "Guide", text: "Reviewed"), .init(name: "Style", text: "Instructions", skill: true)])
        XCTAssertEqual(answer.sharedFiles?.map(\.text), ["Reviewed"])
        XCTAssertNil(prompt.sharedFiles)
    }

    func testGrantPinsOwnerHostPublicationTaskAndSingleRole() throws {
        let queued: Work.Request = try decode(request)
        let expected: Work.Deployment = try decode(deployment)
        let input: Work.Input = try decode(grant)
        var running = request
        running["state"] = "running"
        running["epoch"] = 1
        func verify(_ value: Work.Context) throws {
            try value.verify(queued, expected: expected, grant: input, running: true, partition: nil, now: 1000)
        }
        try verify(context(running))
        XCTAssertThrowsError(try verify(context(request)))
        XCTAssertThrowsError(try verify(context(running, inputs: [grant, grant])))
        for (field, value) in ["hostSession": "later", "accountEpoch": 8, "revision": 4, "enabled": false,
                                "hostId": "phone-02", "definitionDigest": "new", "owner": ["uid": "other", "generation": 1]] as JSON {
            var wrong = deployment
            wrong[field] = value
            XCTAssertThrowsError(try verify(context(running, host: wrong)), field)
        }
        for (field, value) in ["taskId": "task-002", "deadline": 999, "cancelRequestedAt": 800,
                                "optional": true, "conversationId": "otherchat", "epoch": 2] as JSON {
            var wrong = running
            wrong[field] = value
            XCTAssertThrowsError(try verify(context(wrong)), field)
        }
        var wrong = grant
        wrong["digest"] = "stale-role"
        XCTAssertThrowsError(try verify(context(running, inputs: [wrong])))
    }

    private func message(_ seq: Int, from bot: String? = nil) -> JSON {
        let author = bot.map { ["kind": "shared_bot", "sharedBotId": $0] } ?? ["kind": "user", "uid": "reader"]
        return ["id": "message-000\(seq)", "seq": seq, "changeSeq": seq, "text": "text\(seq)", "author": author,
                "taskIds": ["task-001"]]
    }

    private func prompt(_ current: JSON, source: Work.Context) throws -> Work.Prompt {
        let history: Work.History = try decode(["lastSeq": 4, "lastChangeSeq": 8,
            "messages": [message(1), message(2, from: "bot-0001"), current]])
        return try history.prompt(for: source)
    }

    func testHistoryUsesServiceTimestampAndQueueOnlyBidFields() throws {
        var row = message(3)
        row["createdAt"] = "2026-12-31T23:15:00.125Z"
        let history: Work.History = try decode(["messages": [row], "lastSeq": 3, "lastChangeSeq": 8, "next": 3])
        let created = try XCTUnwrap(history.messages.first?.instant)
        XCTAssertEqual(history.next, 3)
        let rules = BotReplyPolicy(start: "23:00", end: "06:00", zone: "UTC")
        XCTAssertEqual(rules.decide(dm: false, addressed: false, text: "sample", created: created, previous: nil).reason, "quiet_hours")
        var queue = request
        queue["optional"] = true
        queue["addressed"] = true
        queue["round"] = "won"
        queue["roundTier"] = "may_decline"
        let original: Work.Request = try decode(queue)
        let restored = try JSONDecoder().decode(Work.Request.self, from: JSONEncoder().encode(original))
        XCTAssertTrue(restored.eligible)
        XCTAssertEqual(restored.roundTier, "may_decline")
        XCTAssertEqual(restored.addressed, true)
    }

    func testHistoryRejectsUnrelatedTasksEditsAndRecalledMessages() throws {
        let source = try context(request)
        let input = try prompt(message(3), source: source)
        XCTAssertEqual(input.context.map(\.text), ["text1", "text2"])
        XCTAssertEqual(input.request, "text3")
        XCTAssertTrue(try prompt(message(3), source: context(request, kind: "group")).context.isEmpty)
        for (field, value) in ["id": "other", "changeSeq": 9, "taskIds": ["other"], "seq": 4, "recalled": true,
                                "restrictedReply": true, "author": ["kind": "user", "uid": "other"]] as JSON {
            var row = message(3)
            row[field] = value
            XCTAssertThrowsError(try prompt(row, source: source), field)
        }
    }

    func testIncomingDelegationMustHaveTheAuthorizedParentAsItsAuthor() throws {
        var task = request
        task["delegation"] = ["parentBotId": "bot-0002"]
        let source = try context(task)
        XCTAssertTrue(try prompt(message(3, from: "bot-0002"), source: source).context.isEmpty)
        XCTAssertThrowsError(try prompt(message(3), source: source))
        XCTAssertThrowsError(try prompt(message(3, from: "bot-0003"), source: source))
    }

    func testDelegationRequiresBothLocalAndLiveOffersAndCannotRepeat() throws {
        let valid = #"{"delegate":{"target":"bot-0002","request":"Plan a visit"}}"#
        let offered = try context(request).offers(allowed: ["bot-0002", "bot-0004"])
        XCTAssertEqual(offered.map(\.sharedBotId), ["bot-0002"])
        XCTAssertEqual(try Work.Answer(valid, offers: offered), .delegate(target: "bot-0002", request: "Plan a visit"))
        XCTAssertThrowsError(try Work.Answer(valid, offers: []))
        XCTAssertThrowsError(try Work.Answer(valid.replacingOccurrences(of: "bot-0002", with: "bot-0003"), offers: offered))
        XCTAssertThrowsError(try Work.Answer(valid.replacingOccurrences(of: "Plan a visit", with: String(repeating: "行", count: 667)), offers: offered))
        XCTAssertThrowsError(try Work.Answer(#"{"text":"ok","tool":"device"}"#, offers: offered))
        XCTAssertThrowsError(try Work.Answer(#"{"text":"  "}"#, offers: []))
        XCTAssertEqual(try Work.Answer(#"{"text":"ok"}"#, offers: []), .text("ok"))
    }

    func testExplicitWaitRequiresABooleanAndALiveTarget() throws {
        var host = deployment
        host["capabilities"] = ["durableWait": true]
        let verified = try context(request, host: host)
        let offers = verified.offers(allowed: ["bot-0002"], durableWait: true)
        let json = #"{"delegate":{"target":"bot-0002","request":"Check","expectReply":true}}"#
        XCTAssertThrowsError(try Work.Answer(json, offers: verified.offers(allowed: ["bot-0002"])))
        XCTAssertThrowsError(try Work.Answer(json, offers: context(request).offers(allowed: ["bot-0002"], durableWait: true)))
        XCTAssertEqual(try Work.Answer(json, offers: offers), .wait(target: "bot-0002", request: "Check"))
        XCTAssertEqual(try Work.Answer(json.replacingOccurrences(of: "true", with: "false"), offers: offers),
                       .delegate(target: "bot-0002", request: "Check"))
        for invalid in ["null", "1", "\"yes\""] {
            XCTAssertThrowsError(try Work.Answer(json.replacingOccurrences(of: "true", with: invalid), offers: offers))
        }
        XCTAssertThrowsError(try Work.Answer(json, offers: []))
    }

    private func waitSource() throws -> MobileTeamBotWait.Source {
        .init(authority: "owner-team-project-revision-1", task: try decode(request),
              watermark: 8, partition: nil, hasFiles: false, waitId: "wait-001",
              target: "bot-0002", question: "Check the current revision")
    }

    @MainActor
    func testImmediateRefusalAndExpiredPauseReplayCanContinueInOneVisit() async throws {
        typealias Wait = MobileTeamBotWait
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = try waitSource()
        let store = try Wait.Store(authority: source.authority, base: root)
        let ticket = try Wait(source: source, permitID: "permit", deadline: 2_000, accountEpoch: 1, pausedAt: 500)
        for state in ["queued", "waiting"] {
            try store.save(ticket)
            let restored = try XCTUnwrap(store.load().first)
            let receipt: Wait.PauseReceipt = try decode(["taskId": "task-001", "waitId": "wait-001",
                                                         "state": state, "expiresAt": 10_000, "holdsUntil": 80_000])
            var calls: [String] = []
            let queued = try await restored.requeued(now: state == "queued" ? 9_999 : 10_000, after: receipt) { record in
                calls.append("save")
                try store.save(record)
            } detach: { id in
                calls.append("detach")
                XCTAssertEqual(id, "wait-001")
                return .init(taskId: "task-001", state: "queued")
            }
            XCTAssertEqual(calls, state == "queued" ? ["save"] : ["save", "detach"])
            let ready = try XCTUnwrap(queued)
            XCTAssertEqual(ready.deadline, 80_000)
            XCTAssertEqual(ready.checkpointDigest, ticket.checkpointDigest)
            XCTAssertNil(ready.answer, "only prepareTask can supply the answer")
            guard case .waiting = try XCTUnwrap(store.load().first).state else { return XCTFail("lost pause receipt") }
        }
    }

    @MainActor
    func testQueuedPauseRequiresMatchingReceiptAndDurableSave() async throws {
        typealias Wait = MobileTeamBotWait
        let ticket = try Wait(source: waitSource(), permitID: "permit", deadline: 2_000, accountEpoch: 1, pausedAt: 500)
        let receipt: JSON = ["taskId": "task-001", "waitId": "wait-001", "state": "queued",
                             "expiresAt": 10_000, "holdsUntil": 80_000]
        for (key, value) in ["taskId": "other", "waitId": "other", "state": "running", "holdsUntil": 5_000] as JSON {
            var wrong = receipt
            wrong[key] = value
            do {
                _ = try await ticket.requeued(now: 10_000, after: decode(wrong), save: { _ in XCTFail(key) }) { _ in
                    throw Work.Failure.invalidResult
                }
                XCTFail("accepted invalid \(key)")
            } catch Work.Failure.invalidTask {}
        }
        do {
            _ = try await ticket.requeued(now: 10_000, after: decode(receipt), save: { _ in
                throw CocoaError(.fileWriteOutOfSpace)
            }) { _ in throw Work.Failure.invalidResult }
            XCTFail("advanced before saving the checkpoint")
        } catch let error as CocoaError { XCTAssertEqual(error.code, .fileWriteOutOfSpace) }
    }

    @MainActor
    func testOnlyAMatchingQueuedDetachCanAdvanceAWait() async throws {
        typealias Wait = MobileTeamBotWait
        let source = try waitSource()
        var ticket = try Wait(source: source, permitID: "permit", deadline: 80_000, accountEpoch: 1, pausedAt: 500)
        ticket.state = .waiting(expiresAt: 10_000, holdsUntil: 80_000)
        var calls = 0
        func visit(_ now: Int, state: String = "queued", task: String = "task-001") async throws -> Wait? {
            try await ticket.requeued(now: now, save: { _ in XCTFail("unexpected rewrite") }) { _ in
                calls += 1
                if state == "lost" { throw URLError(.timedOut) }
                return .init(taskId: task, state: state)
            }
        }
        for now in [9_999, 80_000] {
            let result = try await visit(now)
            XCTAssertNil(result)
        }
        XCTAssertEqual(calls, 0)
        for status in ["waiting", "cancelled", "running", "completed"] {
            let result = try await visit(10_000, state: status)
            XCTAssertNil(result)
        }
        do {
            _ = try await visit(10_000, task: "task-002")
            XCTFail("accepted another task's receipt")
        } catch Work.Failure.invalidTask {}
        do {
            _ = try await visit(10_000, state: "lost")
            XCTFail("lost detach receipt must leave the checkpoint recoverable")
        } catch let error as URLError { XCTAssertEqual(error.code, .timedOut) }
        let queued = try await visit(10_000)
        XCTAssertEqual(queued?.checkpointDigest, ticket.checkpointDigest)
        XCTAssertEqual(calls, 7)
    }

    func testOnlyAnAuthorizedCompletedDelegationCanReturnText() throws {
        let source = try waitSource()
        let id = try source.delegationID
        let waitID = try XCTUnwrap(source.waitId)
        let target = try XCTUnwrap(source.target)
        let resume = Work.Request.Resume(waitId: waitID, delegation: id, refusal: nil, target: nil)
        func reply(_ outcome: String, text: String? = nil, target: String = "bot-0002",
                   waitId: String = "wait-001") -> MobileTeamBotWait.Result {
            .init(waitId: waitId, delegation: .init(targetBotId: target, outcome: outcome,
                  delegationId: id, text: text, code: nil))
        }
        XCTAssertEqual(try reply("done", text: "Safe reply").checked(for: source, resume: resume).text, "Safe reply")
        XCTAssertThrowsError(try reply("done", text: "Wrong", target: "bot-0003").checked(for: source, resume: resume))
        XCTAssertThrowsError(try reply("done", text: "Wrong", waitId: "other").checked(for: source, resume: resume))
        XCTAssertThrowsError(try reply("done", text: String(repeating: "a", count: 7169)).checked(for: source, resume: resume))
        for state in ["detached", "withheld", "cancelled", "failed"] {
            XCTAssertNil(try reply(state).checked(for: source, resume: resume).text)
            XCTAssertThrowsError(try reply(state, text: "Not authorized").checked(for: source, resume: resume))
        }
        let refused = MobileTeamBotWait.Result(waitId: waitID, delegation: .init(targetBotId: target,
            outcome: "refused", delegationId: nil, text: nil, code: "DELEGATION_WITHHELD"))
        let refusal = Work.Request.Resume(waitId: waitID, delegation: nil, refusal: "DELEGATION_WITHHELD", target: source.target)
        XCTAssertFalse(try refused.checked(for: source, resume: refusal).sent)
        XCTAssertThrowsError(try refused.checked(for: source, resume: resume))
    }

    func testCheckpointsSurviveRestartAndRejectAnUnrelatedGrantOrCorruption() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = try waitSource()
        func reopened() throws -> MobileTeamBotWait.Store { try .init(authority: source.authority, base: root) }
        var record = try MobileTeamBotWait(source: source, permitID: "permit-001", deadline: 2000, accountEpoch: 1, pausedAt: 1500)
        let id = try record.commandID("pauseTask", accountEpoch: 1)
        let store = try reopened()
        try store.save(record)
        let recovered = try XCTUnwrap(reopened().load().first)
        XCTAssertEqual(try recovered.commandID("pauseTask", accountEpoch: 1), id)
        XCTAssertNotEqual(try recovered.commandID("pauseTask", accountEpoch: 2), id)
        let replacement = try MobileTeamBotWait.Store(authority: "owner-team-project-revision-2", base: root)
        XCTAssertTrue(try replacement.load().isEmpty)
        XCTAssertThrowsError(try replacement.save(record))
        record.state = .continuing(.init(expectedEpoch: 1, accountEpoch: 2, nonce: "nonce", reason: "answer"))
        try store.save(record)
        let pending = try XCTUnwrap(reopened().load().first)
        guard case .continuing(let continuation) = pending.state else { return XCTFail("grant intent was lost") }
        XCTAssertEqual(continuation.nonce, "nonce")
        record.state = .dispatched
        try store.save(record)
        guard case .dispatched = try XCTUnwrap(reopened().load().first).state else { return XCTFail("may dispatch twice") }
        let url = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: store.root, includingPropertiesForKeys: nil)
            .first { $0.pathExtension == "json" })
        let data = try String(contentsOf: url, encoding: .utf8)
        try data.replacingOccurrences(of: "bot-0002", with: "bot-0003").write(to: url, atomically: true, encoding: .utf8)
        XCTAssertTrue(try reopened().load().isEmpty)
        try store.remove(record)
        XCTAssertTrue(try reopened().load().isEmpty)
    }

    func testLongRepliesKeepWholeUTF8ScalarsAndAnExplicitMarker() throws {
        func reply(_ text: String) throws -> String {
            let data = try JSONEncoder().encode(["text": text])
            let answer = try Work.Answer(String(decoding: data, as: UTF8.self), offers: [])
            guard case .text(let text) = answer else { throw Work.Failure.invalidResult }
            return text
        }
        let boundary = String(repeating: "a", count: 8192)
        XCTAssertEqual(try reply(boundary), boundary)
        XCTAssertEqual(try reply(boundary + "x"), String(boundary.prefix(8189)) + "…")
        let head = String(repeating: "文", count: 2729)
        XCTAssertEqual(try reply(head + "🙂还有"), head + "…")
        XCTAssertEqual(try reply(String(repeating: "a", count: 128 * 1024)).utf8.count, 8192)
        XCTAssertThrowsError(try reply(boundary + "\0"))
        XCTAssertThrowsError(try reply(String(repeating: "a", count: 128 * 1024 + 1)))
    }

    private func initialTicket() throws -> MobileTeamBotWait {
        let source = MobileTeamBotWait.Source(authority: "host", task: try decode(request),
                                              watermark: 3, partition: nil, hasFiles: false)
        return try .init(starting: source, nonce: "stored-nonce", permitID: "original-permit")
    }

    private final class FileProbe: @unchecked Sendable {
        typealias Operation = MobileTeamBotWait.Store.Operation
        private let lock = NSLock()
        private var calls: [Operation] = []
        func record(_ op: Operation) {
            XCTAssertFalse(Thread.isMainThread, "checkpoint I/O on the main thread")
            lock.lock()
            defer { lock.unlock() }
            calls.append(op)
        }
        func count(_ op: Operation) -> Int {
            lock.lock()
            defer { lock.unlock() }
            return calls.filter { $0 == op }.count
        }
    }

    @MainActor
    func testIdlePollsSkipDiskAndDueInspectionsAreBounded() async throws {
        typealias Wait = MobileTeamBotWait
        for count in [0, 10, 50] {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: root) }
            let probe = FileProbe()
            let journal = Wait.Journal(authority: "host", base: root, observe: { probe.record($0) })
            let empty = try await journal.recover(queued: [], now: 1_000)
            XCTAssertTrue(empty.isEmpty)
            for index in 0..<count {
                var row = request
                row["taskId"] = "task-\(index)"
                let source = Wait.Source(authority: "host", task: try decode(row), watermark: 3,
                                         partition: nil, hasFiles: false, waitId: "wait", target: "bot-2", question: "Help")
                var ticket = try Wait(source: source, permitID: "permit", deadline: 800_000, accountEpoch: 1, pausedAt: 100)
                ticket.state = .waiting(expiresAt: 500_000, holdsUntil: 800_000)
                try await journal.save(ticket, now: 1_000)
            }
            for now in stride(from: 6_000, to: 31_000, by: 5_000) {
                let idle = try await journal.recover(queued: [], now: now)
                XCTAssertTrue(idle.isEmpty)
            }
            XCTAssertEqual(probe.count(.open), 1)
            XCTAssertEqual(probe.count(.enumerate), 1)
            XCTAssertEqual(probe.count(.save), count)
            XCTAssertEqual(probe.count(.read), 0)
            var ids = Set<String>()
            for _ in 0...count / 8 {
                let due = try await journal.recover(queued: [], now: 31_000)
                XCTAssertLessThanOrEqual(due.count, 8)
                for (ticket, hint) in due {
                    XCTAssertNil(hint)
                    XCTAssertTrue(ids.insert(ticket.source.task.taskId).inserted)
                    journal.inspected(ticket, now: 31_000)
                }
            }
            XCTAssertEqual(ids.count, count)
            XCTAssertEqual(probe.count(.read), count)
            let idle = try await journal.recover(queued: [], now: 60_999)
            XCTAssertTrue(idle.isEmpty)
            XCTAssertEqual(probe.count(.enumerate), 1)
            XCTAssertEqual(probe.count(.read), count)
        }
    }

    @MainActor
    func testHintsUseFirstRowAndExpirationBypassesInspectionInterval() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let probe = FileProbe()
        let source = try waitSource()
        let journal = MobileTeamBotWait.Journal(authority: source.authority, base: root, observe: { probe.record($0) })
        _ = try await journal.recover(queued: [], now: 1_000)
        var ticket = try MobileTeamBotWait(source: source, permitID: "p", deadline: 80_000, accountEpoch: 1, pausedAt: 500)
        ticket.state = .waiting(expiresAt: 10_000, holdsUntil: 80_000)
        try await journal.save(ticket, now: 1_000)
        var duplicate = request
        duplicate["conversationId"] = "incorrect"
        let hinted = try await journal.recover(queued: [source.task, try decode(duplicate)], now: 2_000)
        XCTAssertEqual(hinted.count, 1)
        XCTAssertEqual(hinted.first?.1?.conversationId, source.task.conversationId)
        journal.inspected(ticket, now: 2_000)
        let idle = try await journal.recover(queued: [], now: 9_999)
        XCTAssertTrue(idle.isEmpty)
        let expired = try await journal.recover(queued: [], now: 10_000)
        XCTAssertEqual(expired.count, 1)
        try await journal.remove(ticket)
        let removed = try await journal.recover(queued: [source.task], now: 100_000)
        XCTAssertTrue(removed.isEmpty)
        XCTAssertEqual(probe.count(.read), 2)
        XCTAssertEqual(probe.count(.remove), 1)
    }

    @MainActor
    func testReplacementSeesOrderedInterruptionWithoutLosingCompletedOutput() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        func open() -> MobileTeamBotWait.Journal { .init(authority: "host", base: root) }
        var record = try initialTicket()
        record.dispatched(deadline: 301_000, startedAt: 1_000)
        let failed = try record.completed(nil, at: 1_500, fallback: "cancelled")
        let journal = open()
        try await journal.save(record, now: 1_000)
        journal.interrupt(failed)
        let replacement = open()
        let interrupted = try await replacement.recover(queued: [], now: 2_000)
        guard case .delivering(let failure) = interrupted.first?.0.state else { return XCTFail("lost interruption") }
        XCTAssertFalse(failure.success)
        XCTAssertEqual(failure.finishedAt, 1_500)
        let complete = try record.completed("final", at: 1_400, fallback: "cancelled")
        try await replacement.save(complete, now: 2_000)
        replacement.interrupt(failed)
        let delivered = try await open().recover(queued: [], now: 3_000)
        guard case .delivering(let output) = delivered.first?.0.state else { return XCTFail("lost delivery") }
        XCTAssertTrue(output.success)
        XCTAssertEqual(output.text, "final")
        replacement.discard()
        let cleared = try await open().recover(queued: [], now: 4_000)
        XCTAssertTrue(cleared.isEmpty)
    }

    func testDiscoveryBacksOffOnlyOnTransientFailuresAndRetainsCursor() {
        var policy = Work.Discovery()
        let cursor = "2000:task-0001"
        policy.advance(to: cursor)
        for maximum in [10_000, 20_000, 40_000, 60_000, 60_000] {
            policy.failed(URLError(.networkConnectionLost), action: "listHostTasks")
            XCTAssertTrue(policy.backingOff)
            XCTAssertEqual(policy.nextDelay { $0.upperBound }, maximum)
            XCTAssertEqual(policy.cursor, cursor)
        }
        XCTAssertEqual(policy.nextDelay(), 5_000)
        policy.failed(TeamMessageFailure(code: "SERVICE_UNAVAILABLE", statusCode: 503), action: "prepareTask")
        XCTAssertEqual(policy.nextDelay { $0.upperBound }, 10_000)
        policy.failed(URLError(.timedOut), action: "heartbeatDeployment")
        XCTAssertEqual(policy.nextDelay { $0.lowerBound }, 10_000)
        for action in ["startTask", "continueTask", "completeTask"] {
            policy.failed(URLError(.timedOut), action: action)
            XCTAssertFalse(policy.backingOff)
        }
        policy.failed(TeamMessageFailure(code: "CHAT_BUSY", statusCode: 409), action: "prepareTask")
        XCTAssertFalse(policy.backingOff)
        policy.failed(TeamMessageFailure(code: "INVALID_CURSOR"), action: "prepareTask")
        XCTAssertEqual(policy.cursor, cursor)
        policy.failed(TeamMessageFailure(code: "INVALID_CURSOR"), action: "listHostTasks")
        XCTAssertNil(policy.cursor)
        policy.advance(to: "9007199254740992:task-0001")
        XCTAssertNil(policy.cursor)
        for error: Error in [CancellationError(), URLError(.cancelled)] {
            XCTAssertTrue(Work.Discovery.cancelled(error))
            policy.failed(error, action: "listHostTasks")
            XCTAssertFalse(policy.backingOff)
        }
    }

    func testDiscoveryHonorsBothServerRateLimitFormats() throws {
        let url = try XCTUnwrap(URL(string: "https://example.com"))
        func failure(_ header: String, _ ms: Int) -> TeamMessageFailure {
            let response = HTTPURLResponse(url: url, statusCode: 429, httpVersion: nil, headerFields: ["Retry-After": header])
            let data = Data(#"{"error":{"code":"RATE_LIMITED","retryAfterMs":\#(ms)}}"#.utf8)
            return TeamMessageFailure(response: response, data: data, now: Date(timeIntervalSince1970: 0))
        }
        var policy = Work.Discovery()
        policy.failed(failure("60", 3_500), action: "listHostTasks")
        XCTAssertEqual(policy.nextDelay(), 60_000)
        policy.failed(failure("10", 90_123), action: "prepareTask")
        XCTAssertEqual(policy.nextDelay(), 90_123)
        policy.failed(failure("Thu, 01 Jan 1970 00:02:00 GMT", 0), action: "getHostTask")
        XCTAssertEqual(policy.nextDelay(), 120_000)
        XCTAssertEqual(policy.nextDelay(), 5_000)
    }

    func testConflictingIdentifiersCannotSelectAnAuthority() {
        struct Row: Identifiable { let id: String }
        let entries = ["ok", "ambiguous", "ambiguous", "ambiguous"].map { Row(id: $0) }
        XCTAssertEqual(Set(Work.uniqueIndex(entries, by: \.id).keys), ["ok"])
        XCTAssertEqual(Work.unique(entries, id: "ok")?.id, "ok")
        XCTAssertNil(Work.unique(entries, id: "ambiguous"))
        XCTAssertNil(Work.unique(entries, id: "absent"))
    }

    func testAccountSwitchEvictsIdleDirectoriesAndSessionsAfterLastMutation() {
        var cache = PersonalBotTeamAccountCache()
        for uid in ["idle", "pending", "active"] {
            cache.directories[uid] = .init(.init(hostID: "host-" + uid))
            cache.sessions[uid] = "session-" + uid
        }
        cache.inFlight = ["one": "pending", "two": "pending"]
        cache.retain(active: "active")
        XCTAssertEqual(Set(cache.directories.keys), ["pending", "active"])
        XCTAssertEqual(Set(cache.sessions.keys), ["pending", "active"])
        cache.inFlight.removeValue(forKey: "one")
        cache.retain(active: "active")
        XCTAssertEqual(cache.directories["pending"]?.directory.hostID, "host-pending")
        cache.inFlight.removeValue(forKey: "two")
        cache.retain(active: "active")
        XCTAssertEqual(Set(cache.directories.keys), ["active"])
        XCTAssertEqual(cache.sessions, ["active": "session-active"])
        cache.retain(active: nil)
        XCTAssertTrue(cache.directories.isEmpty)
        XCTAssertTrue(cache.sessions.isEmpty)
    }

    func testInitialGrantAndAmbiguousDispatchSurviveRestartEvenOnLegacyHosts() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        func reopen() throws -> MobileTeamBotWait.Store { try .init(authority: "host", base: root) }
        let starting = try initialTicket()
        XCTAssertTrue(starting.source.allowsRecovery(durableWait: false, delegateTo: []))
        XCTAssertFalse(try waitSource().allowsRecovery(durableWait: false, delegateTo: ["bot-0002"]))
        try reopen().save(starting)
        var record = try XCTUnwrap(reopen().load().first)
        XCTAssertEqual(record.startNonce, "stored-nonce")
        XCTAssertEqual(record.permitID, "original-permit")
        record.dispatched(deadline: 301_000, startedAt: 1000)
        try reopen().save(record)
        let interrupted = try XCTUnwrap(reopen().load().first)
        XCTAssertNil(interrupted.startNonce)
        guard case .dispatched = interrupted.state else { return XCTFail("ambiguous dispatch lost") }
        let failed = try interrupted.completed(nil, at: 2000, fallback: "Interrupted")
        try reopen().save(failed)
        guard case .delivering(let result) = try XCTUnwrap(reopen().load().first).state else {
            return XCTFail("cancellation should be settled without executing again")
        }
        XCTAssertFalse(result.success)
        XCTAssertEqual(result.finishedAt, 2000)
        XCTAssertEqual(result.text, "Interrupted")
    }

    func testDelayedDeliveryUsesFinishedAtAndDoesNotAuthorizeLateExecution() throws {
        var record = try initialTicket()
        record.dispatched(deadline: 301_000, startedAt: 1000)
        var late = request
        late["state"] = "interrupted"
        late["epoch"] = 1
        late["deadline"] = 301_000
        let status: Work.Request = try decode(late)
        XCTAssertNil(try record.savedDelivery(for: status))
        let finished = try record.completed("Ready", at: 300_999, fallback: "Failure")
        XCTAssertThrowsError(try record.completed("Too late", at: 301_001, fallback: "Failure"))
        let restored = try JSONDecoder().decode(MobileTeamBotWait.self, from: JSONEncoder().encode(finished))
        let delivery = try XCTUnwrap(restored.savedDelivery(for: status))
        XCTAssertEqual(delivery.finishedAt, 300_999)
        XCTAssertEqual(delivery.text, "Ready")
        XCTAssertTrue(delivery.success)
        XCTAssertEqual(try finished.commandID("completeTask", accountEpoch: 3),
                       try restored.commandID("completeTask", accountEpoch: 3))
        for (field, value) in ["state": "cancelled", "epoch": 2, "deadline": 301_001] as JSON {
            var different = late
            different[field] = value
            XCTAssertNil(try restored.savedDelivery(for: decode(different)))
        }
        late["taskId"] = "other-task"
        XCTAssertThrowsError(try restored.savedDelivery(for: decode(late)))
    }

    @MainActor
    func testChangedSourceOnlyDropsConfirmedCancellationsAndKeepsOtherWork() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = try waitSource()
        let store = try MobileTeamBotWait.Store(authority: source.authority, base: root)
        let journal = MobileTeamBotWait.Journal(authority: source.authority, base: root)
        let ticket = try MobileTeamBotWait(source: source, permitID: "permit-001",
                                           deadline: 2000, accountEpoch: 1, pausedAt: 1500)
        var task = request
        task["taskId"] = "other-task"
        task["conversationId"] = "other-chat"
        let other = MobileTeamBotWait.Source(authority: source.authority, task: try decode(task),
                                             watermark: 1, partition: nil, hasFiles: false)
        try store.save(ticket)
        try store.save(.init(starting: other, nonce: "nonce", permitID: "permit-002"))
        try await journal.reconcileFailure("SERVICE_UNAVAILABLE", record: ticket) { _ in
            XCTFail("a network problem must not cancel the task")
            throw Work.Failure.invalidTask
        }
        do {
            try await journal.reconcileFailure("SOURCE_CHANGED", record: ticket) { _ in
                .init(taskId: "other-task", state: "cancelled")
            }
            XCTFail("accepted a cancellation of another task")
        } catch Work.Failure.invalidTask {}
        try await journal.reconcileFailure("SOURCE_CHANGED", record: ticket) { id in
            .init(taskId: id, state: "running")
        }
        XCTAssertEqual(try store.load().count, 2)
        try await journal.reconcileFailure("SOURCE_CHANGED", record: ticket) { id in
            XCTAssertEqual(id, "task-001")
            return .init(taskId: id, state: "cancelled")
        }
        XCTAssertEqual(try store.load().map { $0.source.task.taskId }, ["other-task"])
    }
}
