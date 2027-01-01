import XCTest
@testable import LingxiCode

final class PersonalBotMarketUpgradeTests: XCTestCase {
    typealias Market = PersonalBotMarketInfo

    private func skill(_ name: String, _ digit: String = "b") -> Market.Skill {
        .init(name: name, sha256: String(repeating: digit, count: 64))
    }

    private var old: Market {
        Market(listingId: "writer", versionId: "v1", releaseDigest: String(repeating: "1", count: 64),
               version: "1.0.0", license: "MIT", skills: [skill("stay"), skill("revise"), skill("unused")],
               resources: [.init(id: "notes", required: false, text: "private"),
                           .init(id: "drop", required: false, text: "old")], examples: [])
    }

    private func next(_ listing: String = "writer", _ version: String = "v2", _ hash: String = "2") -> Market {
        Market(listingId: listing, versionId: version, releaseDigest: String(repeating: hash, count: 64),
               version: "2.0.0", license: "MIT", skills: [skill("stay"), skill("revise", "c"), skill("new")],
               resources: [.init(id: "notes", required: true), .init(id: "another", required: false)], examples: ["Try me"])
    }

    private var local: PersonalBotProfile {
        .init(description: "local summary", persona: "my role", memory: "private memory", model: "provider/model",
              permissionMode: "auto", skillNames: ["local", "market:stay", "market:revise", "market:unused"],
              market: old, revision: 7)
    }

    private func plan(_ market: Market) throws -> PersonalBotMarketUpgrade {
        try PersonalBotMarketUpgrade(current: local, incoming: .init(description: "new summary", persona: "new role",
            skillNames: [], market: market), capabilities: ["chat.read_messages"])
    }

    func testRequiresChoicesAndOnlyKeepsUnchangedGrants() throws {
        let change = try plan(next())
        XCTAssertEqual(change.added, ["market:new"])
        XCTAssertEqual(change.changed, ["market:revise"])
        XCTAssertEqual(change.removed, ["market:unused"])
        XCTAssertEqual(change.addedResources, ["another"])
        XCTAssertEqual(change.required, ["notes"])
        XCTAssertEqual(change.removedResources, ["drop"])
        XCTAssertEqual(change.retainedGrants, ["notes"])
        XCTAssertThrowsError(try change.merge(useReleaseRole: nil, access: true))
        XCTAssertThrowsError(try change.merge(useReleaseRole: true, access: false))
        var expected = local
        expected.market = next()
        expected.market?.resources[0].text = "private"
        expected.skillNames = ["local", "market:stay"]
        XCTAssertEqual(try change.merge(useReleaseRole: false, access: true), expected)
        expected.persona = "new role"
        XCTAssertEqual(try change.merge(useReleaseRole: true, access: true), expected)
    }

    func testRejectsWrongListingReplaysAndPreboundData() {
        var bound = next()
        bound.resources[0].text = "injected"
        for bad in [next("other"), next("writer", "v1"), next("writer", "v2", "1"), bound] {
            XCTAssertThrowsError(try plan(bad))
        }
    }

    func testNewSkillsStayManualAndUnicodeRoleEditsAreVisible() throws {
        let base = Market(listingId: "writer", versionId: "v1", releaseDigest: old.releaseDigest,
                          version: "1.0.0", license: "MIT", skills: [], resources: [], examples: [])
        var release = next()
        release.resources = []
        let change = try PersonalBotMarketUpgrade(current: .init(persona: "e\u{301}", market: base),
            incoming: .init(persona: "é", skillNames: [], market: release), capabilities: [])
        XCTAssertTrue(change.chooseRole)
        XCTAssertFalse(change.ready(useReleaseRole: nil, access: false))
        XCTAssertEqual(try change.merge(useReleaseRole: true, access: false).skillNames, [])
    }
}
