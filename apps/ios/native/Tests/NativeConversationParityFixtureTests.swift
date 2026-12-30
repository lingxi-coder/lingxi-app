import Foundation
import XCTest
@testable import LingxiCode
#if canImport(harness_runtimeFFI)
import harness_runtimeFFI
#endif

/// Shared projection snapshots and real permission reducer inputs, without engine startup.
@MainActor
final class NativeConversationParityFixtureTests: XCTestCase {
    private func scenarios() throws -> [[String: Any]] {
        let repositoryRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // native
            .deletingLastPathComponent() // ios
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent() // repository root
        let file = repositoryRoot.appendingPathComponent("packages/bridge-client/fixtures/native-conversation-parity.json")
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        XCTAssertEqual(fixture["version"] as? Int, 1)
        return try XCTUnwrap(fixture["scenarios"] as? [[String: Any]])
    }

    func testSharedToolSnapshotsPreserveGroupingStatusesAndActiveSelection() throws {
        for scenario in try scenarios() {
            let events = try XCTUnwrap(scenario["events"] as? [[String: Any]])
            let groups = try events.map { event -> ConversationTimelineGroup in
                let id = try XCTUnwrap(event["id"] as? String)
                if event["kind"] as? String == "reasoning" {
                    return ConversationTimelineGroup(id: id, runID: "fixture-run", rows: [
                        .reasoning(runID: "fixture-run", activityID: id, text: event["text"] as! String)
                    ], status: .completed)
                }
                let status: ConversationToolStatus
                switch event["status"] as? String {
                case "running": status = .running
                case "completed": status = .completed
                case "failed": status = .failed
                case "cancelled": status = .cancelled
                default: throw NSError(domain: "Unknown fixture status", code: 1)
                }
                return ConversationTimelineGroup(id: id, runID: "fixture-run", rows: [
                    .tool(runID: "fixture-run", trace: ConversationToolTrace(id: id, tool: event["name"] as! String, status: status))
                ], status: status == .running ? .running : .completed)
            }
            let projected = ConversationDesktopTimeline.groups(groups)
            let expected = try XCTUnwrap(scenario["expected_groups"] as? [[String: Any]])
            let tools = projected.flatMap(\.rows).compactMap { row -> ConversationToolTrace? in
                if case let .tool(_, trace) = row { return trace }; return nil
            }
            XCTAssertEqual(tools.map(\.id), expected.flatMap { $0["ids"] as? [String] ?? [] })
            XCTAssertEqual(tools.map { String(describing: $0.status) }, expected.flatMap { $0["statuses"] as? [String] ?? [] })
            XCTAssertEqual(ConversationDesktopTimeline.activeTools(tools).map(\.id), expected.flatMap { $0["active_ids"] as? [String] ?? [] })

        }
    }

    #if canImport(harness_runtimeFFI)
    func testSharedPermissionRetainsCorrelatorAndSuppressedRule() throws {
        for scenario in try scenarios() {
            guard let row = scenario["permission"] as? [String: Any] else { continue }
            let pending = PendingPermission(request: PermissionRequest(
                requestId: UInt64(row["request_id"] as! Int),
                kind: .toolUseConfirm(toolName: row["tool"] as! String, toolInputJson: row["input_json"] as! String, defaultAllow: false),
                worker: nil, owner: nil, suppressAlwaysAllowRule: row["suppress_always_allow"] as! Bool))
            XCTAssertEqual(pending.requestId, UInt64(row["request_id"] as! Int))
            XCTAssertEqual(pending.suppressAlwaysAllowRule, row["suppress_always_allow"] as? Bool)
        }
    }
    #endif
}
