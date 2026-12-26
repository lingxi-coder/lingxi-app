import XCTest

/// Run against the public StoreRelease or FullRelease app on a device.
/// No account, data-provider connection, or live Bot is needed for these routing checks.
final class ConversationDataReleaseUITests: XCTestCase {
    func testLegacyAppLinksStayClosedAndChatNavigationWorks() throws {
        #if DEBUG
        throw XCTSkip("This test exercises the public distribution.")
        #else
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)"]
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launch()
        let chat = app.scrollViews["conversation.message-list"].firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 40))
        app.openMainNavigation(timeout: 20)
        XCTAssertTrue(app.buttons["tab.bots"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["tab.teams"].firstMatch.exists)
        XCTAssertFalse(app.buttons["tab.apps"].exists)
        XCTAssertFalse(app.buttons["tab.datasets"].exists)
        snapshot(app, "Public navigation")
        app.buttons["tab.chats"].firstMatch.tap()
        XCTAssertTrue(chat.waitForExistence(timeout: 15))

        for link in ["lingxi://apps/app-1", "lingxi://market/app-1",
                     "lingxi://extensions/plugin/local-app-builder"] {
            try open(link, in: app)
            XCTAssertTrue(chat.waitForExistence(timeout: 10))
            XCTAssertTrue(app.buttons["navigation.open"].firstMatch.waitForExistence(timeout: 10))
            XCTAssertFalse(app.descendants(matching: .any)["apps.page"].exists)
            XCTAssertFalse(app.buttons["apps.market.open"].exists)
            XCTAssertFalse(app.descendants(matching: .any)["app-runtime"].exists)
        }
        snapshot(app, "Chat after legacy routes")
        // Positive control distinguishes actual URL delivery from ignored test requests.
        try open("lingxi://settings/general", in: app)
        XCTAssertTrue(app.navigationBars["通用"].waitForExistence(timeout: 20))
        snapshot(app, "General settings link")
        #endif
    }

    private func open(_ link: String, in app: XCUIApplication) throws {
        app.open(try XCTUnwrap(URL(string: link)))
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let confirmation = springboard.alerts.buttons.matching(
            NSPredicate(format: "label IN %@", ["Open", "打开"])).firstMatch
        if confirmation.waitForExistence(timeout: 2) { confirmation.tap() }
        app.activate()
        XCTAssertEqual(app.state, .runningForeground)
    }

    private func snapshot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
