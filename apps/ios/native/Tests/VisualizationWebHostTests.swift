import Combine
import WebKit
import XCTest
@testable import LingxiCode

@MainActor
final class VisualizationWebHostTests: XCTestCase {
    func testConcurrentWebViewRequestsShareOneDocument() async {
        VisualizationWebHost.shared.attach(ShellHost())
        defer { VisualizationWebHost.shared.attach(nil) }
        let controller = VisualizationWidgetController(sessionId: "session", id: "chart", revision: 1, dark: false)
        defer { controller.suspend() }
        let created = expectation(description: "both presenters receive a web view")
        created.expectedFulfillmentCount = 2
        let ready = expectation(description: "shared document ready")
        let observation = controller.$phase.filter { $0 == .ready }.prefix(1).sink { _ in ready.fulfill() }
        var views: [WKWebView] = []
        for _ in 0..<2 {
            controller.makeWebView { view in
                if let view { views.append(view) }
                created.fulfill()
            }
        }
        await fulfillment(of: [created, ready], timeout: 10)
        observation.cancel()
        XCTAssertEqual(views.count, 2)
        if views.count == 2 { XCTAssertTrue(views[0] === views[1]) }
    }

    func testExpansionMovesTheSameWebViewWithoutRemounting() async {
        let host = ShellHost()
        VisualizationWebHost.shared.attach(host)
        defer { VisualizationWebHost.shared.attach(nil) }
        let controller = VisualizationWidgetController(sessionId: "session", id: "chart", revision: 1, dark: false)
        defer { controller.suspend() }
        let inline = UIView()
        let expanded = UIView()
        let ready = expectation(description: "inline widget ready")
        let observation = controller.$phase.filter { $0 == .ready }.prefix(1).sink { _ in ready.fulfill() }
        controller.attachWebView(to: inline, expanded: false)
        await fulfillment(of: [ready], timeout: 10)
        observation.cancel()
        let original = controller.webView
        XCTAssertNotNil(original)
        XCTAssertTrue(original?.superview === inline)

        controller.setExpanded(true)
        controller.attachWebView(to: expanded, expanded: true)
        XCTAssertTrue(controller.isExpanded)
        XCTAssertTrue(controller.webView === original)
        XCTAssertTrue(original?.superview === expanded)
        XCTAssertEqual(controller.phase, .ready)
        let expandedState = try? await original?.evaluateJavaScript("window.expanded")
        XCTAssertEqual(expandedState as? Bool, true)

        controller.detachWebView(from: expanded, expanded: true)
        XCTAssertFalse(controller.isExpanded)
        XCTAssertTrue(controller.webView === original)
        XCTAssertTrue(original?.superview === inline)
        XCTAssertEqual(controller.phase, .ready)
        let inlineState = try? await original?.evaluateJavaScript("window.expanded")
        XCTAssertEqual(inlineState as? Bool, false)

        let mountCount = try? await original?.evaluateJavaScript("window.mountCount")
        XCTAssertEqual((mountCount as? NSNumber)?.intValue, 1)
        controller.detachWebView(from: inline, expanded: false)
        XCTAssertNil(controller.webView)
    }

    func testRetryAfterHostBecomesAvailableReusesTheInlineContainer() async {
        VisualizationWebHost.shared.attach(nil)
        defer { VisualizationWebHost.shared.attach(nil) }
        let controller = VisualizationWidgetController(sessionId: "session", id: "chart", revision: 1, dark: false)
        defer { controller.suspend() }
        let inline = UIView()
        controller.attachWebView(to: inline, expanded: false)
        XCTAssertEqual(controller.phase, .unavailable)
        XCTAssertNil(controller.webView)

        VisualizationWebHost.shared.attach(ShellHost())
        let ready = expectation(description: "retried widget ready")
        let observation = controller.$phase.filter { $0 == .ready }.prefix(1).sink { _ in ready.fulfill() }
        controller.retry()
        await fulfillment(of: [ready], timeout: 10)
        observation.cancel()
        XCTAssertTrue(controller.webView?.superview === inline)
        XCTAssertEqual(controller.phase, .ready)
    }

    func testSuspendedWidgetCanLoadAgain() async {
        let host = ShellHost()
        VisualizationWebHost.shared.attach(host)
        defer { VisualizationWebHost.shared.attach(nil) }
        let controller = VisualizationWidgetController(sessionId: "session", id: "chart", revision: 1, dark: false)
        defer { controller.suspend() }

        for _ in 0..<2 {
            let ready = expectation(description: "shell handshake completes")
            let observation = controller.$phase.filter { $0 == .ready }.prefix(1).sink { _ in ready.fulfill() }
            controller.makeWebView { XCTAssertNotNil($0) }
            await fulfillment(of: [ready], timeout: 10)
            observation.cancel()
            XCTAssertEqual(controller.phase, .ready)
            controller.suspend()
            XCTAssertNil(controller.webView)
        }
    }

    func testMountFinishingAfterSuspensionIsReleased() async {
        let started = expectation(description: "mount started")
        let released = expectation(description: "late mount released")
        let gate = DispatchSemaphore(value: 0)
        let host = ShellHost(onMount: {
            started.fulfill()
            _ = gate.wait(timeout: .now() + 10)
        }, onUnmount: { token in
            XCTAssertEqual(token, "test-mount")
            released.fulfill()
        })
        VisualizationWebHost.shared.attach(host)
        defer { VisualizationWebHost.shared.attach(nil) }
        let controller = VisualizationWidgetController(sessionId: "session", id: "chart", revision: 1, dark: false)
        controller.makeWebView { XCTAssertNotNil($0) }
        await fulfillment(of: [started], timeout: 10)
        controller.suspend()
        gate.signal()
        await fulfillment(of: [released], timeout: 10)
        XCTAssertNil(controller.webView)
        XCTAssertEqual(controller.phase, .loading)
    }
}

/// Only the native shell handshake is needed to exercise controller ownership.
private final class ShellHost: VisualizationHost, @unchecked Sendable {
    private let onMount: () -> Void
    private let onUnmount: (String) -> Void

    init(onMount: @escaping () -> Void = {}, onUnmount: @escaping (String) -> Void = { _ in }) {
        self.onMount = onMount
        self.onUnmount = onUnmount
        super.init(noHandle: .init())
    }

    required init(unsafeFromHandle handle: UInt64) { fatalError("Test host has no FFI handle") }

    override func mount(sessionId: String, id: String, revision: UInt32, themeDto: VisualizationThemeDto,
                        locale: String, expanded: Bool) -> VisualizationMountDto? {
        onMount()
        return VisualizationMountDto(token: "test-mount", generation: 1,
                                     docUrl: "lingxi-viz://visualization/doc/test", title: "Chart")
    }

    override func unmount(token: String) { onUnmount(token) }

    override func serve(path: String) -> VisualizationResponseDto {
        let html = """
        <!doctype html><script>
        const bridge = window.webkit.messageHandlers.lingxiVisualization;
        window.mountCount = 0;
        window.__lingxiVisualizationDeliver = raw => {
          const message = JSON.parse(raw);
          if (message.type === 'mount') {
            window.mountCount += 1;
            window.expanded = message.expanded;
            bridge.postMessage(JSON.stringify({type:'ready', generation:message.generation}));
          }
          if (message.type === 'expanded') window.expanded = message.expanded;
        };
        bridge.postMessage(JSON.stringify({type:'shell.ready'}));
        </script>
        """
        return VisualizationResponseDto(status: 200, mimeType: "text/html",
                                        headers: [.init(name: "Content-Type", value: "text/html; charset=utf-8")],
                                        body: Data(html.utf8))
    }
}

@MainActor
final class TeamVisualizationTransferTests: XCTestCase {
    private func package() async throws -> (TeamVisualizationTransfer.Prepared, String) {
        let size = TeamVisualizationTransfer.partBytes
        let html = String(repeating: "a", count: size - 1) + "订" + String(repeating: "b", count: size)
        return (try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": html, "assets": [:]]), html)
    }

    func testUploadEncodesOnlyMissingPartsAndKeepsAssetByteOrder() async throws {
        let html = String(repeating: "订", count: TeamVisualizationTransfer.partBytes / 3 + 1)
        let prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": html, "assets": [
            "z": ["mime": "image/png", "data": "last"], "a": ["mime": "image/png", "data": "first"]
        ]])
        XCTAssertEqual(prepared.payload, Data((html + "firstlast").utf8))
        XCTAssertEqual(prepared.htmlBytes, html.utf8.count)
        var indices: [Int] = []
        try await TeamVisualizationTransfer.upload(prepared, plan: ["version": "v", "message": "m", "missing": [1]]) { command in
            indices.append(try XCTUnwrap(command["index"] as? Int))
            let encoded = try XCTUnwrap(command["data"] as? String)
            XCTAssertEqual(Data(base64Encoded: encoded), prepared.payload[TeamVisualizationTransfer.partBytes...])
            return [:]
        }
        XCTAssertEqual(indices, [1])
    }

    func testUploadBodyKeepsDestinationAndBase64() async throws {
        let body = try await TeamVisualizationTransfer.uploadBody(teamID: "team", generation: 12,
            conversationID: "chat", message: "m", version: "v", index: 3, data: "//8=")
        let decoded = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(decoded["action"] as? String, "putPart")
        XCTAssertEqual(decoded["teamId"] as? String, "team")
        XCTAssertEqual(decoded["generation"] as? Int, 12)
        XCTAssertEqual(decoded["conversationId"] as? String, "chat")
        XCTAssertEqual(decoded["message"] as? String, "m")
        XCTAssertEqual(decoded["version"] as? String, "v")
        XCTAssertEqual(decoded["index"] as? Int, 3)
        XCTAssertEqual(decoded["data"] as? String, "//8=")
    }

    func testCancelledPreparationNeverCreatesAPayload() async throws {
        let work = Task { @MainActor in
            try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "chart"])
        }
        work.cancel()
        do {
            _ = try await work.value
            XCTFail("Cancelled preparation succeeded")
        } catch is CancellationError {}
    }

    func testTwoPartWindowReassemblesOutOfOrderAcrossUnicodeBoundary() async throws {
        let (prepared, html) = try await package()
        let second = expectation(description: "second part returned")
        var completed: [Int] = []
        let result = try await TeamVisualizationTransfer.open { body in
            guard let index = body["index"] as? Int else { return ["package": prepared.manifest, "state": "ready"] }
            if index == 0 { await self.fulfillment(of: [second], timeout: 3) }
            if index == 2 { XCTAssertEqual(completed, [1, 0]) }
            completed.append(index)
            if index == 1 { second.fulfill() }
            let start = index * TeamVisualizationTransfer.partBytes
            let end = min(start + TeamVisualizationTransfer.partBytes, prepared.payload.count)
            return ["data": prepared.payload[start..<end].base64EncodedString()]
        }
        XCTAssertEqual(completed, [1, 0, 2])
        XCTAssertEqual((result["bundle"] as? [String: Any])?["html"] as? String, html)
        XCTAssertEqual(result["state"] as? String, "ready")
    }

    func testFailedPartCancelsSiblingAndStopsBeforeNextWindow() async throws {
        let (prepared, _) = try await package()
        let first = expectation(description: "first part started")
        var started: [Int] = [], cancelled = false
        do {
            _ = try await TeamVisualizationTransfer.open { body in
                guard let index = body["index"] as? Int else { return ["package": prepared.manifest, "state": "ready"] }
                started.append(index)
                if index == 0 {
                    first.fulfill()
                    defer { cancelled = Task.isCancelled }
                    try await Task.sleep(nanoseconds: 4_000_000_000)
                }
                await self.fulfillment(of: [first], timeout: 2)
                // Correct decoded size, wrong content hash.
                return ["data": Data(count: TeamVisualizationTransfer.partBytes).base64EncodedString()]
            }
            XCTFail("A damaged part was accepted")
        } catch let error as TeamMessageFailure {
            XCTAssertEqual(error.code, "INVALID_DATA")
        }
        XCTAssertEqual(Set(started), [0, 1])
        XCTAssertTrue(cancelled)
    }
}
