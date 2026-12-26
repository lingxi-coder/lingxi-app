import XCTest
@testable import LingxiCode

@MainActor
final class LocalAppLogReadTests: XCTestCase {
    private func run(_ id: String, _ time: UInt64) -> UnifiedAppRun {
        UnifiedAppRun(appId: "app", runId: id, revision: 1, releaseDigest: "test",
                      phase: "running", services: [], error: nil, startedAtMs: time, updatedAtMs: time)
    }

    func testServingRunSkipsHistory() async throws {
        var calls = [String]()
        let text = try await localAppLogText(current: {
            calls.append("status")
            return run("active", 1)
        }, history: {
            XCTFail("An active run needs no history")
            return []
        }, read: { id in calls.append(id); return "ready" })
        XCTAssertEqual(text, "ready")
        XCTAssertEqual(calls, ["status", "active"])
    }

    func testUsesNewestRunWithStableTieAndReadsOnlyOneLog() async throws {
        var calls = [String]()
        let text = try await localAppLogText(current: { nil }, history: {
            calls.append("runs")
            return [run("latest", 2), run("same-time", 2), run("older", 1)]
        }, read: { id in calls.append(id); return id })
        XCTAssertEqual(text, "latest")
        XCTAssertEqual(calls, ["runs", "latest"])
    }

    func testNoRunClearsTextWithoutLogRequest() async throws {
        let text = try await localAppLogText(current: { nil }, history: { [] }, read: { _ in
            XCTFail("Unexpected log request")
            return "stale"
        })
        XCTAssertEqual(text, "")
    }
}
