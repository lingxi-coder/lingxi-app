import XCTest
@testable import LingxiCode

#if canImport(harness_runtimeFFI)
private final class TestDesktopLink: BotDesktopGrantProtocol, @unchecked Sendable {
    private let updates = AsyncStream.makeStream(of: BotDesktopStateFfi.self)
    private let lock = NSLock()
    private var log = [String]()
    var actions: [String] { lock.withLock { log } }
    func publish(_ state: BotDesktopStateFfi) { updates.continuation.yield(state) }
    func nextState(after: UInt64) async -> BotDesktopStateFfi {
        for await state in updates.stream { return state }
        return snapshot(after + 1, "revoked")
    }
    func revoke() {
        lock.withLock { log.append("revoke") }
        updates.continuation.finish()
    }
    func startTask(botId: String, hostId: String, change: UInt64, task: String, observeOnly: Bool) async -> Bool {
        lock.withLock { log.append("start \(botId) \(hostId) \(change) \(task) \(observeOnly)") }
        return true
    }
    func stopTask(botId: String, hostId: String, seq: UInt64) async -> Bool {
        lock.withLock { log.append("stop \(botId) \(hostId) \(seq)") }
        return true
    }
}

private func snapshot(_ change: UInt64, _ phase: String, seq: UInt64 = 0) -> BotDesktopStateFfi {
    BotDesktopStateFfi(change: change, code: nil, executor: "Mac Bot", seq: seq, phase: phase, occupied: false,
                       observeOnly: true, blocked: 0, canStart: phase == "ready", canStop: phase == "working",
                       revoked: phase == "revoked" || phase == "stopping")
}

@MainActor final class BotDesktopTests: XCTestCase {
    private func waitFor(_ session: BotDesktopSession, _ change: UInt64) async throws {
        for _ in 0..<200 {
            if session.state?.change == change { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("No update at cursor \(change)")
    }

    func testSingleLineAndUTF16Limit() {
        XCTAssertTrue(validDesktopTask(String(repeating: "📓", count: 600)))
        for task in ["  ", "a\nline", "a\u{202e}b", "a\0b", String(repeating: "📓", count: 601)] {
            XCTAssertFalse(validDesktopTask(task))
        }
    }

    func testCloseDuringPairingRevokesLateGrant() async {
        let link = TestDesktopLink()
        let session = BotDesktopSession(bot: "a", host: "mac") { true }
        await session.watch {
            session.revoke()
            return link
        }
        XCTAssertEqual(link.actions, ["revoke"])
        XCTAssertNil(session.ticket)
        XCTAssertNil(session.state)
    }

    func testTaskConfirmationAndStopBelongToOneAccountGrantAndSequence() async throws {
        var owner = true
        let session = BotDesktopSession(bot: "a", host: "mac") { owner }
        let link = TestDesktopLink()
        let watch = Task { await session.watch { link } }
        defer { watch.cancel() }
        link.publish(snapshot(3, "ready"))
        try await waitFor(session, 3)
        let ticket = try XCTUnwrap(session.ticket)
        let review = BotDesktopReview(ticket: ticket, change: 3, task: "Find", observe: true, executor: "Mac Bot")
        owner = false
        let wrongOwner = await session.start(review)
        XCTAssertFalse(wrongOwner)
        owner = true
        let started = await session.start(review)
        XCTAssertTrue(started)
        link.publish(snapshot(4, "working", seq: 1))
        try await waitFor(session, 4)
        let stale = await session.start(review)
        let wrongStop = await session.stop(ticket: ticket, seq: 2)
        let stopped = await session.stop(ticket: ticket, seq: 1)
        XCTAssertFalse(stale)
        XCTAssertFalse(wrongStop)
        XCTAssertTrue(stopped)
        XCTAssertEqual(link.actions, ["start a mac 3 Find true", "stop a mac 1"])
        link.publish(snapshot(5, "stopping", seq: 1))
        try await waitFor(session, 5)
        XCTAssertEqual(session.ticket, ticket)
        link.publish(snapshot(6, "revoked", seq: 1))
        await watch.value
        XCTAssertNil(session.ticket)
        XCTAssertEqual(link.actions.last, "revoke")

        let second = TestDesktopLink()
        let next = Task { await session.watch { second } }
        defer { next.cancel() }
        second.publish(snapshot(3, "ready"))
        try await waitFor(session, 3)
        let oldReview = await session.start(review)
        XCTAssertFalse(oldReview)
        second.publish(snapshot(4, "working", seq: 1))
        try await waitFor(session, 4)
        let oldStop = await session.stop(ticket: ticket, seq: 1)
        XCTAssertFalse(oldStop)
        XCTAssertTrue(second.actions.isEmpty)
        session.revoke()
        await next.value
        XCTAssertNil(session.ticket)
    }
}
#endif
