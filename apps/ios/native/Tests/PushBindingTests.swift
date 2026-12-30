import Foundation
import XCTest
@testable import LingxiCode

final class PushBindingTests: XCTestCase {
    func testInstallationRequiresExplicitInitializationAndPreservesLogoutTombstone() throws {
        XCTAssertThrowsError(try JSONDecoder().decode(PushInstallationIdentity.self,
            from: Data(#"{"id":"fixture","secret":"fixture","revision":1,"mayBeBound":true}"#.utf8)))
        var identity = PushInstallationIdentity.create()
        XCTAssertFalse(identity.initialized)
        identity.initialized = true
        identity.mayBeBound = false
        let saved = try JSONDecoder().decode(PushInstallationIdentity.self, from: JSONEncoder().encode(identity))
        XCTAssertTrue(saved.initialized)
        XCTAssertFalse(saved.mayBeBound)
    }

    @MainActor
    func testBindingAndBoundedRecovery() async {
        let expired = PushRejection(status: 401, body: Data(#"{"error":{"code":"INVALID_SESSION"}}"#.utf8))
        let gone = PushRejection(status: 409, body: Data(#"{"error":{"code":"INSTALLATION_NOT_INITIALIZED"}}"#.utf8))
        func check(_ initialized: Bool, _ responses: [Error?], _ expected: [String], success: Bool = true,
                   changeOwner: Bool = false) async {
            var trace: [String] = [], request = 0, current = true
            do {
                try await PushBinding.run(initialized: initialized, current: { current },
                                          token: { force in trace.append("token:\(force)"); return force ? "new" : "old" },
                                          markBound: { trace.append("persist") }) { initialize, bearer in
                    trace.append((initialize ? "POST:" : "PUT:") + bearer)
                    if changeOwner { current = false }
                    guard request < responses.count else { XCTFail("Unexpected retry"); throw CancellationError() }
                    defer { request += 1 }
                    if let error = responses[request] { throw error }
                }
                XCTAssertTrue(success)
            } catch {
                XCTAssertFalse(success)
                if changeOwner { XCTAssertTrue(error is CancellationError) }
            }
            XCTAssertEqual(trace, expected)
        }
        let direct = ["token:false", "persist", "PUT:old"]
        await check(false, [nil, nil], ["token:false", "POST:old", "persist", "PUT:old"])
        await check(true, [nil], direct)
        await check(true, [gone, nil, nil], direct + ["POST:old", "PUT:old"])
        await check(true, [gone, nil, gone], direct + ["POST:old", "PUT:old"], success: false)
        await check(true, [expired, expired], direct + ["token:true", "PUT:new"], success: false)
        await check(false, [expired, nil, nil], ["token:false", "POST:old", "token:true", "POST:new", "persist", "PUT:new"])
        await check(false, [nil], ["token:false", "POST:old"], success: false, changeOwner: true)
        await check(true, [expired], direct, success: false, changeOwner: true)
        for status in [401, 429, 503] {
            await check(true, [PushRejection(status: status, body: Data())], direct, success: false)
        }
        let stale = PushRejection(status: 409, body: Data(#"{"error":{"code":"STALE_REGISTRATION"}}"#.utf8))
        await check(true, [stale], direct, success: false)
        await check(true, [URLError(.notConnectedToInternet)], direct, success: false)
    }
}
