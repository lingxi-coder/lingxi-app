import XCTest

final class UnifiedInboxUITests: XCTestCase {
    func testFriendsListsPrivateChatsAndLeadsToContacts() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX_SEARCH"] = "1"
        app.launch()
        app.selectTab(.friends, timeout: 20)

        let alpha = app.buttons["inbox.row.team:qa-alpha:friend_chat"]
        let beta = app.buttons["inbox.row.team:qa-beta:friend_chat"]
        let channel = app.buttons["inbox.row.team:qa:channel"]
        XCTAssertTrue(alpha.waitForExistence(timeout: 20))
        XCTAssertTrue(beta.exists)
        XCTAssertFalse(channel.exists)
        XCTAssertFalse(app.buttons["inbox.teams"].exists)
        XCTAssertFalse(app.buttons["inbox.toggle-search"].exists)
        XCTAssertFalse(app.textFields["inbox.search"].exists)
        let options = app.buttons["inbox.options"]
        XCTAssertTrue(options.isHittable)
        options.tap()
        XCTAssertTrue(app.buttons["inbox.add-friend"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["inbox.new-conversation"].exists)
        XCTAssertFalse(app.buttons["inbox.workspace"].exists)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)).tap()
        XCTAssertTrue(app.buttons["friends.contacts"].waitForExistence(timeout: 5))
    }
}
