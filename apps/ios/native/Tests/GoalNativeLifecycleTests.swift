import Foundation
import XCTest
@testable import LingxiCode

#if canImport(harness_runtimeFFI)
import harness_runtimeFFI

final class GoalNativeLifecycleTests: XCTestCase {
    @MainActor
    func testWorkspaceTrustAndGoalLifecycle() async throws {
        guard let address = ProcessInfo.processInfo.environment["GOAL_ORACLE"],
              let oracle = URL(string: address), oracle.scheme == "http", oracle.host == "127.0.0.1" else {
            throw XCTSkip("The Goal fixture only accepts a loopback provider")
        }
        func clearBarrier(_ endpoint: String, method: String = "GET") async throws {
            var request = URLRequest(url: oracle.appendingPathComponent("fixture").appendingPathComponent(endpoint))
            request.httpMethod = method
            request.timeoutInterval = 35
            let (_, response) = try await URLSession.shared.data(for: request)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, endpoint)
        }
        let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)
        let storage = GoalFixtureStorage()
        let listener = CollectingListener()
        let media = try IOSNativeMediaHostComposition(
            audioConfigurationJSON: try XCTUnwrap(AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON)
        ).nativeHost
        var engine: MobileEngineHandle?
        var pending: [ClientEvent] = []

        func open(sessionID: String? = nil, transcript: String? = nil) async throws {
            let config = try fixture.launchConfiguration(
                apiBase: oracle.absoluteString, model: "anthropic/claude-sonnet-4-6",
                initialSessionId: sessionID, initialSessionTranscriptPath: transcript,
                providerConfig: IosProviderConfigFfi(
                    providerProfilesJson: "{}", routingJson: #"{"mobileEnabledProfiles":["anthropic"]}"#
                )
            )
            let runtime = try createIosMobileLinuxRuntime(config: XCTUnwrap(config.mobileLinux))
            let capability = try await runtime.capability()
            guard capability.bindMounts else {
                throw FixtureFailure(message: "Goal workspace requires host-backed mounts: \(capability.reason ?? "unavailable")")
            }
            engine = fixture.track(try buildIosEngineWithConfig(
                config: config, listener: listener, mediaHost: media, share: ShareImpl(),
                notifications: NotificationImpl(), clipboard: ClipboardImpl(),
                permissions: NoopPermissionSink(), secureStorage: storage, deviceControl: nil
            ))
        }

        func next(_ expected: String, _ match: (ClientEvent) -> Bool) async throws -> ClientEvent {
            let deadline = ContinuousClock.now + .seconds(60)
            while ContinuousClock.now < deadline {
                if pending.isEmpty {
                    pending = listener.drainEvents()
                    // Pop in arrival order, retaining only unread events across matches.
                    pending.reverse()
                }
                while let event = pending.popLast() {
                    if match(event) { return event }
                    switch event {
                    case let .error(_, message):
                        throw FixtureFailure(message: "Waiting for \(expected): \(String(decoding: message.codeUnits, as: UTF16.self))")
                    case let .askUserQuestion(request):
                        throw FixtureFailure(message: "Unexpected question while waiting for \(expected): \(request)")
                    default: break
                    }
                }
                try await Task.sleep(for: .milliseconds(25))
            }
            throw FixtureFailure(message: "Timed out waiting for \(expected)")
        }

        func slash(_ text: String, _ id: UInt64) async throws {
            try await XCTUnwrap(engine).submit(command: .runSlashCommand(
                raw: text.clientTextDto, images: [], turnId: id
            ))
        }

        func result(_ id: UInt64) async throws -> String {
            let event = try await next("slash \(id)") {
                if case let .slashCommandResult(turn, _, _) = $0 { return turn == id }
                return false
            }
            guard case let .slashCommandResult(_, display, _) = event else {
                throw FixtureFailure(message: "Expected a slash command result")
            }
            return String(decoding: display.codeUnits, as: UTF16.self)
        }

        func trust(_ answer: String) async throws {
            let event = try await next("trust prompt") {
                if case .askUserQuestion = $0 { return true }
                return false
            }
            guard case let .askUserQuestion(request) = event else {
                throw FixtureFailure(message: "Expected a trust prompt")
            }
            let question = try XCTUnwrap(request.questions.first)
            XCTAssertEqual(String(decoding: question.header.codeUnits, as: UTF16.self), "Workspace trust")
            try await XCTUnwrap(engine).submit(command: .answerAskUserQuestion(
                requestId: request.requestId,
                answers: AskUserQuestionAnswersDto(pairs: [
                    AskUserQuestionAnswerDto(question: question.question, answer: answer.clientTextDto)
                ])
            ))
        }

        func ended() async throws {
            let event = try await next("successful turn") {
                if case .turnEnded = $0 { return true }
                return false
            }
            if case let .turnEnded(outcome, _, _) = event { XCTAssertEqual(outcome, .endTurn) }
        }

        @discardableResult
        func notice(_ expected: String) async throws -> String {
            let event = try await next(expected) {
                if case let .systemNotice(message, _) = $0 {
                    return String(decoding: message.codeUnits, as: UTF16.self).contains(expected)
                }
                return false
            }
            guard case let .systemNotice(message, _) = event else {
                throw FixtureFailure(message: "Expected a system notice")
            }
            return String(decoding: message.codeUnits, as: UTF16.self)
        }

        try await open()
        _ = try await XCTUnwrap(engine).providerAccountCommand(
            requestJson: #"{"action":"add","expectedRevision":0,"accountId":"\#(UUID().uuidString.lowercased())","providerId":"anthropic","displayName":"Goal loopback","executionBindingId":"anthropic","authKind":"api_key"}"#,
            credential: "test-only-local"
        )
        try await slash("/goal", 1)
        let empty = try await result(1)
        XCTAssertTrue(empty.contains("No goal set"))

        let refused = Task { try await slash("/goal mobile-goal-clear", 2) }
        defer { refused.cancel() }
        try await trust("Decline")
        try await refused.value
        let denied = try await result(2)
        XCTAssertTrue(denied.contains("only available in trusted workspaces"))

        let start = Task { try await slash("/goal mobile-goal-clear", 3) }
        defer { start.cancel() }
        try await trust("Trust for Goal")
        try await start.value
        _ = try await next("Goal kickoff turn") {
            if case .turnStarted(turnId: 3) = $0 { return true }
            return false
        }
        try await clearBarrier("clear-started")
        try await slash("/goal STOP", 4)
        let cleared = try await result(4)
        XCTAssertEqual(cleared, "Goal cleared: mobile-goal-clear")
        try await clearBarrier("clear-finished", method: "POST")
        try await ended()

        try await slash("/goal mobile-goal-achieved", 5)
        let completion = try await notice("Goal achieved (")
        XCTAssertTrue(completion.hasSuffix(" · 2 turns · 20 tokens)"), completion)
        try await ended()
        try await slash("/goal", 6)
        let achieved = try await result(6)
        XCTAssertTrue(achieved.contains("Goal achieved"))

        try await slash("/goal mobile-goal-impossible", 7)
        try await notice("Goal couldn't be achieved (")
        try await ended()

        try await slash("/goal mobile-goal-pause", 8)
        try await notice("Goal paused · goal checks kept finding it unmet")
        try await ended()
        try await slash("/goal", 9)
        let paused = try await result(9)
        XCTAssertTrue(paused.contains("Goal paused"))

        let state = await (try XCTUnwrap(engine)).workspaceState()
        let sessionID = state.sessionId
        let projects = URL(fileURLWithPath: fixture.directories.configHome).appendingPathComponent("projects")
        let transcript = try XCTUnwrap(FileManager.default.enumerator(
            at: projects, includingPropertiesForKeys: nil
        )?.compactMap { $0 as? URL }.first { $0.lastPathComponent == "\(sessionID).jsonl" })
        engine = nil
        let released = await waitForMobileSessionRelease(
            lingxiHome: fixture.directories.configHome, sessionId: sessionID, timeoutMs: 8_000
        )
        XCTAssertTrue(released)
        try await open(sessionID: sessionID, transcript: transcript.path)
        try await slash("/goal", 10)
        let restored = try await result(10)
        XCTAssertTrue(restored.hasPrefix("Goal active\nrunning ") && restored.contains("Goal: mobile-goal-pause"), restored)
        try await slash("/goal clear", 11)
        let restoredClear = try await result(11)
        XCTAssertEqual(restoredClear, "Goal cleared: mobile-goal-pause")
        try await slash("/goal mobile-goal-impossible", 12)
        try await notice("Goal couldn't be achieved (")
        try await ended()

        let child = fixture.workspace().appendingPathComponent("untrusted", isDirectory: true)
        try FileManager.default.createDirectory(at: child, withIntermediateDirectories: false)
        let restoredEngine = try XCTUnwrap(engine)
        let idleDeadline = ContinuousClock.now + .seconds(8)
        while true {
            do {
                try await restoredEngine.changeWorkspace(
                    path: fixture.guestCwd() + "/untrusted", expectedSessionId: state.sessionId
                )
                break
            } catch ClientError.Rejected(let message)
                where message == "working directory can only change while the session is idle"
                    && ContinuousClock.now < idleDeadline {
                // TurnEnded is delivered before the native turn owner releases the gate.
                try await Task.sleep(for: .milliseconds(25))
            }
        }
        let newWorkspace = Task { try await slash("/goal mobile-goal-clear", 13) }
        defer { newWorkspace.cancel() }
        try await trust("Decline")
        try await newWorkspace.value
        let untrusted = try await result(13)
        XCTAssertTrue(untrusted.contains("only available in trusted workspaces"))
        engine = nil
    }
}

private struct FixtureFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private actor GoalFixtureStorage: IosSecureStorage {
    private var blobs: [String: [String: Data]] = [:]
    func store(service: String, account: String, blob: Data) {
        blobs[service, default: [:]][account] = blob
    }
    func retrieve(service: String, account: String) -> Data? {
        blobs[service]?[account]
    }
    func delete(service: String, account: String) {
        blobs[service]?[account] = nil
    }
    func list(service: String) -> [String] {
        blobs[service].map { Array($0.keys) } ?? []
    }
}
#endif
