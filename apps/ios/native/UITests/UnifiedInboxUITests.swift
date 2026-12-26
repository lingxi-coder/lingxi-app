import XCTest

final class UnifiedInboxUITests: XCTestCase {
    func testPrivateChatsKeepsMoreWithoutTeamsOrSearch() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX_SEARCH"] = "1"
        app.launch()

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
        XCTAssertTrue(app.buttons["inbox.new-conversation"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["inbox.workspace"].exists)
    }

    func testPrivateChatsCanOpenAndReturnFromWorkspace() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launch()
        let options = app.buttons["inbox.options"]
        let workspace = app.buttons["inbox.workspace"]
        XCTAssertTrue(options.waitForExistence(timeout: 20))
        XCTAssertFalse(app.textViews["composer.input"].exists)
        options.tap()
        XCTAssertTrue(workspace.waitForExistence(timeout: 5))
        workspace.tap()
        XCTAssertTrue(app.buttons["drawer.entry.projects"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["inbox.teams"].exists)
        XCTAssertFalse(app.buttons["inbox.toggle-search"].exists)
    }
}
