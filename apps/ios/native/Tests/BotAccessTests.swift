import Foundation
import XCTest
@testable import LingxiCode

final class BotAccessTests: XCTestCase {
    func testLegacyProfilesAndGrantRoundTrip() throws {
        let profile = PersonalBotProfile()
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()
        XCTAssertNil(try decoder.decode(PersonalBotProfile.self, from: encoder.encode(profile)).botAccess)
        XCTAssertTrue(BotAccess().sandbox)
        var damaged = try XCTUnwrap(JSONSerialization.jsonObject(with: encoder.encode(profile)) as? [String: Any])
        damaged["botAccess"] = NSNull()
        XCTAssertThrowsError(try decoder.decode(PersonalBotProfile.self, from: JSONSerialization.data(withJSONObject: damaged)))
        let data = BotDatasetGrant(id: "data", write: true, reportReview: true)
        var changed = profile
        changed.botAccess = BotAccess(domains: ["example.org", "*.docs.example.org"],
            localApps: [BotAppGrant(id: "notes:local.1", revision: 7)], datasets: [data], account: "alice")
        let restored = try decoder.decode(PersonalBotProfile.self, from: encoder.encode(changed))
        XCTAssertEqual(restored, changed)
        let access = try XCTUnwrap(restored.botAccess)
        XCTAssertTrue(access.valid)
        XCTAssertEqual(access.dataset("data", uid: "alice"), data)
        XCTAssertNil(access.dataset("data", uid: "bob"))
        XCTAssertNil(access.dataset("data", uid: nil))
        XCTAssertNil(BotAccess().dataset("data", uid: "alice"))
    }

    func testRepositoryIsolatesSameNameBotsAndAdvancesRevisionOnRevoke() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: url) }
        let scope = BotAccess(localApps: [.init(id: "app:notes", revision: 4)],
                              datasets: [.init(id: "notes", write: true)], account: "alice")
        let repo = ProjectRepository(projectsRoot: url)
        let first = try repo.createPersonalBot(name: "Review", profile: PersonalBotProfile(botAccess: scope)).record
        let peer = try repo.createPersonalBot(name: "Review", profile: PersonalBotProfile()).record
        XCTAssertNil(try repo.project(projectId: peer.id).record.personalBot?.botAccess)
        XCTAssertEqual(try repo.project(projectId: first.id).record.personalBot?.botAccess, scope)
        _ = try repo.updatePersonalBot(expected: first, name: first.name, profile: PersonalBotProfile())
        let after = try XCTUnwrap(repo.project(projectId: first.id).record.personalBot)
        XCTAssertNil(after.botAccess)
        XCTAssertEqual(after.revision, 2)
    }

    func testInvalidScopeFailsClosed() {
        for bad in ["*", ".site", "http://site", "site:443", "a.*.b", "../a", "*.bad..com", "-example", String(repeating: "a", count: 64)] {
            XCTAssertFalse(BotAccess.validDomain(bad), bad)
        }
        XCTAssertFalse(BotAccess(domains: ["a", "a"]).valid)
        XCTAssertFalse(BotAccess(domains: (0..<65).map { "site\($0).example" }).valid)
        XCTAssertFalse(BotAccess(localApps: [.init(id: "notes", revision: 0)]).valid)
        XCTAssertFalse(BotAccess(localApps: [.init(id: "notes", revision: 1), .init(id: "notes", revision: 2)]).valid)
        XCTAssertFalse(BotAccess(datasets: [.init(id: "x", reportReview: true)], account: "alice").valid)
    }

    func testTableGrantCannotRaiseCurrentServerAccess() {
        let read = BotDatasetGrant(id: "table")
        let edit = BotDatasetGrant(id: "table", write: true)
        let report = BotDatasetGrant(id: "table", write: true, reportReview: true)
        XCTAssertTrue(read.permits("query", access: "live", mode: "live"))
        XCTAssertFalse(read.permits("patch", access: "edit", mode: "stored"))
        XCTAssertTrue(edit.permits("put", access: "edit", mode: "stored"))
        XCTAssertFalse(edit.permits("openReportReview", access: "edit", mode: "stored"))
        XCTAssertTrue(report.permits("openReportReview", access: "edit", mode: "stored"))
        XCTAssertFalse(report.permits("patch", access: "edit", mode: "live"))
        XCTAssertFalse(report.permits("patch", access: "live", mode: "stored"))
        XCTAssertFalse(report.permits("delete", access: "edit", mode: "stored"))
    }

    @MainActor func testCommandPinsSchemaAndRecordAndRejectsUnexpectedFields() throws {
        var args: [String: Any] = ["partition": "main", "record": "r1", "expectedRevision": 7, "changes": ["x": 4]]
        let schema = ["schemaVersion": 12]
        let command = try BotDatasets.command("patch", args: args, description: schema)
        XCTAssertEqual(command["schemaVersion"] as? Int, 12)
        XCTAssertEqual(command["expectedRevision"] as? Int, 7)
        args["via"] = "unapproved"
        XCTAssertThrowsError(try BotDatasets.command("patch", args: args, description: schema))
        args["via"] = nil
        args["expectedRevision"] = 1.5
        XCTAssertThrowsError(try BotDatasets.command("patch", args: args, description: schema))
        let live = try BotDatasets.command("query", args: ["query": [:]], description: ["mode": "live"])
        XCTAssertEqual(live["action"] as? String, "queryLive")
    }

    @MainActor func testWorkspaceOnlyRestoresForOriginalOwnerSessionAndGrant() async throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let owner = BotFolder.owner(uid: "alice", bot: "bot", createdAt: .distantPast)
        let item = BotFolder(id: "one", owner: owner, name: "Work", writable: true, bookmark: Data([1]))
        let chat = BotChatFolder(item)
        let session = UUID().uuidString
        try chat.bind(session, defaults: defaults)
        XCTAssertThrowsError(try chat.bind(session, defaults: defaults))
        XCTAssertThrowsError(try chat.bind("bad", defaults: defaults))
        let saved = try await BotChatFolder.resolve(session.lowercased(), owner: owner, defaults: defaults) { [item] }
        XCTAssertEqual(saved, item)
        var replacement = item
        replacement.token = UUID()
        let reissued = try await BotChatFolder.resolve(session, owner: owner, defaults: defaults) { [replacement] }
        XCTAssertNil(reissued)
        let other = try await BotChatFolder.resolve(UUID().uuidString, owner: owner, defaults: defaults) { [item] }
        XCTAssertNil(other)
        let wrongOwner = try await BotChatFolder.resolve(session, owner: "another", defaults: defaults) { [item] }
        XCTAssertNil(wrongOwner)
    }

    @MainActor func testNativeReviewCannotBeReplacedReplayedOrLeftOnCancel() async throws {
        let host = BotResourceHost()
        let task = Task { try await host.confirm("first") }
        for _ in 0..<100 where host.review == nil { await Task.yield() }
        let first = try XCTUnwrap(host.review)
        do { try await host.confirm("replacement"); XCTFail() } catch {}
        host.respond(UUID(), approved: true)
        XCTAssertEqual(host.review?.id, first.id)
        task.cancel()
        do { try await task.value; XCTFail() } catch {}
        XCTAssertNil(host.review)
    }
}
