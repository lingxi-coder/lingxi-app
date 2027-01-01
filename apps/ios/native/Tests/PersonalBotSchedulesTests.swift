import XCTest
@testable import LingxiCode

@MainActor
final class PersonalBotSchedulesTests: XCTestCase {
    private func scope(_ id: String) -> CronScope {
        CronScope(scopeID: id, projectID: id, projectName: "Writer", projectCwd: "/local/\(id)",
                  guestWorkspacePath: "/workspace/\(id)", personalBotProjectID: id)
    }

    private func task(_ id: String, next: UInt64?) -> CronTaskRecord {
        CronTaskRecord(id: id, cron: "0 8 * * *", prompt: "Check", createdAtMs: 0,
                       recurring: true, nextFireMs: next, human: "Every morning")
    }

    func testReadsOnlySelectedBotsSchedulesUsingIDsAndOrdersByNextRun() async throws {
        let bot = scope("bot")
        var reads: [CronScope] = []
        let tasks = try await loadPersonalBotSchedules(projectID: "bot", scopes: [scope("other"), bot]) { owner in
            reads.append(owner)
            return [task("later", next: nil), task("second", next: 20), task("first", next: 10)]
        }
        XCTAssertEqual(reads, [bot])
        XCTAssertEqual(tasks.map(\.id), ["first", "second", "later"])
        let empty = try await loadPersonalBotSchedules(projectID: "bot", scopes: [bot]) { _ in [] }
        XCTAssertTrue(empty.isEmpty)
    }

    func testRemovedOrMismatchedBotNeverReadsGlobalOrAnotherProjectsStore() async {
        let bot = scope("bot")
        var removed = bot
        removed.personalBotProjectID = nil
        var other = bot
        other.personalBotProjectID = "other"
        for scopes in [[scope("global")], [bot, bot], [removed], [other]] {
            do {
                _ = try await loadPersonalBotSchedules(projectID: "bot", scopes: scopes) { _ in
                    XCTFail("Unexpected store access")
                    return []
                }
                XCTFail("Expected invalid owner")
            } catch {}
        }
    }

    func testAmbiguousOrEmptyTaskIDsCannotOpenAnEditor() async {
        for tasks in [[task("same", next: 1), task("same", next: 2)], [task(" ", next: nil)]] {
            do {
                _ = try await loadPersonalBotSchedules(projectID: "bot", scopes: [scope("bot")]) { _ in tasks }
                XCTFail("Invalid task identity")
            } catch {}
        }
    }
}
