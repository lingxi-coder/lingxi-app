import Foundation
import XCTest
@testable import LingxiCode

final class BotLiveLinkTests: XCTestCase {
    @MainActor func testOnlyReadyActivatesCaptureAndTransferRequiresClose() async throws {
        let events = AsyncStream<String>.makeStream()
        var sent = [[String: Any]]()
        let first = expectation(description: "take requested")
        let ready = expectation(description: "muted seat acquired")
        let input = expectation(description: "audio forwarded")
        let transfer = expectation(description: "second device")
        var move: BotLiveLink.Move?
        var admitted = false
        let link = BotLiveLink(wire: { text in
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
            let action = try XCTUnwrap(body["action"] as? String)
            sent.append(body)
            switch action {
            case "probe": return #"{"model":"fake","stamp":"stamp","from":"old"}"#
            case "take": first.fulfill(); return #"{"accepted":true}"#
            case "next":
                for await text in events.stream {
                    var packet = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
                    packet["ticket"] = body["ticket"]
                    return String(decoding: try JSONSerialization.data(withJSONObject: packet), as: UTF8.self)
                }
                throw CancellationError()
            case "input": input.fulfill()
            case "release": return #"{"closed":true}"#
            default: break
            }
            return #"{"ok":true}"#
        }, current: { true })
        let offer = try await link.probe()
        link.start(offer) { event in
            switch event {
            case let .ready(muted): admitted = true; XCTAssertTrue(muted); ready.fulfill()
            case let .move(request): move = request; transfer.fulfill()
            default: XCTFail("unexpected live event")
            }
        }
        defer { link.stop() }
        await fulfillment(of: [first], timeout: 2)
        XCTAssertFalse(admitted)
        events.continuation.yield(#"{"type":"ready","muted":true,"epoch":2}"#)
        await fulfillment(of: [ready], timeout: 2)
        link.mute(false)
        link.feed(Data(count: 2560))
        await fulfillment(of: [input], timeout: 2)
        let packet = try XCTUnwrap(sent.first { $0["action"] as? String == "input" })
        XCTAssertEqual(packet["epoch"] as? Int, 2)
        XCTAssertEqual(packet["seq"] as? Int, 0)
        link.interrupt()
        events.continuation.yield(#"{"type":"audio","out":0,"pcm":"AAA=","rate":16000}"#)
        events.continuation.yield(#"{"type":"offer","request":"second","device":"next"}"#)
        await fulfillment(of: [transfer], timeout: 2)
        let early = try await link.confirmStopped(move)
        XCTAssertFalse(early)
        link.stop()
        let result = try await link.confirmStopped(move)
        XCTAssertTrue(result)
        XCTAssertEqual(sent.last?["request"] as? String, "second")
        XCTAssertEqual(sent.last?["captureClosed"] as? Bool, true)
        XCTAssertEqual(sent.last?["playbackClosed"] as? Bool, true)
    }
}
