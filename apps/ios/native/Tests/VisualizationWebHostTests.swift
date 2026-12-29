import Combine
import UIKit
import WebKit
import XCTest
@testable import LingxiCode

@MainActor
final class VisualizationWebHostTests: XCTestCase {
    func testFirstFrameDeadlineAndRendererExitInvalidateOnlyTheirViewer() async throws {
        let surface = TeamVisualizationWebSurface.self
        let html = String(repeating: "x", count: TeamVisualizationTransfer.partBytes)
        XCTAssertEqual(surface.firstFrameTimeout(["bundle": ["html": html]]), .seconds(10))
        XCTAssertEqual(surface.firstFrameTimeout(["bundle": ["html": html, "assets": ["a": ["data": "YQ=="]]]]), .seconds(50))

        let failed = expectation(description: "unresponsive surface times out")
        let stalled = TeamVisualizationWebSurface.Coordinator()
        stalled.receive = { packet in
            XCTAssertEqual(packet["type"] as? String, "error")
            failed.fulfill()
        }
        stalled.awaitFirstFrame(for: .milliseconds(1))
        await fulfillment(of: [failed], timeout: 2)
        XCTAssertNil(stalled.receive)

        let view = WKWebView()
        let rendered = TeamVisualizationWebSurface.Coordinator()
        rendered.webView = view
        var errors = 0
        rendered.receive = { _ in errors += 1 }
        rendered.awaitFirstFrame(for: .milliseconds(1))
        rendered.didRender()
        try await Task.sleep(for: .milliseconds(10))
        XCTAssertEqual(errors, 0)
        rendered.webViewWebContentProcessDidTerminate(view)
        rendered.webViewWebContentProcessDidTerminate(view)
        XCTAssertEqual(errors, 1)
        XCTAssertNil(rendered.webView)
    }

    func testOnlySuccessfulPackagedLibrariesAreReused() {
        let cache = VisualizationLibraryCache()
        var loads = 0
        func fetch(_ path: String, status: UInt16 = 200) -> VisualizationResponseDto {
            cache.response(for: path) {
                loads += 1
                return VisualizationResponseDto(status: status, mimeType: "text/javascript; charset=utf-8",
                                                headers: [], body: Data([UInt8(loads)]))
            }
        }
        let path = "/asset/d3.min.js"
        XCTAssertEqual(fetch(path, status: 404).status, 404)
        let first = fetch(path)
        XCTAssertEqual(fetch(path).body, first.body)
        XCTAssertEqual(loads, 2)
        for other in ["/doc/token", "/shell.js", "/asset/other.js"] {
            XCTAssertNotEqual(fetch(other).body, fetch(other).body)
        }
        XCTAssertEqual(loads, 8)
    }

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
    func testDecodeAssetAndPartEnvelope() async throws {
        let prepared = try await TeamVisualizationTransfer.prepare(["title": "Test", "html": "图",
            "assets": ["x": ["mime": "text/plain", "data": "eA=="]]])
        let encoded = try JSONSerialization.data(withJSONObject: ["data": prepared.payload.base64EncodedString()])
        let opened = try await TeamVisualizationTransfer.open { command in
            if command["action"] as? String == "open" { return ["package": prepared.manifest, "state": 1] }
            return ["data": try await TeamVisualizationTransfer.partResponse(encoded)]
        }
        let bundle = try XCTUnwrap(opened["bundle"] as? [String: Any])
        XCTAssertEqual(bundle["html"] as? String, "图")
        XCTAssertEqual((bundle["assets"] as? [String: [String: String]])?["x"]?["data"], "eA==")
    }

    func testDownloadQueueHonorsBytesAndCountAndReleasesCancelledWaiters() async throws {
        let budget = TeamVisualizationTransfer.DownloadBudget(limit: 10)
        for sizes in [[8], [1, 1]] {
            for size in sizes { try await budget.acquire(size) }
            let pending = Task { @MainActor in
                try await budget.acquire(3)
                budget.release(3)
                XCTFail("Work started while the session was full")
            }
            try await Task.sleep(for: .milliseconds(15))
            pending.cancel()
            do { try await pending.value; XCTFail("Cancelled waiter resumed") }
            catch is CancellationError {}
            for size in sizes { budget.release(size) }
        }
        try await budget.acquire(10)
        budget.release(10)
    }

    func testTransientOpenStillRequiresFreshAuthorization() async throws {
        let prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "x"])
        let cache = TeamVisualizationTransfer.BundleCache()
        var opens = 0, reads = 0
        let request: TeamVisualizationTransfer.Request = { packet in
            if packet["action"] as? String == "open" {
                opens += 1
                if opens == 2 { throw URLError(.networkConnectionLost) }
                return ["package": prepared.manifest, "state": opens]
            }
            reads += 1
            return ["data": prepared.payload.base64EncodedString()]
        }
        _ = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
        do {
            _ = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
            XCTFail("Used stale authorization")
        } catch let error as URLError { XCTAssertEqual(error.code, .networkConnectionLost) }
        let latest = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
        XCTAssertEqual(latest["state"] as? Int, 3)
        XCTAssertEqual(reads, 1)
    }

    func testOldMountCannotReleaseNewEditorOrInterruptAConfirmedWrite() async throws {
        let gate = VisualizationEditGate()
        let old = UUID(), current = UUID()
        let read = Task { @MainActor () throws -> [String: Any] in
            try Task.checkCancellation()
            return [:]
        }
        try gate.begin(old)
        gate.startRead(read)
        gate.retire(old)
        XCTAssertTrue(read.isCancelled)
        try gate.begin(current)
        gate.finish(old)
        XCTAssertEqual(gate.owner, current)
        gate.confirm()
        gate.retire(current)
        XCTAssertThrowsError(try gate.begin(UUID()))
        gate.finish(current)
        XCTAssertNil(gate.owner)
    }

    func testRetryManifestChecksExactContentAndAssets() async throws {
        var bundle: [String: Any] = ["title": "Chart", "html": "é", "assets": ["x": ["mime": "text/plain", "data": "eA=="]]]
        let prepared = try await TeamVisualizationTransfer.prepare(bundle)
        let retry = TeamVisualizationTransfer.RetryManifest(bundle: bundle, manifest: prepared.manifest)
        let unchanged = await retry.matches(bundle)
        XCTAssertTrue(unchanged)
        bundle["html"] = "e\u{301}"
        let normalized = await retry.matches(bundle)
        XCTAssertFalse(normalized)
        bundle["html"] = "é"
        bundle["assets"] = ["x": ["mime": "text/plain", "data": "eQ=="]]
        let changed = await retry.matches(bundle)
        XCTAssertFalse(changed)
    }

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

    func testUploadRefillsTheFreeSlotBeforeTheSlowPartCompletes() async throws {
        let (prepared, _) = try await package()
        let third = expectation(description: "third part uploaded")
        var completed: [Int] = []
        try await TeamVisualizationTransfer.upload(prepared, plan: ["message": "m", "version": "v", "missing": [0, 1, 2]]) { command in
            let index = try XCTUnwrap(command["index"] as? Int)
            if index == 0 { await self.fulfillment(of: [third], timeout: 3) }
            completed.append(index)
            if index == 2 { third.fulfill() }
            return [:]
        }
        XCTAssertEqual(completed, [1, 2, 0])
    }

    func testNegotiatedBinaryUploadAndMixedDownload() async throws {
        XCTAssertFalse(TeamVisualizationTransfer.acceptsBinary("application/json"))
        XCTAssertTrue(TeamVisualizationTransfer.acceptsBinary("application/json, application/octet-stream"))
        let (prepared, html) = try await package()
        var parts = [Int: Data]()
        try await TeamVisualizationTransfer.upload(prepared, plan: ["version": "v", "message": "m",
            "missing": [0, 1, 2], "binaryParts": true]) { command in
            let bytes = try XCTUnwrap(command["data"] as? Data)
            let header = try TeamVisualizationTransfer.partLocator(command, teamID: "t", generation: 4, conversation: "c")
            let locator = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(header.utf8)) as? [String: Any])
            XCTAssertNil(locator["data"])
            XCTAssertEqual(locator["conversationId"] as? String, "c")
            parts[try XCTUnwrap(locator["index"] as? Int)] = bytes
            return [:]
        }
        let result = try await TeamVisualizationTransfer.open { command in
            guard let index = command["index"] as? Int else { return ["package": prepared.manifest, "state": [:]] }
            let bytes = try XCTUnwrap(parts[index])
            if index == 1 { return ["data": bytes.base64EncodedString()] }
            return ["data": bytes]
        }
        XCTAssertEqual((result["bundle"] as? [String: Any])?["html"] as? String, html)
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

    func testDownloadRefillsFreeSlotAndReassemblesOutOfOrderAcrossUnicodeBoundary() async throws {
        let (prepared, html) = try await package()
        let first = expectation(description: "first part started")
        let third = expectation(description: "third part returned")
        var completed: [Int] = []
        var active = 0, peak = 0
        let result = try await TeamVisualizationTransfer.open { body in
            guard let index = body["index"] as? Int else { return ["package": prepared.manifest, "state": "ready"] }
            active += 1
            peak = max(peak, active)
            defer { active -= 1 }
            if index == 0 {
                first.fulfill()
                await self.fulfillment(of: [third], timeout: 3)
            } else if index == 1 {
                await self.fulfillment(of: [first], timeout: 3)
            }
            if index == 2 { XCTAssertEqual(completed, [1]) }
            completed.append(index)
            if index == 2 { third.fulfill() }
            let start = index * TeamVisualizationTransfer.partBytes
            let end = min(start + TeamVisualizationTransfer.partBytes, prepared.payload.count)
            return ["data": prepared.payload[start..<end].base64EncodedString()]
        }
        XCTAssertEqual(peak, 2)
        XCTAssertEqual(completed, [1, 2, 0])
        XCTAssertEqual((result["bundle"] as? [String: Any])?["html"] as? String, html)
        XCTAssertEqual(result["state"] as? String, "ready")
    }

    func testFailedPartCancelsSiblingAndStopsBeforeRefill() async throws {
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

    func testBridgeStreamsByteBoundedUnicodeAndNamedAssetPackets() async throws {
        let capacity = TeamVisualizationTransfer.bridgeBytes
        let html = String(repeating: "a", count: capacity - 1) + "订阅🦋"
        let asset = String(repeating: "YQ==", count: capacity / 4 + 1)
        for (text, name) in [(html, nil as String?), (asset, "demo.js")] {
            var joined = Data(), sizes: [Int] = []
            try await TeamVisualizationTransfer.streamText(text, asset: name) { json in
                let packet = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
                XCTAssertEqual(packet["type"] as? String, "initializePart")
                let value = try XCTUnwrap(packet["value"] as? [String: String])
                XCTAssertEqual(value["asset"], name)
                let bytes = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(value["data"])))
                sizes.append(bytes.count)
                joined.append(bytes)
            }
            XCTAssertEqual(sizes, [capacity, text.utf8.count - capacity])
            XCTAssertEqual(joined, Data(text.utf8))
        }
    }

    func testBridgeCancellationStopsBeforeNextPacket() async throws {
        let html = String(repeating: "x", count: TeamVisualizationTransfer.bridgeBytes * 2)
        var sent = 0
        let work = Task { @MainActor in
            try await TeamVisualizationTransfer.streamText(html, asset: nil) { _ in
                sent += 1
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }
        do {
            try await work.value
            XCTFail("Cancelled bridge completed")
        } catch is CancellationError {}
        XCTAssertEqual(sent, 1)
    }

    private func card(_ uid: String = "owner", generation: Int = 1, channel: Int = 1) -> TeamVisualizationTransfer.CacheKey {
        .init(uid: uid, teamID: "team", generation: generation, channelGeneration: channel,
              conversation: "chat", message: "m", version: "v")
    }

    func testReopenAlwaysReauthorizesAndUsesFreshStateWithinExactScopeAndManifest() async throws {
        let cache = TeamVisualizationTransfer.BundleCache()
        var prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "abc"])
        var opens = 0, reads = 0, denied = false
        let request: TeamVisualizationTransfer.Request = { command in
            if command["action"] as? String == "open" {
                opens += 1
                if denied { throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED") }
                return ["package": prepared.manifest, "state": opens]
            }
            reads += 1
            return ["data": prepared.payload.base64EncodedString()]
        }
        for key in [card(), card(), card("other"), card(generation: 2), card(channel: 2)] {
            let opened = try await TeamVisualizationTransfer.open(cached: (cache, key), request: request)
            XCTAssertEqual(opened["state"] as? Int, opens)
        }
        XCTAssertEqual(opens, 5)
        XCTAssertEqual(reads, 4)
        prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "def"])
        let updated = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
        XCTAssertEqual((updated["bundle"] as? [String: Any])?["html"] as? String, "def")
        XCTAssertEqual(reads, 5)
        denied = true
        do {
            _ = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
            XCTFail("Denied open used a cached package")
        } catch let failure as TeamMessageFailure {
            XCTAssertEqual(failure.code, "DATA_ACCESS_REQUIRED")
        }
        denied = false
        _ = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
        XCTAssertEqual(reads, 6)
    }

    func testForgetDuringDownloadCannotRepopulateCard() async throws {
        let prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "abc"])
        let cache = TeamVisualizationTransfer.BundleCache()
        let key = card()
        var reads = 0
        let request: TeamVisualizationTransfer.Request = { command in
            if command["action"] as? String == "open" { return ["package": prepared.manifest, "state": "fresh"] }
            reads += 1
            if reads == 1 { cache.forget(key) }
            return ["data": prepared.payload.base64EncodedString()]
        }
        do {
            _ = try await TeamVisualizationTransfer.open(cached: (cache, key), request: request)
            XCTFail("Revoked download must not reach the viewer")
        } catch is CancellationError {}
        for _ in 0..<2 {
            _ = try await TeamVisualizationTransfer.open(cached: (cache, key), request: request)
        }
        XCTAssertEqual(reads, 2)
    }

    func testMemoryWarningEvictsAndFencesInFlightPackages() async throws {
        let prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "abc"])
        let cache = TeamVisualizationTransfer.BundleCache()
        var reads = 0
        let request: TeamVisualizationTransfer.Request = { command in
            if command["action"] as? String == "open" {
                return ["package": prepared.manifest, "state": "fresh"]
            }
            reads += 1
            if reads == 2 {
                NotificationCenter.default.post(name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
            }
            return ["data": prepared.payload.base64EncodedString()]
        }
        // The warning arrives while the other package is downloading.
        for key in [card(), card(), card("other"), card(), card("other")] {
            _ = try await TeamVisualizationTransfer.open(cached: (cache, key), request: request)
        }
        XCTAssertEqual(reads, 4)
    }

    func testCacheBoundsExpiryAndClearDuringDownload() async throws {
        let prepared = try await TeamVisualizationTransfer.prepare(["title": "Chart", "html": "abc"])
        let cache = TeamVisualizationTransfer.BundleCache(limit: 3)
        var reads = 0, clearDuringRead = false
        let request: TeamVisualizationTransfer.Request = { command in
            if command["action"] as? String == "open" { return ["package": prepared.manifest, "state": "fresh"] }
            reads += 1
            if clearDuringRead { cache.removeAll() }
            return ["data": prepared.payload.base64EncodedString()]
        }
        for key in [card(), card("other"), card()] {
            _ = try await TeamVisualizationTransfer.open(cached: (cache, key), request: request)
        }
        XCTAssertEqual(reads, 3)
        cache.removeAll()
        clearDuringRead = true
        _ = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
        clearDuringRead = false
        _ = try await TeamVisualizationTransfer.open(cached: (cache, card()), request: request)
        XCTAssertEqual(reads, 5)
        for other in [TeamVisualizationTransfer.BundleCache(limit: 2), TeamVisualizationTransfer.BundleCache(ttl: .zero)] {
            for _ in 0..<2 {
                _ = try await TeamVisualizationTransfer.open(cached: (other, card()), request: request)
            }
        }
        XCTAssertEqual(reads, 9)
    }
}
