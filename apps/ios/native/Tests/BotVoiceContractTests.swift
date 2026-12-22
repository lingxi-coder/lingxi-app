import Foundation
import XCTest
@testable import LingxiCode

final class BotVoiceContractTests: XCTestCase {
    func testReplyVectors() throws {
        struct Vector: Decodable {
            let version: Int
            let reply, input, state, expected: String
            let available: Bool
        }
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let url = Bundle(for: Self.self).url(forResource: "bot-voice-vectors", withExtension: "json")
            ?? root.appendingPathComponent("packages/teams/contracts/bot-voice-vectors.json")
        let rows = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url))
        XCTAssertFalse(rows.isEmpty)
        for row in rows {
            let result = BotVoiceDelivery.resolve(version: row.version, reply: row.reply, input: row.input,
                                                  state: row.state, available: row.available)
            XCTAssertEqual(result.rawValue, row.expected, row.input)
        }
    }
}
