import XCTest
@testable import LingxiCode

private final class BotArchiveProtocol: URLProtocol, @unchecked Sendable {
    static let block = Data(repeating: 42, count: 65_537)
    static let started = XCTestExpectation(description: "Archive started streaming")
    static let stopped = XCTestExpectation(description: "Archive cancelled")
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "bot-archive.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let scenario = url.deletingLastPathComponent().lastPathComponent
        let responseURL = scenario == "changed" ? url.appendingPathComponent("other") : url
        let response = HTTPURLResponse(url: responseURL, statusCode: scenario == "denied" ? 403 : 200,
                                       httpVersion: nil, headerFields: scenario == "wrongLength" ? ["Content-Length": "1"] : [:])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Self.block)
        if scenario == "cancel" {
            Self.started.fulfill()
            return
        }
        client?.urlProtocol(self, didLoad: Data([1, 2, 3]))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {
        if request.url?.deletingLastPathComponent().lastPathComponent == "cancel" { Self.stopped.fulfill() }
    }
}

final class BotArchiveDownloadTests: XCTestCase {
    private func fetch(_ scenario: String, length: Int = 65_540) async throws -> Data {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BotArchiveProtocol.self]
        let api = try MarketAPI(baseURL: URL(string: "https://bot-archive.test/api/v3/")!,
                                configuration: config, followsRedirects: false)
        return try await api.botArchive(listing: "listing", version: scenario, size: length, bearer: "fixture")
    }

    func testCollectsChunksOnlyWithinPinnedResponseAndSize() async throws {
        let archive = try await fetch("unknownLength")
        XCTAssertEqual(archive, BotArchiveProtocol.block + Data([1, 2, 3]))
        for (scenario, size) in [("short", 65_541), ("extra", 65_539), ("changed", 65_540),
                                 ("wrongLength", 65_540), ("denied", 65_540)] {
            do {
                _ = try await fetch(scenario, length: size)
                XCTFail("Unexpected success for \(scenario)")
            } catch let error as MarketFailure {
                XCTAssertEqual(error.code, scenario == "denied" ? "HTTP_403" : "INVALID_BOT_SIZE")
            }
        }
    }

    func testCancellationStopsAnIncompleteStream() async {
        let transfer = Task { try await fetch("cancel") }
        await fulfillment(of: [BotArchiveProtocol.started], timeout: 5)
        transfer.cancel()
        do {
            _ = try await transfer.value
            XCTFail("Returned an incomplete archive")
        } catch { XCTAssertTrue(error is CancellationError) }
        await fulfillment(of: [BotArchiveProtocol.stopped], timeout: 5)
    }
}
