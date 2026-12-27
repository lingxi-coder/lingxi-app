import FirebaseFirestore
import XCTest
@testable import LingxiCode

final class TeamsTests: XCTestCase {

    func testAmbiguousTeamSubmissionKeepsOnlyIdenticalAccountAndPayload() {
        var attempt = TeamSubmissionAttempt()
        let original = attempt.identifier(uid: "owner", value: "Team")
        attempt.completed(original, success: false, error: "SERVICE_UNAVAILABLE")
        XCTAssertEqual(attempt.identifier(uid: "owner", value: "Team"), original)
        let edited = attempt.identifier(uid: "owner", value: "Team 2")
        XCTAssertNotEqual(edited, original)
        attempt.completed(original, success: true, error: "")
        XCTAssertEqual(attempt.identifier(uid: "owner", value: "Team 2"), edited)
        let other = attempt.identifier(uid: "member", value: "Team 2")
        XCTAssertNotEqual(other, edited)
        attempt.completed(other, success: false, error: "STALE_MEMBERSHIP")
        XCTAssertNotEqual(attempt.identifier(uid: "member", value: "Team 2"), other)
    }

    func testDatasetPageURLRequiresConfiguredHTTPSOrigin() throws {
        XCTAssertNil(DatasetResourceRef.pageURL(origin: nil, page: "page_001", version: "version_1"))
        XCTAssertNil(DatasetResourceRef.pageURL(origin: URL(string: "http://localhost"), page: "page_001", version: "version_1"))
        let url = DatasetResourceRef.pageURL(origin: URL(string: "https://lx-release-qa-47a8573.web.app"), page: "page_001", version: "version_1")
        XCTAssertEqual(url?.absoluteString, "https://lx-release-qa-47a8573.web.app/chat?datasetPage=page_001&datasetVersion=version_1")
    }

    func testChannelRequiresExplicitCurrentAdmission() throws {
        var conversation = TeamMessageConversation(id: "thread_1", kind: "channel", title: "room", participants: ["user:actor"],
                                                   lastSeq: 0, lastChangeSeq: 0, lastReadSeq: 0)
        XCTAssertEqual(conversation.channelGeneration(for: "actor"), 0)
        conversation.channelMemberGenerations = ["user:actor": 1, "user:removed": 5]
        XCTAssertEqual(conversation.channelGeneration(for: "actor"), 1)
        XCTAssertEqual(conversation.channelGeneration(for: "removed"), 0)
    }

    func testChannelGrantProtectionDependsOnCurrentDutiesOrDelegation() {
        var grant = ChannelDutyGrant(generation: 2, duties: [], delegate: false, revision: 3)
        XCTAssertFalse(grant.protectsMember)
        grant.delegate = true
        XCTAssertTrue(grant.protectsMember)
        grant.delegate = false; grant.duties = ["manageMembers"]
        XCTAssertTrue(grant.protectsMember)
    }

    @MainActor
    func testFiftyChangedMessagesStartTwoQueriesAndKeepMissingDocumentsOut() async throws {
        let ids = (1...50).map { String(format: "message_%02d", $0) }
        let bothStarted = expectation(description: "Both message queries started")
        bothStarted.expectedFulfillmentCount = 2
        var batches: [[String]] = []
        var release: CheckedContinuation<Void, Never>?
        let read = Task {
            try await TeamMessagingModel.readChangedMessages(Set(ids)) { batch in
                batches.append(batch)
                bothStarted.fulfill()
                if batch.count == 30 { await withCheckedContinuation { release = $0 } }
                return try batch.reversed().filter { $0 != ids[0] && $0 != ids[30] }.map { id in
                    let seq = try XCTUnwrap(Int(id.suffix(2)))
                    return try TeamMessagingModel.decodeMessage(documentID: id, data: [
                        "seq": seq, "author": ["kind": "user", "uid": "author"], "kind": "text",
                        "text": "Updated", "changeSeq": seq, "changeId": "change_\(seq)"
                    ])
                }
            }
        }
        await fulfillment(of: [bothStarted], timeout: 2)
        release?.resume()
        let updates = try await read.value
        XCTAssertEqual(batches.map(\.count).sorted(), [20, 30])
        XCTAssertEqual(Set(batches.flatMap { $0 }), Set(ids))
        XCTAssertEqual(updates.count, 48)
        XCTAssertEqual(Set(updates.map(\.id)), Set(ids).subtracting([ids[0], ids[30]]))
        let empty = try await TeamMessagingModel.readChangedMessages([]) { _ in XCTFail("Empty change page triggered a query"); return [] }
        XCTAssertTrue(empty.isEmpty)
    }

    @MainActor
    func testCancellingChangedMessagePageDiscardsResultsFromLateQuery() async throws {
        let firstQuery = expectation(description: "Longer query was submitted")
        var release: CheckedContinuation<Void, Never>?
        let read = Task {
            try await TeamMessagingModel.readChangedMessages(Set((1...31).map(String.init))) { batch in
                if batch.count == 30 {
                    firstQuery.fulfill()
                    await withCheckedContinuation { release = $0 }
                }
                return []
            }
        }
        await fulfillment(of: [firstQuery], timeout: 2)
        read.cancel()
        release?.resume()
        do {
            _ = try await read.value
            XCTFail("Cancelled hydration returned a page")
        } catch is CancellationError {}
    }

    @MainActor
    func testPostReplyReconnectPreservesCursorAcrossDisjointPages() throws {
        func message(_ seq: Int) throws -> TeamMessage {
            try TeamMessagingModel.decodeMessage(documentID: "message_\(seq)", data: [
                "seq": seq, "author": ["kind": "user", "uid": "author"], "kind": "text",
                "text": "Reply", "changeSeq": seq, "changeId": "change_\(seq)"
            ])
        }
        let root = try message(1)
        let initial = try (2...11).map(message), latest = try (62...111).map(message)
        let page = TeamPostPage(root: root, replies: latest, next: 62)
        XCTAssertEqual(page.continuation(previousIDs: Set(initial.map(\.id)), previousNext: nil, loadingOlder: false), 62)
        XCTAssertNil(page.continuation(previousIDs: Set(latest.map(\.id)), previousNext: nil, loadingOlder: false))
        XCTAssertEqual(page.continuation(previousIDs: Set(latest.map(\.id)), previousNext: nil, loadingOlder: true), 62)
        XCTAssertEqual(TeamNotificationWindow.firstSequence(around: 4), 1)
        XCTAssertEqual(TeamNotificationWindow.firstSequence(around: 250), 225)
    }

    @MainActor
    func testVerifiedNotificationResolvesOldDMChannelMessageAndPostReply() throws {
        let data: [String: Any] = ["seq": 350, "author": ["kind": "user", "uid": "author"], "kind": "text",
                                   "text": "Anchor", "changeSeq": 351, "changeId": "change_anchor"]
        let message = try TeamMessagingModel.decodeMessage(documentID: "message_anchor", data: data)
        for kind in ["dm", "friend_chat", "channel"] {
            XCTAssertEqual(TeamNotificationDestination(message: message, kind: kind, alreadyLoaded: false), .timeline(first: 325))
            XCTAssertEqual(TeamNotificationDestination(message: message, kind: kind, alreadyLoaded: true), .timeline(first: nil))
        }
        var reply = message
        reply.postId = "post_root"
        XCTAssertEqual(TeamNotificationDestination(message: reply, kind: "channel", alreadyLoaded: false), .post("post_root"))
        var recalled = data
        recalled["recalled"] = true
        XCTAssertNil(TeamNotificationDestination(message: try TeamMessagingModel.decodeMessage(documentID: "message_anchor", data: recalled),
                                                 kind: "dm", alreadyLoaded: true))
    }

    func testTeamInvitesUseOnlySelectedEnvironmentForOpenAndPaste() throws {
        let stage = try XCTUnwrap(URL(string: "https://lxi-data-https-stg-261119-e3d7.web.app"))
        let prod = try XCTUnwrap(URL(string: "https://lingxios.net"))
        let code = String(repeating: "x", count: 32)
        let ordinary = stage.appendingPathComponent("open/team/join").absoluteString + "?code=" + code
        let channel = stage.appendingPathComponent("open/team/join-channel").absoluteString +
            "?team=test_team&conversation=test_room&code=" + code
        let web = stage.appendingPathComponent("teams/join").absoluteString +
            "?channelTeam=test_team&channel=test_room&channelCode=" + code
        XCTAssertEqual(TeamInvitation.link(code, origin: stage), ordinary)
        XCTAssertEqual(ChannelInviteIntent(team: "test_team", conversation: "test_room", code: code).url(for: stage)?.absoluteString, channel)
        XCTAssertEqual(TeamInvitation.code(ordinary, origin: stage, scheme: "lingxi-datasetqa"), code)
        XCTAssertNil(TeamInvitation.code(ordinary, origin: prod, scheme: "lingxi"))
        for input in [channel, web, "lingxi-datasetqa://team/join-channel?team=test_team&conversation=test_room&code=" + code] {
            XCTAssertEqual(ChannelInviteIntent.parse(input, origin: stage, scheme: "lingxi-datasetqa"),
                           ChannelInviteIntent(team: "test_team", conversation: "test_room", code: code))
            XCTAssertNil(ChannelInviteIntent.parse(input, origin: prod, scheme: "lingxi"))
        }
        XCTAssertNil(ChannelInviteIntent.parse(web + "&channelCode=" + code, origin: stage, scheme: "lingxi-datasetqa"))
        XCTAssertNil(ChannelInviteIntent.parse(channel.replacingOccurrences(of: stage.host!, with: stage.host! + ".example"), origin: stage, scheme: "lingxi-datasetqa"))
    }

    @MainActor
    func testDatasetShareStartsAudienceWhileSchemaIsPending() async throws {
        let bothStarted = expectation(description: "Both reads started")
        bothStarted.expectedFulfillmentCount = 2
        var release: CheckedContinuation<Void, Never>?
        let to = ["team": "team", "conversation": "channel"]
        let selection = Task {
            try await TeamDatasetShareChoice.load("shared", destination: to) { id, command in
                XCTAssertEqual(id, "shared")
                bothStarted.fulfill()
                if command["action"] as? String == "describe" {
                    await withCheckedContinuation { release = $0 }
                    return Data(#"{"schema":{"properties":{"z":{},"a":{}}},"mode":"live"}"#.utf8)
                }
                XCTAssertEqual(command["action"] as? String, "audience")
                XCTAssertEqual(command["destination"] as? [String: String], to)
                return Data(#"{"audienceDigest":"current","audience":{"b":2,"a":3}}"#.utf8)
            }
        }
        await fulfillment(of: [bothStarted], timeout: 2)
        release?.resume()
        let choice = try await selection.value
        XCTAssertEqual(choice.title, "shared")
        XCTAssertEqual(choice.fields, ["a", "z"])
        XCTAssertEqual(choice.people, ["a", "b"])
        XCTAssertEqual(choice.digest, "current")
        XCTAssertTrue(choice.live)
    }

    func testDatasetShareKeepsPostingPolicyAndMembershipFromTheFirstAttempt() {
        var chat = TeamMessageConversation(id: "channel", kind: "channel", title: "General", participants: ["user:actor"],
                                           lastSeq: 0, lastChangeSeq: 0, lastReadSeq: 0)
        chat.channelPosting.mode = "posts"
        chat.channelMemberGenerations["user:actor"] = 3
        let pending = TeamDatasetShareIntent(conversation: chat, uid: "actor")
        chat.channelPosting.mode = "chat"
        chat.channelMemberGenerations["user:actor"] = 4
        XCTAssertEqual(pending.channelMode, "posts")
        XCTAssertEqual(pending.channelGeneration, 3)
        XCTAssertNotEqual(pending.id, TeamDatasetShareIntent(conversation: chat, uid: "actor").id)
        let dm = TeamMessageConversation(id: "dm", kind: "dm", title: "", participants: ["user:actor", "user:peer"],
                                         lastSeq: 0, lastChangeSeq: 0, lastReadSeq: 0)
        let direct = TeamDatasetShareIntent(conversation: dm, uid: "actor")
        XCTAssertNil(direct.channelMode)
        XCTAssertNil(direct.channelGeneration)
    }

    func testChannelAdmissionIsDurableAndPresentInBothMessageForms() throws {
        let intent = TeamMessageIntent(teamId: "team_one", generation: 2, conversationId: "channel_one",
            messageId: "message_one", changeId: "change_one", operation: "create", text: "draft", replyTo: nil,
            channelMode: "posts", channelGeneration: 4)
        let roundTrip = try JSONDecoder().decode(TeamMessageIntent.self, from: JSONEncoder().encode(intent))
        XCTAssertEqual(roundTrip.body["channelGeneration"] as? Int, 4)
        XCTAssertEqual(roundTrip.body["channelMode"] as? String, "posts")

        var answer = roundTrip
        answer.waitId = "wait_one"
        let payload = answer.body["payload"] as? [String: Any]
        XCTAssertEqual(payload?["channelGeneration"] as? Int, 4)
        XCTAssertEqual(answer.body["action"] as? String, "answerWait")
        try TeamExecutionContract.validate(answer.body)

        answer.channelGeneration = nil
        XCTAssertNil((answer.body["payload"] as? [String: Any])?["channelGeneration"])
        answer.error = "STALE_CHANNEL_MEMBERSHIP"
        XCTAssertFalse(answer.recoverableChannelFailure, "A restricted answer must not be restored into an ordinary draft")
        XCTAssertEqual(answer.text, "draft")
    }

    func testRetryFilesPreserveTheOutboxAndRespectAccountAndDiskBudget() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = TeamCommandFiles(directory: directory, retryByteLimit: 4)
        let source = Data([1, 2, 3])
        try await files.storeAttachmentSource(source, uid: "alice", id: "queued")
        let command = TeamMessageIntent(teamId: "team_0001", generation: 1, conversationId: "channel_1", messageId: "message_1",
            changeId: "change_1", operation: "create", text: "", replyTo: nil, attachments: ["queued"])
        _ = try await files.update(uid: "alice", teamId: command.teamId, generation: 1) { $0.outbox = [command] }
        try await files.storeAttachmentSource(source, uid: "alice", id: "one")
        do {
            try await files.storeAttachmentSource(source, uid: "alice", id: "two")
            XCTFail("Draft budget was not enforced")
        } catch let failure as TeamMessageFailure { XCTAssertEqual(failure.code, "UPLOAD_QUOTA_EXCEEDED") }
        do {
            _ = try await files.resumeAttachment(uid: "bob", id: "one", byteLength: 3)
            XCTFail("Another account resumed this file")
        } catch {}
        let data = try await files.resumeAttachment(uid: "alice", id: "one", byteLength: 3)
        XCTAssertEqual(data, source)
        let orphan = directory.appendingPathComponent("orphan.attachment")
        try source.write(to: orphan)
        let restarted = TeamCommandFiles(directory: directory)
        let root = try await restarted.prepareRetryDirectory()
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty)
        let durable = try await restarted.attachmentSource(uid: "alice", id: "queued")
        XCTAssertEqual(durable, data)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
        _ = try await restarted.update(uid: "alice", teamId: command.teamId, generation: 1) { $0.outbox = [] }
        let remaining = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        XCTAssertFalse(remaining.contains(where: { $0.hasSuffix(".attachment") }))
    }

    func testPendingScopeDiscoveryAndAttachmentRecoveryAreAccountScoped() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = TeamCommandFiles(directory: directory)
        let intent = TeamMessageIntent(teamId: "f_pair_one", generation: 2, conversationId: "friend_chat",
            messageId: "message_one", changeId: "change_one", operation: "create", text: "draft", replyTo: nil, attachments: ["upload_one"])
        try await files.storeAttachmentSource(Data([1, 2, 3]), uid: "alice", id: "upload_one")
        _ = try await files.update(uid: "alice", teamId: intent.teamId, generation: intent.generation) {
            $0.outbox.append(intent)
        }
        let alice = try await files.pendingScopes(uid: "alice")
        let bob = try await files.pendingScopes(uid: "bob")
        let restored = try await files.attachmentSource(uid: "alice", id: "upload_one")
        XCTAssertEqual(alice, [.init(teamId: "f_pair_one", generation: 2)])
        let inaccessible = directory.appendingPathComponent("unavailable.json")
        try FileManager.default.createDirectory(at: inaccessible, withIntermediateDirectories: false)
        let partial = try await files.discoverPending(uid: "alice")
        XCTAssertTrue(partial.incomplete)
        XCTAssertEqual(partial.scopes, alice)
        try FileManager.default.removeItem(at: inaccessible)
        try Data("incompatible".utf8).write(to: inaccessible)
        let recovered = try await files.discoverPending(uid: "alice")
        XCTAssertFalse(recovered.incomplete)
        XCTAssertEqual(recovered.scopes, alice)
        try FileManager.default.removeItem(at: inaccessible)
        XCTAssertEqual(bob, [])
        XCTAssertEqual(restored, Data([1, 2, 3]))
        _ = try await files.update(uid: "alice", teamId: intent.teamId, generation: intent.generation) {
            $0.recordSendFailure(intent.id, code: "BOT_MAINTAINER_CHANGED", terminal: true)
        }
        let noPendingScopes = try await files.pendingScopes(uid: "alice")
        XCTAssertEqual(noPendingScopes, [])
    }

    @MainActor
    func testTimelineReplacesPartialCacheAndCanPageThroughEverySequence() throws {
        func page(_ seqs: ClosedRange<Int>) throws -> [TeamMessage] {
            try seqs.map { seq in
                try TeamMessagingModel.decodeMessage(documentID: "message_\(seq)", data: [
                    "seq": seq, "author": ["kind": "user", "uid": "alice"], "kind": "text", "text": "row",
                    "changeSeq": seq, "changeId": "change_\(seq)"
                ])
            }
        }
        var window = TeamMessageWindow()
        window.receive(try page(1...10), fromCache: true)
        window.receive(try page(101...150), fromCache: false)
        XCTAssertTrue(window.hasOlder)
        XCTAssertEqual(window.messages.map(\.seq), Array(101...150))
        window.receive(try page(251...300), fromCache: false)
        XCTAssertEqual(window.messages.map(\.seq), Array(251...300))
        var seen = Set(window.messages.map(\.seq))
        for from in [201, 151, 101, 51, 1] {
            try window.extend(page(from...from+49), older: true)
            let rows = window.messages.map(\.seq)
            XCTAssertEqual(rows, Array(from...min(300, from+199)))
            seen.formUnion(rows)
        }
        XCTAssertEqual(seen, Set(1...300))
        XCTAssertFalse(window.hasOlder)
        XCTAssertTrue(window.hasLater)
        window.receive(try page(252...301), fromCache: false)
        XCTAssertEqual(window.messages.map(\.seq), Array(1...200))
        try window.extend(page(201...250), older: false)
        try window.extend(page(251...300), older: false)
        try window.extend(page(301...301), older: false)
        XCTAssertEqual(window.messages.map(\.seq), Array(102...301))
        XCTAssertFalse(window.hasLater)
        XCTAssertThrowsError(try window.extend(page(350...360), older: false))
    }

    @MainActor
    func testSlowerHistoryCannotRestoreARecalledReply() throws {
        func reply(changeSeq: Int, recalled: Bool) throws -> TeamMessage {
            try TeamMessagingModel.decodeMessage(documentID: "reply_one", data: [
                "seq": 11, "author": ["kind": "user", "uid": "alice"], "kind": "text",
                "text": recalled ? "" : "old content", "changeSeq": changeSeq, "changeId": "change_\(changeSeq)",
                "postId": "post_one", "recalled": recalled,
            ])
        }
        let latest = try reply(changeSeq: 8, recalled: true)
        let older = try reply(changeSeq: 7, recalled: false)
        XCTAssertEqual(TeamMessage.mergeVersions([latest, older]), [latest])
        XCTAssertEqual(TeamMessage.mergeVersions([older, latest]), [latest])
    }

    @MainActor
    func testListenerRetryBacksOffUntilAConfirmedSnapshot() {
        var retry = TeamsWorkspace.ListenerRetry()
        XCTAssertEqual(retry.invalidation(fromCache: true), true)

        for (index, delay) in [1, 2, 4, 8, 16, 30, 30].enumerated() {
            let failure = retry.failed()
            XCTAssertEqual(failure.delay, .seconds(delay))
            XCTAssertEqual(failure.invalidates, index == 0)
            XCTAssertNil(retry.invalidation(fromCache: true))
        }

        XCTAssertEqual(retry.invalidation(fromCache: false), false)
        XCTAssertEqual(retry.invalidation(fromCache: true), true)
        let recoveredFailure = retry.failed()
        XCTAssertEqual(recoveredFailure.delay, .seconds(1))
        XCTAssertTrue(recoveredFailure.invalidates)
    }

    @MainActor
    func testRosterRetryResetsOnConfirmedSnapshotOrScopeChange() {
        var roster = TeamsWorkspace.ListenerRetry()
        XCTAssertTrue(roster.failed().invalidates)
        XCTAssertFalse(roster.failed().invalidates)
        roster.reset()
        XCTAssertTrue(roster.failed().invalidates)
        XCTAssertEqual(roster.failed().delay, .seconds(2))
    }

    func testStreamAndRosterRetriesDistinguishTemporaryFirestoreFailures() {
        func failure(_ code: FirestoreErrorCode.Code, domain: String = FirestoreErrorDomain) -> Error {
            NSError(domain: domain, code: code.rawValue)
        }
        XCTAssertTrue(TeamsWorkspace.ListenerRetry.allows(failure(.unavailable)))
        XCTAssertTrue(TeamsWorkspace.ListenerRetry.allows(failure(.deadlineExceeded)))
        XCTAssertFalse(TeamsWorkspace.ListenerRetry.allows(failure(.permissionDenied)))
        XCTAssertFalse(TeamsWorkspace.ListenerRetry.allows(failure(.unauthenticated)))
        XCTAssertFalse(TeamsWorkspace.ListenerRetry.allows(failure(.failedPrecondition)))
        XCTAssertFalse(TeamsWorkspace.ListenerRetry.allows(failure(.unavailable, domain: "other")))
    }

    @MainActor
    func testOutboxEchoSurvivesSwitchingChatsUntilTheOwnMessageArrives() throws {
        var echoes = TeamMessageEchoes()
        let intent = TeamMessageIntent(teamId: "team_one", generation: 1, conversationId: "chat_one",
                                       messageId: "message_one", changeId: "change_one", operation: "create", text: "Hello", replyTo: nil)
        func message(from uid: String) throws -> TeamMessage {
            try TeamMessagingModel.decodeMessage(documentID: "message_one", data: [
                "seq": 1, "author": ["kind": "user", "uid": uid], "kind": "text", "text": "Hello",
                "changeSeq": 1, "changeId": "change_one",
            ])
        }
        XCTAssertEqual(echoes.visible("chat_one", pending: [intent], messages: [], uid: "sender").map(\.acknowledged), [false])
        echoes.accept(intent, messages: [], uid: "sender")
        XCTAssertEqual(echoes.visible("chat_one", pending: [intent], messages: [], uid: "sender").map(\.acknowledged), [true])
        XCTAssertTrue(echoes.visible("chat_two", pending: [], messages: [], uid: "sender").isEmpty)
        XCTAssertEqual(echoes.visible("chat_one", pending: [], messages: [], uid: "sender").map(\.acknowledged), [true])
        let other = try message(from: "someone_else")
        echoes.confirm("chat_one", messages: [other], uid: "sender")
        XCTAssertEqual(echoes.visible("chat_one", pending: [], messages: [other], uid: "sender").map(\.id), [intent.id])
        let canonical = try message(from: "sender")
        echoes.confirm("chat_one", messages: [canonical], uid: "sender")
        XCTAssertTrue(echoes.visible("chat_one", pending: [], messages: [], uid: "sender").isEmpty)
        echoes.accept(intent, messages: [canonical], uid: "sender")
        XCTAssertTrue(echoes.visible("chat_one", pending: [], messages: [canonical], uid: "sender").isEmpty)
    }

    @MainActor
    func testFirestoreMessageKeepsTheDatasetAttachment() throws {
        let message = try TeamMessagingModel.decodeMessage(documentID: "share_orders", data: [
            "seq": 1, "author": ["kind": "user", "uid": "owner"], "kind": "text",
            "text": "Shared orders", "changeSeq": 1, "changeId": "share_orders",
            "resourceRef": ["kind": "dataset", "dataset": "orders"],
            "resourceGrant": "share-grant",
            "serverOnly": Date(),
        ])
        XCTAssertEqual(message.id, "share_orders")
        XCTAssertEqual(message.resourceRef, .dataset(dataset: "orders"))
        XCTAssertEqual(message.resourceGrant, "share-grant")
    }

    func testInvitationPreservesCaseAndRejectsAmbiguousLinks() throws {
        let code = "AbCdEfGhIjKlMnOpQrStUvWxYz_12345"
        let scheme = TeamInvitation.nativeScheme
        let other = scheme == "lingxi" ? "lingxi-datasetqa" : "lingxi"
        let native = "\(scheme)://team/join"
        for raw in [TeamInvitation.link(code), "\(native)?code=\(code)"] {
            XCTAssertEqual(TeamInvitation.code(raw), code, raw)
            let link = try XCTUnwrap(CanonicalDeepLink.parse(raw), raw)
            XCTAssertEqual(link.route, "team/join")
            XCTAssertEqual(link.params["code"], code)
            XCTAssertFalse(link.needsContextRebind(workspace: "project.other", mode: "code"))
        }
        let authorized = try XCTUnwrap(URLComponents(string: TeamInvitation.link(code)))
        var withUser = authorized
        withUser.user = "user"
        withUser.password = "password"
        for raw in [native, "\(native)?code=short", "\(native)?code=\(code)&code=\(code)",
                    "\(native)?code=\(code)&workspace=secret", "\(native)?code=\(code)#payload=x",
                    "\(other)://team/join?code=\(code)", try XCTUnwrap(withUser.string)] {
            XCTAssertNil(TeamInvitation.code(raw), raw)
            XCTAssertNil(CanonicalDeepLink.parse(raw), raw)
        }
    }

    // MARK: Errors

    func testFailureCodesMapToTheKeysTheUIShows() throws {
        let table: [(codes: [String], key: String)] = [
            (["INVALID_DATA", "INVALID_MESSAGE_SNAPSHOT"], "teams_error_invalid_data"),
            (["MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED"], "teams_stale_error"),
            (["BOT_USE_REQUIRED", "INVALID_BOT_TARGET", "BOT_PARTICIPANT_REQUIRED", "BOT_SELECTION_STALE"], "teams_error_bot_access_changed"),
            (["REQUEST_QUOTA_EXCEEDED"], "teams_error_request_quota"),
            (["MESSAGE_LISTENER_FAILED"], "teams_error_sync_failed"),
            (["MESSAGE_RECALLED", "MESSAGE_ID_CONFLICT", "MESSAGE_AUTHOR_REQUIRED", "PARTICIPANT_REQUIRED", "CONVERSATION_REJECTED", "INVALID_INPUT",
              "BOT_REVISION_CONFLICT", "MAINTAINER_REQUIRED", "MESSAGE_IN_FLIGHT", "REPLY_REQUIRED",
              "WAIT_REQUIRED", "WAIT_RECIPIENT_REQUIRED", "WAIT_CLOSED", "TASK_REVOKED"], "teams_message_failed"),
            (["BOT_SCOPE_REVISION_CONFLICT"], "teams_error_scope_conflict"),
            (["SCOPE_NOT_PUBLISHED"], "teams_error_scope_not_published"),
            (["INVITE_UNAVAILABLE"], "teams_invite_error"),
            (["STORAGE_FAILED", "MESSAGE_STORAGE_FULL"], "teams_messages_storage_error"),
            (["SERVICE_UNAVAILABLE", "UNKNOWN", "SOMETHING_NEW", ""], "teams_error"),
        ]
        let catalogue = try Catalogue.load()
        for (codes, key) in table {
            for code in codes { XCTAssertEqual(TeamsErrors.key(code), key, code) }
            XCTAssertNotNil(catalogue.value(key, "en"), "\(key) has no English text")
            XCTAssertNotNil(catalogue.value(key, "zh-Hans"), "\(key) has no Chinese text")
        }
    }

    func testOnlyMembershipFailuresMeanTheTeamIsGone() {
        for code in ["MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED"] {
            XCTAssertTrue(TeamsErrors.isMembershipLoss(code), code)
        }
        for code in ["CONVERSATION_REQUIRED", "STALE_CHANNEL_MEMBERSHIP", "SERVICE_UNAVAILABLE", "BOT_USE_REQUIRED", "INVALID_DATA", "MESSAGE_LISTENER_FAILED", ""] {
            XCTAssertFalse(TeamsErrors.isMembershipLoss(code), code)
        }
    }

    func testDeniedChannelSendPreservesPendingSendInAnotherConversation() throws {
        let denied = TeamMessageIntent(teamId: "team_one", generation: 1, conversationId: "channel_one",
            messageId: "message_one", changeId: "change_one", operation: "create", text: "First", replyTo: nil, leaseUntil: 10)
        let pending = TeamMessageIntent(teamId: "team_one", generation: 1, conversationId: "channel_two",
            messageId: "message_two", changeId: "change_two", operation: "create", text: "Second", replyTo: nil)
        var projection = TeamMessageProjection(version: 1, uid: "owner", teamId: "team_one", generation: 1, outbox: [denied, pending])
        projection.recordSendFailure(denied.id, code: "CONVERSATION_REQUIRED", terminal: true)
        let saved = try JSONDecoder().decode(TeamMessageProjection.self, from: JSONEncoder().encode(projection))
        XCTAssertEqual(saved.outbox.first?.error, "CONVERSATION_REQUIRED")
        XCTAssertNil(saved.outbox.first?.leaseUntil)
        XCTAssertEqual(saved.outbox.last, pending)
    }

    func testOnlyFriendBotDMCreationTreatsConversationDenialAsPairLoss() {
        func creation(_ team: String, _ kind: String) -> TeamMessageCreation {
            TeamMessageCreation(teamId: team, generation: 1, conversationId: "chat_one", kind: kind,
                title: "Chat", participantUids: ["owner"], sharedBotIds: ["bot_one"])
        }
        XCTAssertTrue(creation("f_friend", "bot_dm").invalidatesPair(after: "CONVERSATION_REQUIRED"))
        XCTAssertFalse(creation("f_friend", "bot_dm").invalidatesPair(after: "SERVICE_UNAVAILABLE"))
        XCTAssertFalse(creation("team_one", "bot_dm").invalidatesPair(after: "CONVERSATION_REQUIRED"))
        XCTAssertFalse(creation("f_friend", "channel").invalidatesPair(after: "CONVERSATION_REQUIRED"))
    }

    @MainActor
    func testQueuedChannelModeSurvivesPersistenceAndUsesBothCreateCommands() throws {
        var intent = TeamMessageIntent(teamId: "team_one", generation: 1, conversationId: "channel_one",
            messageId: "message_one", changeId: "change_one", operation: "create", text: "Offline text", replyTo: nil, channelMode: "chat")
        let saved = try JSONDecoder().decode(TeamMessageIntent.self, from: JSONEncoder().encode(intent))
        XCTAssertEqual(saved.channelMode, "chat")
        XCTAssertEqual(saved.body["channelMode"] as? String, "chat")
        intent.targets = ["shared_bot_example"]
        let submission = try XCTUnwrap(intent.body["payload"] as? [String: Any])
        XCTAssertEqual(submission["channelMode"] as? String, "chat")
        try TeamExecutionContract.validate(intent.body)
    }

    @MainActor
    func testChannelSnapshotRetainsPostingRuleAndIndependentAdmission() throws {
        let stored: [String: Any] = [
            "kind": "channel", "title": "Posts", "participants": ["user:owner"], "lastSeq": 0,
            "lastChangeSeq": 0, "lastMessage": NSNull(), "memberUids": ["owner"],
            "posting": ["mode": "posts", "senders": "selected", "selected": ["user:owner"], "replies": "none"],
            "channelMemberGenerations": ["user:owner": 7], "inviteRevision": 3,
        ]
        let projected = stored.filter { TeamMessagingModel.conversationFields.contains($0.key) }
        let channel = try TeamsPointerParser.parseConversation(id: "channel_one", data: projected, lastReadSeq: 0, millis: { _ in nil })
        XCTAssertEqual(channel.channelPosting.mode, "posts")
        XCTAssertEqual(channel.channelGeneration(for: "owner"), 7)
        XCTAssertEqual(channel.inviteRevision, 3)
        XCTAssertTrue(channel.channelPosting.allows(principal: "user:owner", replying: false))
        XCTAssertFalse(channel.channelPosting.allows(principal: "user:owner", replying: true))
    }

    @MainActor
    func testFirestoreDecodesChannelPostAndDiscussionMembership() throws {
        let common: [String: Any] = ["seq": 1, "author": ["kind": "user", "uid": "owner"],
            "kind": "text", "text": "Post text", "changeSeq": 1, "changeId": "change_one"]
        let post = try TeamMessagingModel.decodeMessage(documentID: "post_one",
            data: common.merging(["channelPost": true, "postStats": ["replies": 2, "likes": 1]]) { _, next in next })
        let reply = try TeamMessagingModel.decodeMessage(documentID: "reply_one",
            data: common.merging(["postId": "post_one", "replyTo": "post_one"]) { _, next in next })
        XCTAssertEqual(post.discussionRoot, "post_one")
        XCTAssertEqual(post.postStats?.replies, 2)
        XCTAssertEqual(reply.discussionRoot, post.id)
        XCTAssertNil(try TeamMessagingModel.decodeMessage(documentID: "chat_one", data: common).discussionRoot)
    }

    // MARK: Words

    func testTaskLabelsCoverOnlyExecutionTwoStatesAndExistInBothLanguages() throws {
        let states: [String: String] = [
            "queued": "teams_run_queued", "running": "teams_run_processing", "completed": "chat_status_completed", "failed": "chat_status_failed",
            "expired": "teams_run_expired", "interrupted": "teams_run_interrupted", "authorization_required": "teams_run_authorization_required", "revoked": "teams_run_revoked",
            "waiting": "teams_task_waiting", "cancelled": "teams_task_cancelled", "needs_reconciliation": "teams_task_needs_checking", "declined": "teams_task_declined",
            "awaiting_approval": "teams_task_waiting_approval",
        ]
        for (state, key) in states { XCTAssertEqual(TeamsBotText.stateKey(state), key, state) }
        for retired in ["pending", "claimed", "recovery", "recovered", "missed"] { XCTAssertEqual(TeamsBotText.stateKey(retired), "chat_status_unknown") }
        XCTAssertEqual(Set(TeamsBotText.allKeys), Set(states.values).union(["chat_status_unknown"]))
        let catalogue = try Catalogue.load()
        // The card looks up the cancelling and approval labels and the two needs-checking lines at run time (`TeamsText.localized`), so
        // only this test sees a missing text.
        let more = ["teams_task_cancelling", "teams_task_cancel", "teams_task_waiting_you %@", "teams_task_waiting_member %@ %@",
                    "teams_task_waiting_approval", "teams_task_needs_checking_maintainer", "teams_task_needs_checking_hint"]
        for key in TeamsBotText.allKeys + TeamsBotText.allDetailKeys + more {
            XCTAssertFalse((catalogue.value(key, "en") ?? "").isEmpty, "\(key) has no English text")
            XCTAssertFalse((catalogue.value(key, "zh-Hans") ?? "").isEmpty, "\(key) has no Chinese text")
        }
    }

    /// docs/TEAMS-UI-POLISH.md U4, row by row: the label, the detail, the glyph and the tone of every state of a Bot request.
    func testRunStatesAreTheTableOfTheSpec() {
        typealias Row = (state: String, label: String, detail: String?, symbol: String, tone: TeamsBotText.RunState.Tone, active: Bool)
        let table: [Row] = [
            ("queued", "teams_run_queued", "teams_run_queued_detail", "clock", .muted, true),
            ("running", "teams_run_processing", "teams_run_processing_detail", "ellipsis.circle", .muted, true),
            ("completed", "chat_status_completed", nil, "checkmark.circle.fill", .ok, false),
            ("failed", "chat_status_failed", "teams_run_failed_detail", "exclamationmark.triangle.fill", .danger, false),
            ("expired", "teams_run_expired", "teams_run_expired_detail", "clock.badge.xmark", .muted, false),
            ("interrupted", "teams_run_interrupted", "teams_run_interrupted_detail", "pause.circle", .muted, false),
            ("authorization_required", "teams_run_authorization_required", "teams_run_authorization_required_detail", "lock.circle", .muted, true),
            ("revoked", "teams_run_revoked", "teams_run_revoked_detail", "nosign", .muted, false),
            // Teams M2/M3: the card writes the lines of these three itself (who is waited for, why the outcome is unknown).
            ("waiting", "teams_task_waiting", nil, "ellipsis.bubble", .muted, true),
            ("cancelled", "teams_task_cancelled", nil, "xmark.circle", .muted, false),
            ("needs_reconciliation", "teams_task_needs_checking", nil, "questionmark.circle", .muted, true),
            // Bot v3 B6: the Bot's reply is made and its maintainer reads it first; the word is the one of an approval, the sentence says who reads.
            ("awaiting_approval", "teams_task_waiting_approval", "teams_run_awaiting_approval_detail", "clock", .muted, true),
            ("anything else", "chat_status_unknown", nil, "questionmark.circle", .muted, false),
        ]
        for row in table {
            let run = TeamsBotText.runState(row.state)
            XCTAssertEqual(run.labelKey, row.label, row.state)
            XCTAssertEqual(run.detailKey, row.detail, row.state)
            XCTAssertEqual(run.symbol, row.symbol, row.state)
            XCTAssertEqual(run.tone, row.tone, row.state)
            XCTAssertEqual(run.active, row.active, row.state)
        }
        // Only a task that is going on spins, and only Completed and Failed are not muted.
        XCTAssertEqual(table.filter { TeamsBotText.runState($0.state).spins }.map(\.state), ["running"])
        XCTAssertEqual(table.filter { TeamsBotText.runState($0.state).tone != .muted }.map(\.state), ["completed", "failed"])
        XCTAssertEqual(Set(table.compactMap(\.detail)), Set(TeamsBotText.allDetailKeys))
    }

    /// Every key the polish pass reads (docs/TEAMS-UI-POLISH.md Appendix A) has a real text in all five languages. A key with a value
    /// in it is looked up by its signature, as the compiler writes it (`%@`, `%lld`).
    func testTheKeysOfThePolishPassExistInAllFiveLanguages() throws {
        let catalogue = try Catalogue.load()
        let keys = [
            // Own message, Bot tag, labels, section state
            "teams_you", "teams_bot_tag", "teams_conversation_menu", "teams_team_menu", "teams_team_details", "teams_other_unread",
            "teams_section_expand", "teams_section_collapse", "teams_section_expanded", "teams_section_collapsed", "teams_reconnect",
            "teams_group_bot_chats", "remote_bots",
            // Confirmations
            "teams_confirm_leave_title %@", "teams_confirm_leave_body", "teams_confirm_leave_button",
            "teams_confirm_delete_title %@", "teams_confirm_delete_body", "teams_confirm_delete_button",
            "teams_confirm_remove_title %@", "teams_confirm_remove_body", "teams_confirm_remove_button",
            "teams_confirm_promote_title %@", "teams_confirm_promote_body", "teams_confirm_promote_button",
            "teams_confirm_demote_title %@", "teams_confirm_demote_body", "teams_confirm_demote_button",
            "teams_confirm_revoke_title", "teams_confirm_revoke_body", "teams_confirm_revoke_button",
            "teams_bot_stop_title %@", "teams_bot_stop_detail", "friends_share_bot_stop",
            "friends_link_reset_title", "friends_link_reset_body", "friends_link_off_title", "friends_link_off_body",
            "remote_forget_title", "remote_forget_help", "remote_forget_confirm", "common_cancel",
            // Run card and usage
            "teams_run_refresh", "teams_usage_tokens_total %@", "teams_usage_tokens %lld %lld", "teams_usage_missing", "teams_usage_partial",
            "teams_usage_cost_unknown", "teams_usage_currency_unknown", "apps_version %lld",
            // Empty states
            "teams_empty_title", "teams_empty", "teams_empty_thread_hint", "teams_preview_none", "friends_blocked_empty_title",
            "friends_blocked_empty_body", "mobile_bots_none_title", "mobile_bots_none_hint", "mobile_bots_none_check_again",
            "teams_bots_none", "teams_bots_share_hint", "friends_bots_none", "friends_bots_share_hint",
        ]
        for key in keys {
            for language in ["en", "zh-Hans", "zh-Hant", "ja", "ko"] {
                XCTAssertFalse((catalogue.value(key, language) ?? "").isEmpty, "\(key) has no \(language) text")
            }
        }
    }

    /// The fixed word sets the vector tests use are the catalogue's words, so a vector row that passes also
    /// reads right on screen.
    func testListVocabularyIsTheCatalogue() throws {
        let catalogue = try Catalogue.load()
        let words: [(key: String, en: String, zh: String)] = [
            ("teams_conversation_channel", TeamsListStrings.en.channel, TeamsListStrings.zh.channel),
            ("teams_label_direct", TeamsListStrings.en.directMessage, TeamsListStrings.zh.directMessage),
            ("teams_conversation_group", TeamsListStrings.en.group, TeamsListStrings.zh.group),
            ("teams_member", TeamsListStrings.en.member, TeamsListStrings.zh.member),
            ("teams_preview_you", TeamsListStrings.en.you, TeamsListStrings.zh.you),
            ("teams_preview_none", TeamsListStrings.en.noMessages, TeamsListStrings.zh.noMessages),
            ("teams_message_recalled", TeamsListStrings.en.recalled, TeamsListStrings.zh.recalled),
            ("teams_preview_non_text", TeamsListStrings.en.nonText, TeamsListStrings.zh.nonText),
            ("teams_bot_tag", TeamsListStrings.en.bot, TeamsListStrings.zh.bot),
        ]
        for word in words {
            XCTAssertEqual(catalogue.value(word.key, "en"), word.en, word.key)
            XCTAssertEqual(catalogue.value(word.key, "zh-Hans"), word.zh, word.key)
        }
        XCTAssertEqual(TeamsListStrings.en.bot, "Bot")
        XCTAssertEqual(TeamsListStrings.zh.bot, "Bot", "The Bot is called Bot in both languages")
        XCTAssertTrue(TeamsListStrings.isChinese(languageTag: "zh-Hans"))
        XCTAssertTrue(TeamsListStrings.isChinese(languageTag: "zh-Hant-TW"))
        XCTAssertFalse(TeamsListStrings.isChinese(languageTag: "en"))
    }

    // MARK: Memory

    func testTheSelectedTeamAndCollapsedSectionsAreKeptPerAccountAndTeam() {
        let suite = "teams-preferences-" + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = TeamsPreferences(defaults: defaults)
        XCTAssertNil(preferences.selectedTeam(uid: "alice"))
        preferences.setSelectedTeam("team-1", uid: "alice")
        XCTAssertEqual(preferences.selectedTeam(uid: "alice"), "team-1")
        XCTAssertNil(preferences.selectedTeam(uid: "bob"), "Another account starts with nothing chosen")
        XCTAssertEqual(defaults.string(forKey: "teams.selected.alice"), "team-1", "The key is shared with Android's")
        preferences.setSelectedTeam("", uid: "alice")
        XCTAssertNil(preferences.selectedTeam(uid: "alice"), "An empty choice is no choice")

        XCTAssertTrue(preferences.collapsed(uid: "alice", teamID: "team-1").isEmpty)
        preferences.setCollapsed([.direct, .channels], uid: "alice", teamID: "team-1")
        XCTAssertEqual(preferences.collapsed(uid: "alice", teamID: "team-1"), [.channels, .direct])
        XCTAssertEqual(defaults.stringArray(forKey: "teams.collapsed.alice.team-1"), ["channels", "direct"])
        XCTAssertTrue(preferences.collapsed(uid: "alice", teamID: "team-2").isEmpty)
        XCTAssertTrue(preferences.collapsed(uid: "bob", teamID: "team-1").isEmpty)
        defaults.set(["bots", "nonsense"], forKey: "teams.collapsed.alice.team-3")
        XCTAssertEqual(preferences.collapsed(uid: "alice", teamID: "team-3"), [.bots], "Values that are not sections are ignored")
        preferences.setCollapsed([], uid: "alice", teamID: "team-1")
        XCTAssertNil(defaults.object(forKey: "teams.collapsed.alice.team-1"), "Expanding everything forgets the entry")
        XCTAssertEqual(TeamsSection.allCases.map(\.rawValue), ["channels", "direct", "bots"])
    }

    // MARK: Roles

    func testRolesDecideWhatTheTeamDetailsOffer() {
        func manage(_ viewer: String, _ member: String, me: String = "me", other: String = "them") -> Bool {
            TeamRoles.canManage(viewerRole: viewer, viewerUID: me, memberUID: other, memberRole: member)
        }
        XCTAssertTrue(manage("owner", "admin"))
        XCTAssertTrue(manage("owner", "member"))
        XCTAssertFalse(manage("owner", "owner"), "Nobody manages an owner")
        XCTAssertFalse(manage("owner", "member", other: "me"), "Nobody manages themselves here")
        XCTAssertTrue(manage("admin", "member"))
        XCTAssertFalse(manage("admin", "admin"))
        XCTAssertFalse(manage("admin", "owner"))
        XCTAssertFalse(manage("member", "member"))
        XCTAssertFalse(manage("member", "admin"))

        XCTAssertTrue(TeamRoles.canInvite(role: "owner"))
        XCTAssertTrue(TeamRoles.canInvite(role: "admin"))
        XCTAssertFalse(TeamRoles.canInvite(role: "member"), "Plain members have no Invites tab")
        XCTAssertTrue(TeamRoles.canRevoke(viewerRole: "owner", inviteRole: "admin"))
        XCTAssertTrue(TeamRoles.canRevoke(viewerRole: "admin", inviteRole: "member"))
        XCTAssertFalse(TeamRoles.canRevoke(viewerRole: "admin", inviteRole: "admin"), "Only an owner revokes an invitation for admins")
    }

    func testTeamListAndDetailDecodeStrictly() throws {
        let raw = """
        {"team":{"id":"team_0001","name":"Core","memberCount":2,"role":"owner","generation":3},
         "members":[{"uid":"alice","displayName":"Alice","role":"owner","generation":1},{"uid":"bob","displayName":"Bob","role":"member","generation":2}],
         "invites":[{"id":"invite_1","role":"member","expiresAt":"2026-11-05T10:00:00.000Z","uses":0,"maxUses":5,"revoked":false}]}
        """
        let detail = try JSONDecoder().decode(TeamDetail.self, from: Data(raw.utf8))
        XCTAssertEqual(detail.team.generation, 3)
        XCTAssertEqual(detail.members.map(\.uid), ["alice", "bob"])
        XCTAssertEqual(detail.invites.first?.maxUses, 5)
        XCTAssertEqual(TeamsStreamLogic.parseInstant(detail.invites.first?.expiresAt), 1_793_872_800_000, "The invitation expiry is an instant")
        let noGeneration = raw.replacingOccurrences(of: ",\"generation\":3", with: "")
        XCTAssertThrowsError(try JSONDecoder().decode(TeamDetail.self, from: Data(noGeneration.utf8)), "A team without its generation is invalid data")
    }
}

@MainActor
final class ChannelApplicationPaginationTests: XCTestCase {
    private func page(_ ids: [String], next: String? = nil, expiry: Double? = nil) throws -> ChannelSettingsResult {
        var fields: [String: Any] = ["applications": ids.map { ["id": $0] }]
        fields["nextCursor"] = next
        fields["nextRefreshAt"] = expiry
        return try JSONDecoder().decode(ChannelSettingsResult.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    func testRefreshRevalidatesAllOpenedPagesIncludingEmptyPages() async throws {
        let list = ChannelApplicationList()
        let first = try page(["withdrawn"], next: "b", expiry: 500)
        let second = try page([], next: "c")
        let third = try page(["old"], next: "d", expiry: 300)
        try await list.load(isCurrent: { true }) { _ in first }
        try await list.load(after: "b", isCurrent: { true }) { _ in second }
        try await list.load(after: "c", isCurrent: { true }) { _ in third }
        XCTAssertEqual(list.pageCount, 3)
        XCTAssertEqual(list.nextRefreshAt, 300)

        var cursors: [String?] = []
        try await list.load(isCurrent: { true }) { after in
            cursors.append(after)
            if after == nil { return try self.page([], next: "new-b") }
            if after == "new-b" { return try self.page(["approved"], next: "new-c", expiry: 900) }
            return try self.page(["approved", "pending"], next: "more", expiry: 650)
        }
        XCTAssertEqual(cursors, [nil, "new-b", "new-c"])
        XCTAssertEqual(list.rows.map(\.id), ["approved", "pending"])
        XCTAssertEqual(list.nextCursor, "more")
        XCTAssertEqual(list.nextRefreshAt, 650)

        try await list.load(isCurrent: { true }) { _ in try self.page(["remaining"]) }
        XCTAssertEqual(list.pageCount, 1)
        XCTAssertNil(list.nextCursor)
        XCTAssertNil(list.nextRefreshAt)
        XCTAssertEqual(list.rows.map(\.id), ["remaining"])
    }

    func testRefreshWaitsForPageAdvanceThenUsesItsNewDepth() async throws {
        let list = ChannelApplicationList()
        try await list.load(isCurrent: { true }) { _ in try self.page(["initial"], next: "more") }
        let started = expectation(description: "older page is pending")
        let refreshing = expectation(description: "refresh joined the pending read")
        var resume: CheckedContinuation<Void, Never>?
        var cursors: [String?] = []
        let read: @MainActor (String?) async throws -> ChannelSettingsResult = { after in
            cursors.append(after)
            if cursors.count == 1 {
                await withCheckedContinuation { resume = $0; started.fulfill() }
                return try self.page(["old"])
            }
            return after == nil ? try self.page(["current"], next: "new-more") : try self.page(["new"])
        }
        let more = Task { try await list.load(after: "more", isCurrent: { true }, read: read) }
        await fulfillment(of: [started], timeout: 2)
        let refresh = Task { refreshing.fulfill(); try await list.load(isCurrent: { true }, read: read) }
        await fulfillment(of: [refreshing], timeout: 2)
        XCTAssertEqual(cursors, ["more"])
        resume?.resume()
        try await more.value
        try await refresh.value
        XCTAssertEqual(cursors, ["more", nil, "new-more"])
        XCTAssertEqual(list.rows.map(\.id), ["current", "new"])
    }

    func testResetIgnoresLatePagesAndRevocationClearsPreviouslyVisibleRows() async throws {
        let list = ChannelApplicationList()
        let started = expectation(description: "old scope is pending")
        var resume: CheckedContinuation<Void, Never>?
        let old = Task {
            try await list.load(isCurrent: { true }) { _ in
                await withCheckedContinuation { resume = $0; started.fulfill() }
                return try self.page(["stale"])
            }
        }
        await fulfillment(of: [started], timeout: 2)
        list.reset()
        try await list.load(isCurrent: { true }) { _ in try self.page(["current"]) }
        resume?.resume()
        do { try await old.value; XCTFail("retired scope should be cancelled") }
        catch is CancellationError {}
        XCTAssertEqual(list.rows.map(\.id), ["current"])
        do {
            try await list.load(isCurrent: { true }) { _ in throw TeamMessageFailure(code: "CHANNEL_ADMIN_REQUIRED") }
            XCTFail("revoked duty should fail")
        } catch is TeamMessageFailure {}
        XCTAssertTrue(list.rows.isEmpty)
        XCTAssertFalse(list.loading)
    }
}

/// `Resources/Localizable.xcstrings`, found by walking up from the test file (the repository and the macOS
/// runner's scratch package both have it).
struct Catalogue {
    let strings: [String: Any]

    static func load(file: String = #filePath) throws -> Catalogue {
        var directory = URL(fileURLWithPath: file).deletingLastPathComponent()
        for _ in 0..<10 {
            let candidate = directory.appendingPathComponent("Resources/Localizable.xcstrings")
            if FileManager.default.fileExists(atPath: candidate.path) {
                let object = try JSONSerialization.jsonObject(with: Data(contentsOf: candidate)) as? [String: Any]
                return Catalogue(strings: try XCTUnwrap(object?["strings"] as? [String: Any]))
            }
            let parent = directory.deletingLastPathComponent()
            if parent.path == directory.path { break }
            directory = parent
        }
        throw XCTSkip("Resources/Localizable.xcstrings is not above \(file)")
    }

    /// The text of a key in a language, `nil` when it has none.
    func value(_ key: String, _ language: String) -> String? {
        let entry = strings[key] as? [String: Any]
        let localizations = entry?["localizations"] as? [String: Any]
        let unit = (localizations?[language] as? [String: Any])?["stringUnit"] as? [String: Any]
        return unit?["value"] as? String
    }
}

final class TeamConversationDirectoryTests: XCTestCase {
    private func row(_ index: Int, generation: Int = 1) -> TeamMessageConversation {
        TeamMessageConversation(id: String(format: "chat_%04d", index), kind: "channel", title: "Channel \(index)",
                                participants: ["user:me"], lastSeq: 0, lastChangeSeq: 0, lastReadSeq: 0,
                                channelMemberGenerations: ["user:me": generation])
    }

    private func page(_ rows: [TeamMessageConversation], cached: Bool = false) -> TeamConversationDirectory.Page {
        .init(rows: rows, documentIDs: rows.map(\.id), cached: cached)
    }

    func testBoundedWindowsSupportEmptyChannelsActivityAndOffPageSelection() {
        var directory = TeamConversationDirectory()
        let all = (1...600).map { row($0) }
        XCTAssertEqual(TeamConversationDirectory.limit, 50)
        _ = directory.receive(page(Array(all.prefix(50))), for: .ids(0))
        XCTAssertTrue(directory.needsRecent)
        XCTAssertFalse(directory.fromServer)
        XCTAssertEqual(directory.nextCursor, all[49].id)
        XCTAssertEqual(directory.rows(previous: [], selected: "", uid: "me").count, 50)
        var promoted = all[598]
        promoted.lastSeq = 10
        _ = directory.receive(page([promoted, all[2]]), for: .recent)
        _ = directory.receive(page([all[599]]), for: .exact(all[599].id))
        let first = directory.rows(previous: [], selected: all[599].id, uid: "me")
        XCTAssertTrue(directory.fromServer)
        XCTAssertEqual(first.count, 52)
        XCTAssertTrue(first.contains(promoted))
        XCTAssertTrue(first.contains(all[0]))
        XCTAssertTrue(first.contains(all[599]))
        for index in 1...12 {
            XCTAssertEqual(directory.nextCursor, all[index * 50 - 1].id)
            _ = directory.receive(page(Array(all.dropFirst(index * 50).prefix(50))), for: .ids(index))
        }
        let result = directory.rows(previous: first, selected: all[599].id, uid: "me")
        XCTAssertTrue(directory.complete)
        XCTAssertEqual(Set(result.map(\.id)), Set(all.map(\.id)))
        XCTAssertEqual(result.count, 600)
        XCTAssertTrue(result.contains(promoted))
    }

    func testPageEvictionAndCachedMissCannotRevokeAnOpenChatButServerMissCan() {
        var directory = TeamConversationDirectory()
        let selected = row(600)
        _ = directory.receive(page((1...50).map { row($0) }), for: .ids(0))
        _ = directory.receive(page([selected]), for: .recent)
        let before = directory.rows(previous: [], selected: selected.id, uid: "me")
        _ = directory.receive(page([]), for: .recent)
        _ = directory.receive(page([], cached: true), for: .exact(selected.id))
        XCTAssertFalse(directory.resolved(selected.id))
        XCTAssertTrue(directory.rows(previous: before, selected: selected.id, uid: "me").contains(selected))
        _ = directory.receive(page([selected]), for: .exact(selected.id))
        XCTAssertFalse(directory.denied(selected.id))
        _ = directory.receive(page([selected]), for: .recent)
        _ = directory.receive(page([]), for: .exact(selected.id))
        XCTAssertTrue(directory.denied(selected.id))
        XCTAssertFalse(directory.rows(previous: before, selected: selected.id, uid: "me").contains(selected))
        var old = selected
        old.lastReadSeq = 25
        let rejoined = row(600, generation: 2)
        _ = directory.receive(page([rejoined]), for: .exact(selected.id))
        XCTAssertTrue(directory.rows(previous: [old], selected: selected.id, uid: "me").contains(rejoined))
    }

    func testChangedAnchorRetiresLaterPagesAndMissingActivityIndexKeepsIdPaging() {
        var directory = TeamConversationDirectory()
        directory.recentAvailable = false
        _ = directory.receive(page((1...50).map { row($0) }), for: .ids(0))
        XCTAssertTrue(directory.fromServer)
        XCTAssertFalse(directory.needsRecent)
        _ = directory.receive(page((51...100).map { row($0) }), for: .ids(1))
        _ = directory.receive(page([row(101)]), for: .ids(2))
        XCTAssertTrue(directory.complete)
        let retired = directory.receive(page((0...49).map { row($0) }), for: .ids(0))
        XCTAssertEqual(Set(retired), [.ids(1), .ids(2)])
        XCTAssertFalse(directory.complete)
        XCTAssertEqual(directory.nextCursor, row(49).id)
        let cached = directory.receive(page([row(50)], cached: true), for: .ids(1))
        XCTAssertTrue(cached.isEmpty)
        XCTAssertFalse(directory.complete)
    }
}
