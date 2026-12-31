import Foundation
import XCTest
@testable import LingxiCode

@MainActor
final class MobileTeamBotWindowTests: XCTestCase {
    func testRefusedOrAlreadyExpiredGrantNeverEnablesWork() async {
        let window = MobileTeamBotWindow<Int>()
        var ended = [Int]()
        var expired = 0
        XCTAssertFalse(window.begin(duration: .seconds(10), acquire: { _ in nil },
                                    end: { ended.append($0) }, expired: { expired += 1 }))
        XCTAssertFalse(window.isOpen)
        XCTAssertFalse(window.begin(duration: .seconds(10), acquire: { expire in expire(); return 1 },
                                    end: { ended.append($0) }, expired: { expired += 1 }))
        XCTAssertFalse(window.isOpen)
        XCTAssertEqual(ended, [1])
        XCTAssertEqual(expired, 1)
    }

    func testLateExpirationCannotCancelNextForegroundOrBackgroundSession() async {
        let window = MobileTeamBotWindow<Int>()
        var callbacks: [MobileTeamBotWindow<Int>.Expire] = []
        var ended = [Int]()
        var expired = 0
        for grant in 1...2 {
            XCTAssertTrue(window.begin(duration: .seconds(10), acquire: { expire in callbacks.append(expire); return grant },
                                       end: { ended.append($0) }, expired: { expired += 1 }))
        }
        callbacks[0]()
        XCTAssertEqual(ended, [1])
        XCTAssertTrue(window.isOpen)
        XCTAssertEqual(expired, 0)
        callbacks[1]()
        callbacks[1]()
        window.close()
        XCTAssertEqual(ended, [1, 2])
        XCTAssertFalse(window.isOpen)
        XCTAssertEqual(expired, 1)
    }

    func testLocalDeadlineReleasesGrantAndStopsWork() async {
        let window = MobileTeamBotWindow<Int>()
        let work = Task { try await Task.sleep(for: .seconds(10)) }
        defer { work.cancel() }
        var ended = [Int]()
        XCTAssertTrue(window.begin(duration: .zero, acquire: { _ in 7 },
                                   end: { ended.append($0) }, expired: { work.cancel() }))
        for _ in 0..<100 where !work.isCancelled { try? await Task.sleep(for: .milliseconds(1)) }
        XCTAssertTrue(work.isCancelled)
        XCTAssertFalse(window.isOpen)
        XCTAssertEqual(ended, [7])
    }

    func testProcessingWakeRejectsOverlapAndPropagatesSystemCancellation() async {
        let window = MobileTeamBotWindow<Task<Void, Never>>()
        var starts = 0
        var stops = 0
        var cancelled = false
        let handler = Task {
            await window.process(duration: .seconds(10), stopped: { stops += 1 }) {
                starts += 1
                do { try await Task.sleep(for: .seconds(10)) }
                catch { cancelled = Task.isCancelled }
            }
        }
        for _ in 0..<500 where starts == 0 { try? await Task.sleep(for: .milliseconds(1)) }
        guard starts == 1 else { handler.cancel(); return XCTFail("Processing did not begin") }
        await window.process(duration: .seconds(10), stopped: { stops += 1 }) { starts += 1 }
        XCTAssertEqual(starts, 1)
        handler.cancel()
        await handler.value
        XCTAssertTrue(cancelled)
        XCTAssertFalse(window.isOpen)
        XCTAssertEqual(stops, 1)
    }

    func testDelayedCompletionCannotStopReplacementAfterAccountOrEngineChange() async {
        let window = MobileTeamBotWindow<Task<Void, Never>>()
        var suspended: CheckedContinuation<Void, Never>?
        var stops = [Int]()
        let first = Task {
            await window.process(duration: .seconds(10), stopped: { stops.append(1) }) {
                await withCheckedContinuation { suspended = $0 }
            }
        }
        for _ in 0..<500 where suspended == nil { try? await Task.sleep(for: .milliseconds(1)) }
        guard suspended != nil else { first.cancel(); return XCTFail("Processing did not suspend") }
        window.close()
        await window.process(duration: .seconds(10), stopped: { stops.append(2) }) {
            suspended?.resume()
            await first.value
            XCTAssertTrue(window.isOpen)
            XCTAssertFalse(Task.isCancelled)
            XCTAssertEqual(stops, [1])
        }
        XCTAssertEqual(stops, [1, 2])
    }

    #if canImport(harness_runtimeFFI)
    func testBackgroundLaunchPinsModelAndExcludesAllChatAndProjectState() throws {
        let launch = ProviderLaunchSnapshot(profiles: [], providerProfilesJSON: "profiles", routingJSON: "routing",
                                            defaultModelID: "other/model", enabledProfileIDs: [], visionDelegationEnabled: true)
        let config = try MobileTeamBotBackgroundEngine.configuration(
            model: "chosen/model", snapshot: launch, root: "/sandbox", runtime: nil
        ).configuration
        XCTAssertTrue(config.schedulerController)
        XCTAssertFalse(config.appAgentHost)
        XCTAssertEqual(config.hostEnvironment?.launchMode, .scheduledHeadless)
        XCTAssertEqual(config.model, "chosen/model")
        XCTAssertFalse(config.visionDelegationEnabled)
        XCTAssertNil(config.personalBotProjectId)
        XCTAssertNil(config.initialSessionId)
        XCTAssertNil(config.initialSessionTranscriptPath)
        XCTAssertEqual(config.projectCwd, MobileUserStorage.directories().scheduledCwd)
        XCTAssertTrue(config.projectAdditionalDirectories.isEmpty)
        XCTAssertTrue(config.projectMountGrants.isEmpty)
        XCTAssertThrowsError(try MobileTeamBotBackgroundEngine.configuration(
            model: "unqualified", snapshot: launch, root: "/sandbox", runtime: nil
        ))
    }
    #endif
}
