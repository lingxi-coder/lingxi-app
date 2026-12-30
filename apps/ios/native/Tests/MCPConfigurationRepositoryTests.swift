import XCTest
@testable import LingxiCode

@MainActor
final class MCPConfigurationRepositoryTests: XCTestCase {
    func testOnlyTheScopedServerMapIsPartOfTheCatalog() throws {
        let cache = MCPCatalogCache()
        func names(_ raw: String, scope: String = "project") throws -> [String] {
            let snapshot = ["scopes": [["scope": "project", "raw_json": raw]]]
            let data = try JSONSerialization.data(withJSONObject: snapshot)
            return cache.read(generation: 1, document: String(decoding: data, as: UTF8.self), scope: scope).names
        }
        let wrapped = #"{"mcpServers":{"demo":{"command":"echo"}}}"#
        XCTAssertEqual(try names(wrapped), ["demo"])
        XCTAssertTrue(try names(wrapped, scope: "user").isEmpty)
        XCTAssertTrue(try names(#"{"demo":{"command":"echo"}}"#).isEmpty)
        XCTAssertTrue(try names(#"{"permissions":{},"mcpServers":false}"#).isEmpty)
        XCTAssertTrue(try names("bad json").isEmpty)
        let invalid = ["scopes": [["scope": "project", "raw_json": #"{"demo":{"command":"echo"}}"#]]]
        XCTAssertEqual(MCPDeepLinkSelection.resolve(name: "demo", requestedScope: nil, snapshot: invalid), .missing)
    }
}
