import XCTest

final class UnifiedInboxUITests: XCTestCase {
    func testSearchOpensOnTapAndClosingRestoresAllMessages() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX_SEARCH"] = "1"
        app.launch()

        let toggle = app.buttons["inbox.toggle-search"]
        let search = app.textFields["inbox.search"]
        let alpha = app.buttons["inbox.row.team:qa-alpha:friend_chat"]
        let beta = app.buttons["inbox.row.team:qa-beta:friend_chat"]
        let channel = app.buttons["inbox.row.team:qa:channel"]
        XCTAssertTrue(alpha.waitForExistence(timeout: 20))
        XCTAssertTrue(beta.exists)
        XCTAssertFalse(channel.exists)
        XCTAssertTrue(toggle.exists)
        XCTAssertFalse(search.exists)

        toggle.tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.typeText("Alpha")
        XCTAssertTrue(alpha.exists)
        XCTAssertFalse(beta.exists)
        XCTAssertFalse(channel.exists)

        toggle.tap()
        XCTAssertTrue(beta.waitForExistence(timeout: 5))
        XCTAssertTrue(alpha.exists)
        XCTAssertFalse(channel.exists)
        XCTAssertFalse(search.exists)
    }

    func testMessagesCanOpenAndReturnFromProjects() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launch()
        let options = app.buttons["inbox.options"]
        let searchToggle = app.buttons["inbox.toggle-search"]
        let search = app.textFields["inbox.search"]
        XCTAssertTrue(searchToggle.waitForExistence(timeout: 20))
        XCTAssertFalse(search.exists)
        searchToggle.tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.typeText("Example")
        searchToggle.tap()
        XCTAssertFalse(search.exists)
        let workspace = app.buttons["inbox.workspace"]
        XCTAssertTrue(options.exists)
        XCTAssertFalse(app.textViews["composer.input"].exists)
        options.tap()
        XCTAssertTrue(workspace.waitForExistence(timeout: 5))
        workspace.tap()
        XCTAssertTrue(app.buttons["drawer.entry.projects"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        XCTAssertFalse(search.exists)
    }
}
