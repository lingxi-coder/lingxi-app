import Foundation
import XCTest
@testable import LingxiCode

final class BotReplyPolicyTests: XCTestCase {
    func testSecureDecisionSlotsSeparateAccountsTeamsAndGenerations() throws {
        let id = UUID().uuidString.lowercased()
        let route = BotDecisionRoute(provider: "openai", model: "fast", id: id)
        XCTAssertTrue(route.valid)
        XCTAssertFalse(BotDecisionRoute(provider: "openai", model: "https://other.invalid", id: id).valid)
        let key = try route.account(uid: "one", team: "a", generation: 1, bot: "b")
        XCTAssertNotEqual(key, try route.account(uid: "two", team: "a", generation: 1, bot: "b"))
        XCTAssertNotEqual(key, try route.account(uid: "one", team: "a", generation: 2, bot: "b"))
        XCTAssertNotEqual(key, try route.account(uid: "one", team: "a", generation: 1, bot: "c"))
    }

    func testAddressedQuietHoursCooldownAndProbabilityBoundaries() throws {
        let rules = BotReplyPolicy(keywords: "help，消息", start: "22:00", end: "06:00", zone: "UTC",
                                   cooldown: "20", approval: "uncertain")
        XCTAssertTrue(rules.valid)
        let noon = 12 * 3600000
        func decide(_ t: Int, _ text: String = "", previous: Int? = nil, score: Double? = nil) -> BotVerdict {
            rules.decide(dm: false, addressed: false, text: text, created: t, previous: previous, probability: score)
        }
        XCTAssertEqual(decide(22 * 3600000, "help").reason, "quiet_hours")
        XCTAssertEqual(decide(1).reason, "quiet_hours")
        XCTAssertEqual(decide(noon / 2, "Ｈｅｌｐ").reason, "keyword")
        XCTAssertEqual(decide(noon, "helper").tier, "decline")
        XCTAssertEqual(decide(noon, "收到消息了").tier, "rule")
        XCTAssertEqual(decide(noon, "help", previous: noon - 19999).reason, "cooldown")
        XCTAssertEqual(decide(noon, "help", previous: noon - 20000).reason, "keyword")
        XCTAssertEqual(rules.decide(dm: false, addressed: true, text: "", created: 1, previous: 1).tier, "addressed")
        XCTAssertEqual(rules.decide(dm: true, addressed: false, text: "", created: 1, previous: 1).action, "run")
        XCTAssertEqual(decide(noon, score: 0.299).tier, "decline")
        XCTAssertEqual(decide(noon, score: 0.2996).tier, "may_decline")
        XCTAssertEqual(decide(noon, score: 0.75).tier, "run")
        XCTAssertEqual(decide(noon, score: .nan).tier, "decline")
        XCTAssertTrue(rules.hold(true))
        XCTAssertFalse(rules.hold(false))
        XCTAssertFalse(BotReplyPolicy(start: "24:00", end: "06:00").valid)
        XCTAssertFalse(BotReplyPolicy(low: "0.9").valid)
        XCTAssertFalse(BotReplyPolicy(keywords: String(repeating: "x,", count: 33)).valid)
        XCTAssertFalse(BotReplyPolicy(start: "23:00", end: "06:00", zone: "Not/AZone").valid)
    }
}
