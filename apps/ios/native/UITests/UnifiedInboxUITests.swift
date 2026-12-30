import XCTest

final class UnifiedInboxUITests: XCTestCase {
    override func setUp() {
        super.setUp()
        // A previous rotation test can leave the device in landscape while the app stays portrait.
        XCUIDevice.shared.orientation = .portrait
    }

    func testPrivateChatsCentersLoadingAndSeparatesNavigationActions() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX_LOADING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX_SEARCH"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)"]
        app.launch()
        app.selectTab(.messages, timeout: 20)

        let progress = app.descendants(matching: .any)["inbox.loading"].firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 20), app.debugDescription)
        let bar = app.navigationBars["Messages"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5), app.debugDescription)
        let options = bar.buttons["inbox.options"]
        XCTAssertTrue(options.isHittable)
        let list = app.collectionViews["inbox.list"].frame
        let content = CGRect(x: bar.frame.minX, y: bar.frame.maxY,
                             width: bar.frame.width, height: list.maxY - bar.frame.maxY)
        XCTAssertEqual(progress.frame.midX, content.midX, accuracy: 4)
        XCTAssertEqual(progress.frame.midY, content.midY, accuracy: 32)
        XCTAssertFalse(app.descendants(matching: .any)["inbox.empty"].firstMatch.exists)
        XCTAssertFalse(app.descendants(matching: .any)["inbox.connection"].firstMatch.exists)
        if app.windows.firstMatch.frame.width < 840 {
            let drawer = bar.buttons["navigation.open"]
            let title = bar.staticTexts["Messages"].firstMatch
            XCTAssertTrue(drawer.isHittable)
            XCTAssertTrue(title.exists)
            XCTAssertLessThan(drawer.frame.maxX, title.frame.minX)
            XCTAssertGreaterThan(options.frame.minX, title.frame.maxX)
            XCTAssertEqual(drawer.frame.midY, options.frame.midY, accuracy: 2)
            XCTAssertEqual(title.frame.midX, bar.frame.midX, accuracy: 4)
        }
    }

    func testConnectionStatusBelongsToTheList() {
        for online in [true, false] {
            let app = XCUIApplication()
            app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
            app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
            app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
            app.launchEnvironment["LINGXI_UI_TEST_INBOX_SEARCH"] = "1"
            app.launchEnvironment["LINGXI_UI_TEST_INBOX_ONLINE"] = online ? "1" : "0"
            app.launchArguments = ["-AppleLanguages", "(en)", "-theme", online ? "light" : "dark"]
            app.launch()
            app.selectTab(.messages, timeout: 20)

            let status = app.descendants(matching: .any)["inbox.connection"].firstMatch
            let firstChat = app.buttons["inbox.row.team:qa-alpha:friend_chat"]
            XCTAssertTrue(firstChat.waitForExistence(timeout: 20), app.debugDescription)
            XCTAssertEqual(status.label, online ? "Online" : "Offline · Saved conversations")
            XCTAssertLessThanOrEqual(status.frame.maxY, firstChat.frame.minY)
            XCTAssertTrue(firstChat.isHittable)
            let screenshot = XCTAttachment(screenshot: app.screenshot())
            screenshot.name = online ? "Private chats online" : "Private chats offline"
            screenshot.lifetime = .keepAlways
            add(screenshot)
            app.terminate()
        }
    }

    func testMessagesListsPrivateChatsAndLeadsToContacts() {
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX_SEARCH"] = "1"
        app.launch()
        app.selectTab(.messages, timeout: 20)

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
        app.buttons["inbox.search-menu"].tap()
        let search = app.textFields["inbox.search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("ALP")
        XCTAssertTrue(beta.waitForNonExistence(timeout: 5))
        XCTAssertTrue(alpha.exists)
        XCTAssertFalse(channel.exists)
        app.buttons["inbox.close-search"].tap()
        XCTAssertTrue(beta.waitForExistence(timeout: 5))
        XCTAssertFalse(search.exists)
        XCTAssertTrue(app.buttons["friends.contacts"].waitForExistence(timeout: 5))
        app.buttons["friends.contacts"].tap()
        XCTAssertTrue(app.collectionViews["friends.list"].waitForExistence(timeout: 5))
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(alpha.waitForExistence(timeout: 5))

        app.selectTab(.friends)
        XCTAssertTrue(app.descendants(matching: .any)["friends.signedout"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(alpha.exists)
        app.selectTab(.messages)
        XCTAssertTrue(alpha.waitForExistence(timeout: 5))
    }
}
