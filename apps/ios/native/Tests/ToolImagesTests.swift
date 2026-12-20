import XCTest
@testable import LingxiCode

final class ToolImagesTests: XCTestCase {
    func testLiveBatchReplayAndRemoteReference() {
        let bytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
        let image = #"{"type":"image","file":{"type":"image/png","base64":"\#(bytes)"}}"#
        let url = "data:image/png;base64," + bytes
        XCTAssertEqual(ToolImages.parse(tool: "computer", json: image).map(\.url), [url])
        let batch = #"{"results":[{"result":\#(image)},{"result":{"ok":true}},{"result":\#(image)}]}"#
        XCTAssertEqual(ToolImages.parse(tool: "computer", json: batch).map(\.url), [url, url])
        let replay = #"[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"\#(bytes)"}}]"#
        XCTAssertEqual(ToolImages.parse(tool: "computer", json: replay).map(\.url), [url])
        let ref = "00112233-4455-4677-8899-001122334455:e:41:0"
        let remote = #"[{"type":"image","source":{"type":"remote","media_type":"image/png","ref":"\#(ref)"}}]"#
        XCTAssertEqual(ToolImages.parse(tool: "computer", json: remote).map(\.url), [ref])
        XCTAssertTrue(ToolImages.parse(tool: "computer", json: remote.replacingOccurrences(of: ref, with: "https://example.org/")).isEmpty)
        XCTAssertTrue(ToolImages.parse(tool: "Edit", json: image).isEmpty)
        XCTAssertTrue(ToolImages.parse(tool: "computer", json: image.replacingOccurrences(of: "image/png", with: "image/svg+xml")).isEmpty)
    }
}
