import XCTest

@testable import LingxiCode

/// Spec §8.6 shell logic against the shared vectors (`mobile.drawerAvailable`, `.tabForLink`,
/// `.tabBadgeText`, `.botsBadgeCount`, `.settingsJump`, and `links.tabForLink` of the Friends vectors).
/// Android runs the same rows in `TabLogicTest`.
final class TabLogicTests: XCTestCase {
    func testOnlyPrimaryRootsOfferTheCompactDrawer() throws {
        for row in try MobileVectors.rows("mobile", "drawerAvailable") {
            let tab = try XCTUnwrap(AppTab(rawValue: row["tab"] as? String ?? ""))
            let result = TabLogic.drawerAvailable(tab: tab, depth: try XCTUnwrap(row["depth"] as? Int), covered: try XCTUnwrap(row["covered"] as? Bool))
            XCTAssertEqual(result, row["expect"] as? Bool, "\(row)")
        }
    }

    func testTabForLinkMatchesTheSharedRows() throws {
        let rows = try MobileVectors.rows("mobile", "tabForLink")
        XCTAssertEqual(rows.count, 21)
        for row in rows {
            let route = try XCTUnwrap(row["route"] as? String)
            XCTAssertEqual(TabLogic.tabForLink(route).rawValue, row["expect"] as? String, "route '\(route)'")
        }
    }

    /// D16: Friends links open the Friends tab (`links.tabForLink` of `friends-vectors.json`); `friends/...` is no route.
    func testTabForLinkMatchesTheFriendsRows() throws {
        let rows = try FriendsVectors.rows("links", "tabForLink")
        XCTAssertEqual(rows.count, 14)
        for row in rows {
            let route = try XCTUnwrap(row["route"] as? String)
            XCTAssertEqual(TabLogic.tabForLink(route).rawValue, row["expect"] as? String, "route '\(route)'")
        }
    }

    func testEverySectionIsInOneDrawerGroupOrTheFooter() {
        XCTAssertEqual(AppTabGroup.allCases.map(\.tabs), [[.chat, .code, .cron], [.messages, .friends, .teams], [.bots]])
        XCTAssertEqual(AppTab(rawValue: "messages"), .messages)
        XCTAssertNil(AppTab.messages.mode)
        XCTAssertEqual(AppTab.allCases.filter(\.usesFriendsWorkspace), [.messages, .friends])
        XCTAssertEqual(Set(AppTab.allCases).subtracting(AppTabGroup.allCases.flatMap(\.tabs)), [.settings, .notifications])
        XCTAssertNil(AppTab(rawValue: "chats"))
    }

    func testLinkTargetsMapToTabs() {
        XCTAssertEqual(LinkTarget.chat.tab, .chat)
        XCTAssertEqual(LinkTarget.code.tab, .code)
        XCTAssertEqual(LinkTarget.bots.tab, .bots)
        XCTAssertEqual(LinkTarget.teams.tab, .teams)
        XCTAssertEqual(LinkTarget.friends.tab, .friends)
        XCTAssertEqual(LinkTarget.settings.tab, .settings)
        XCTAssertNil(LinkTarget.stay.tab)
        XCTAssertNil(LinkTarget.none.tab)
    }

    /// Every route the canonical parser accepts has a destination; a 'remote' link needs three parts.
    func testTabForLinkCoversTheCanonicalParserGrammar() throws {
        let urls: [(String, LinkTarget)] = [
            ("lingxi://session/abc?mode=code", .chat),
            ("lingxi://new", .chat),
            ("lingxi://project/p1", .code),
            ("lingxi://settings/account", .settings),
            ("lingxi://provider/p1", .settings),
            ("lingxi://extensions/mcp/x", .settings),
            ("lingxi://terminal/interactive", .chat),
            ("lingxi://apps/a1", .chat),
            ("lingxi://market/m1", .chat),
            ("lingxi://cron/job/j1", .cron),
            ("lingxi://cron/run/r1", .cron),
            ("lingxi://runtime/agent/r1", .chat),
            ("lingxi://remote/host1/session1", .bots),
            ("lingxi://team/inbox", .teams),
            ("lingxi://friend/requests", .friends),
            ("lingxi://friend/chat?uid=Hk3xQ9vR2mT7wL1pZ8cN4aB0cD2e", .friends),
            ("lingxi://friend/add?code=aB0_aB0_aB0_aB0_aB0_aB0_aB0_aB0-", .friends),
            ("lingxi://import/provider#payload=%7B%7D", .stay),
        ]
        XCTAssertNil(CanonicalDeepLink.parse("lingxi://session/abc"), "session links require their fixed mode")
        for (raw, expected) in urls {
            let link = try XCTUnwrap(CanonicalDeepLink.parse(raw), raw)
            XCTAssertEqual(TabLogic.tabForLink(link.route), expected, raw)
        }
    }

    func testTabBadgeTextMatchesTheSharedRows() throws {
        let rows = try MobileVectors.rows("mobile", "tabBadgeText")
        XCTAssertEqual(rows.count, 7)
        for row in rows {
            let count = try XCTUnwrap(row["n"] as? Int)
            XCTAssertEqual(TabLogic.tabBadgeText(count), row["expect"] as? String, "n = \(count)")
        }
    }

    func testBotsBadgeCountSumsTheWaitingThreads() throws {
        let vector = try XCTUnwrap(try MobileVectors.section("mobile", "botsBadgeCount") as? [String: Any])
        let bots = try XCTUnwrap(vector["input"] as? [[String: Any]])
        let waiting = bots.map { $0["waitingThreads"] as? Int ?? 0 }
        XCTAssertEqual(TabLogic.botsBadgeCount(waitingThreads: waiting), vector["expect"] as? Int)
        XCTAssertEqual(TabLogic.botsBadgeCount(waitingThreads: [4, -2, 1]), 5, "negative counts are zero")
        XCTAssertEqual(TabLogic.botsBadgeCount(waitingThreads: []), 0)
    }

    func testWideBreakpointIsEightHundredFortyPoints() {
        XCTAssertFalse(TabLogic.isWide(width: 839.5))
        XCTAssertTrue(TabLogic.isWide(width: 840))
        XCTAssertTrue(TabLogic.isWide(width: 1366))
        XCTAssertFalse(TabLogic.isWide(width: 0))
    }

    func testSettingsJumpTracesMatchTheSharedRows() throws {
        let cases = try MobileVectors.rows("mobile", "settingsJump")
        XCTAssertEqual(cases.count, 8)
        for testCase in cases {
            let name = testCase["name"] as? String ?? "?"
            let trace = try XCTUnwrap(testCase["trace"] as? [[String: Any]], name)
            var state = SettingsJumpState<String>(root: "main")
            for (index, step) in trace.enumerated() {
                let event = try Self.event(try XCTUnwrap(step["event"] as? [String: Any], name))
                let result = state.reduced(by: event)
                state = result.state
                let context = "\(name) #\(index + 1)"
                XCTAssertEqual(state.stack, step["stack"] as? [String], "\(context): stack")
                XCTAssertEqual(state.origin?.rawValue, step["origin"] as? String, "\(context): origin")
                XCTAssertEqual(result.leaveTo?.rawValue, step["leaveTo"] as? String, "\(context): leaveTo")
            }
        }
    }

    func testReducedDoesNotMutateItsReceiver() {
        let state = SettingsJumpState<String>(root: "main", stack: ["account"], origin: .chat)
        let result = state.reduced(by: .back)
        XCTAssertEqual(state.stack, ["account"])
        XCTAssertEqual(state.origin, .chat)
        XCTAssertEqual(result.leaveTo, .chat)
        XCTAssertEqual(result.state.stack, [])
        XCTAssertNil(result.state.origin)
    }

    private static func event(_ raw: [String: Any]) throws -> SettingsJumpState<String>.Event {
        let origin = (raw["origin"] as? String).flatMap(AppTab.init(rawValue:))
        switch raw["type"] as? String {
        case "jump": return .jump(try XCTUnwrap(raw["page"] as? String), origin: origin)
        case "push": return .push(try XCTUnwrap(raw["page"] as? String))
        case "back": return .back
        case "userSelectedTab": return .userSelectedTab
        default: throw MobileVectors.VectorError.missing("settingsJump event \(raw)")
        }
    }
}
