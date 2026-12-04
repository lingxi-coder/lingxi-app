import Foundation
import XCTest
@testable import LingxiCode

final class TeamChatScheduleTests: XCTestCase {
    func testTimeZoneIsCapturedOnlyForEligibleBotTargetsAndSurvivesOutboxReplay() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let targets = ["sharedbot_01"]
        for kind in ["bot_dm", "channel"] {
            XCTAssertEqual(TeamChatSchedule.submitTimeZone(kind: kind, targets: targets, zone: zone), zone.identifier)
            XCTAssertNil(TeamChatSchedule.submitTimeZone(kind: kind, targets: [], zone: zone))
        }
        for kind in ["group", "dm", "service"] {
            XCTAssertNil(TeamChatSchedule.submitTimeZone(kind: kind, targets: targets, zone: zone))
        }

        var intent = TeamMessageIntent(teamId: "team_0001", generation: 7, conversationId: "channel_0001", messageId: "message_0001",
                                       changeId: "change_0001", operation: "create", text: "Schedule it", replyTo: nil,
                                       targets: targets, channelGeneration: 2, timeZone: zone.identifier)
        let restored = try JSONDecoder().decode(TeamMessageIntent.self, from: JSONEncoder().encode(intent))
        XCTAssertEqual(restored, intent)
        XCTAssertEqual((restored.body["payload"] as? [String: Any])?["timeZone"] as? String, zone.identifier)
        XCTAssertNoThrow(try TeamExecutionContract.validate(restored.body))

        intent.timeZone = nil
        let preexisting = try JSONDecoder().decode(TeamMessageIntent.self, from: JSONEncoder().encode(intent))
        XCTAssertNil(preexisting.timeZone)
        XCTAssertNoThrow(try TeamExecutionContract.validate(preexisting.body))

        intent.timeZone = zone.identifier
        intent.waitId = "wait_0001"
        XCTAssertEqual(intent.body["action"] as? String, "answerWait")
        XCTAssertNil((intent.body["payload"] as? [String: Any])?["timeZone"])
    }

    @MainActor
    func testScheduleReceiptSurvivesFirestoreMessageProjection() throws {
        var data: [String: Any] = ["author": ["kind": "shared_bot", "sharedBotId": "sharedbot_01"],
                                   "kind": "text", "text": "Schedule created", "seq": 1, "changeSeq": 1, "changeId": "change_0001"]
        XCTAssertNil(try TeamMessagingModel.decodeMessage(documentID: "message_0001", data: data).chatScheduleId)
        data["chatScheduleId"] = "schedule_01"
        XCTAssertEqual(try TeamMessagingModel.decodeMessage(documentID: "message_0001", data: data).chatScheduleId, "schedule_01")
    }

    func testModeratorsCanPauseOrCancelAndOwnersCanAlsoEditOrResume() throws {
        func schedule(_ state: String, owner: Bool, moderator: Bool) throws -> TeamChatSchedule {
            let json = """
            {"id":"schedule_01","sharedBotId":"sharedbot_01","conversationId":"channel_0001","creatorUid":"owner",
             "title":"Report","prompt":"Send a report","cron":"0 9 * * *","timeZone":"America/Los_Angeles",
             "status":"\(state)","revision":1,"lastRun":{"scheduledFor":1796394000000,"state":"skipped","reason":"SCHEDULE_CATCHUP_EXPIRED"},
             "canManage":\(owner),"canDisable":\(moderator)}
            """
            return try JSONDecoder().decode(TeamChatSchedule.self, from: Data(json.utf8))
        }
        let active = try schedule("active", owner: false, moderator: true)
        XCTAssertTrue(active.canPause && active.canCancel)
        XCTAssertFalse(active.canEdit || active.canResume)
        XCTAssertEqual(active.lastRun?.scheduledFor, 1_796_394_000_000)
        XCTAssertEqual(active.lastRun?.state, "skipped")
        XCTAssertNil(active.lastRun?.resultText)
        let paused = try schedule("paused", owner: true, moderator: true)
        XCTAssertTrue(paused.canEdit && paused.canResume && paused.canCancel)
        XCTAssertFalse(paused.canPause)
        let cancelled = try schedule("cancelled", owner: false, moderator: false)
        XCTAssertFalse(cancelled.canCancel || cancelled.canPause || cancelled.canResume || cancelled.canEdit)

        var edit = TeamChatScheduleEdit(paused)
        XCTAssertTrue(edit.changes(from: paused).isEmpty)
        edit.title = " Updated title "
        let updates = edit.changes(from: paused)
        XCTAssertEqual(updates, ["title": "Updated title"])
        XCTAssertTrue(TeamChatScheduleEdit.valid(updates))
    }

    func testScheduleTransportRequiresRevisionAndRestrictsFieldsToUpdates() throws {
        func command(_ action: String, _ payload: [String: Any]) -> [String: Any] {
            ["schemaVersion": 1, "commandId": "command_01", "teamId": "team_0001", "generation": 7, "action": action, "payload": payload]
        }
        var scope: [String: Any] = ["conversationId": "channel_0001", "channelGeneration": 2]
        XCTAssertNoThrow(try TeamExecutionContract.validate(command("listChatSchedules", scope)))
        scope.merge(["scheduleId": "schedule_01", "expectedRevision": 1, "action": "pause"]) { _, new in new }
        XCTAssertNoThrow(try TeamExecutionContract.validate(command("changeChatSchedule", scope)))
        scope["timeZone"] = "America/Los_Angeles"
        XCTAssertThrowsError(try TeamExecutionContract.validate(command("changeChatSchedule", scope)))
        scope["action"] = "update"
        XCTAssertNoThrow(try TeamExecutionContract.validate(command("changeChatSchedule", scope)))
        scope["timeZone"] = "not a time zone"
        XCTAssertThrowsError(try TeamExecutionContract.validate(command("changeChatSchedule", scope)))
        scope["timeZone"] = nil
        XCTAssertThrowsError(try TeamExecutionContract.validate(command("changeChatSchedule", scope)))
        scope["action"] = "cancel"
        scope["expectedRevision"] = 0
        XCTAssertThrowsError(try TeamExecutionContract.validate(command("changeChatSchedule", scope)))
    }

    func testMissedRunRemainsVisibleAfterSubsequentSuccess() throws {
        let json = """
        {"id":"schedule_01","sharedBotId":"sharedbot_01","conversationId":"channel_0001","creatorUid":"owner",
         "title":"Report","prompt":"Send a report","cron":"0 9 * * *","timeZone":"America/Los_Angeles",
         "status":"active","revision":1,"canManage":true,"canDisable":true,
         "lastRun":{"scheduledFor":1796394000000,"state":"completed","resultText":"The report is ready."},
         "pendingRun":{"scheduledFor":1796480400000,"state":"offline","reason":"HOST_UNAVAILABLE"},
         "lastMissed":{"from":1796221200000,"through":1796307600000,"reason":"SCHEDULE_COALESCED"}}
        """
        let row = try JSONDecoder().decode(TeamChatSchedule.self, from: Data(json.utf8))
        XCTAssertEqual(row.lastRun?.state, "completed")
        XCTAssertEqual(row.lastRun?.resultText, "The report is ready.")
        XCTAssertEqual(row.pendingRun?.state, "offline")
        XCTAssertNotEqual(row.pendingRun?.scheduledFor, row.lastRun?.scheduledFor)
        XCTAssertEqual(row.lastMissed?.from, 1_796_221_200_000)
        XCTAssertEqual(row.lastMissed?.through, 1_796_307_600_000)
        XCTAssertEqual(row.lastMissed?.reason, "SCHEDULE_COALESCED")
    }

    func testHostUpgradeFailureSurvivesOutboxReplayAndKeepsItsOriginalCommand() throws {
        let intent = TeamMessageIntent(teamId: "team_0001", generation: 7, conversationId: "channel_0001", messageId: "message_0001",
                                       changeId: "change_0001", operation: "create", text: "Schedule it", replyTo: nil,
                                       targets: ["sharedbot_01"], leaseUntil: 10, attempted: true, timeZone: "America/Los_Angeles")
        var projection = TeamMessageProjection(version: 1, uid: "member", teamId: intent.teamId, generation: intent.generation, outbox: [intent])
        projection.recordSendFailure(intent.id, code: "CHAT_SCHEDULE_HOST_UNSUPPORTED", terminal: false)
        let saved = try JSONDecoder().decode(TeamMessageProjection.self, from: JSONEncoder().encode(projection))
        let pending = try XCTUnwrap(saved.outbox.first)
        XCTAssertNil(pending.error)
        XCTAssertNil(pending.leaseUntil)
        XCTAssertEqual(pending.retryableError, "CHAT_SCHEDULE_HOST_UNSUPPORTED")
        XCTAssertEqual(pending.retryableError.map(TeamsErrors.key), "teams_chat_schedule_reason_host_unsupported")
        XCTAssertEqual(pending.body["commandId"] as? String, intent.changeId)
        XCTAssertEqual(pending.messageId, intent.messageId)
        XCTAssertNoThrow(try TeamExecutionContract.validate(pending.body))
    }
}
