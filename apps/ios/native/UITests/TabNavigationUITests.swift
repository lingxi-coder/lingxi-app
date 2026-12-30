import UIKit
import XCTest

enum ShellTab: String, CaseIterable {
    case chats, projects, teams, friends, bots, cron, notifications, settings
    var identifier: String { "tab." + rawValue }
}

extension XCUIApplication {
    /// Keep real account, push, and background services out of simulator fixtures.
    func isolateSimulatorServices() {
        launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
    }

    func openMainNavigation(timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        if buttons[ShellTab.chats.identifier].firstMatch.isHittable { return }
        let open = buttons["navigation.open"].firstMatch
        guard open.waitForExistence(timeout: timeout) else {
            XCTFail("Drawer trigger did not appear. " + debugDescription, file: file, line: line)
            return
        }
        open.tap()
    }

    @discardableResult
    func selectTab(_ tab: ShellTab, timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        openMainNavigation(timeout: timeout, file: file, line: line)
        let button = buttons[tab.identifier].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: timeout), debugDescription, file: file, line: line)
        button.tap()
        return button
    }

    func openSettingsTab(timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        let gear = buttons["settings.gear"].firstMatch
        // The offscreen drawer already contains tab.settings during launch.
        // Wait for an actionable entry on the actual foreground screen.
        let drawer = buttons["navigation.open"].firstMatch
        let settings = buttons[ShellTab.settings.identifier].firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            [gear, drawer, settings].contains { $0.exists && $0.isHittable }
        }, object: nil)
        guard XCTWaiter.wait(for: [ready], timeout: timeout) == .completed else {
            XCTFail("Settings entry did not appear. " + debugDescription, file: file, line: line)
            return
        }
        if gear.exists && gear.isHittable { gear.tap() }
        else { selectTab(.settings, timeout: timeout, file: file, line: line) }
    }

    func settingsPageBackButton() -> XCUIElement {
        let wideBack = buttons["settings.back"].firstMatch
        return wideBack.exists ? wideBack : navigationBars.buttons["BackButton"].firstMatch
    }

    func openBotsTab(timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        if !buttons["navigation.open"].firstMatch.isHittable && !buttons["tab.bots"].firstMatch.isHittable {
            navigationBars.buttons.firstMatch.tap()
        }
        selectTab(.bots, timeout: timeout, file: file, line: line)
    }
}

final class TabNavigationUITests: XCTestCase {
    private var app: XCUIApplication!
    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = UIDevice.current.userInterfaceIdiom == .pad ? .landscapeLeft : .portrait
        app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.isolateSimulatorServices()
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)"]
        app.launch()
        XCTAssertTrue(app.buttons["inbox.options"].waitForExistence(timeout: 20), app.debugDescription)
    }

    func testTabletRotationPreservesTheSelectedDestination() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        app.selectTab(.notifications)
        let row = app.buttons["tab.notifications"].firstMatch
        XCTAssertTrue(row.isSelected)
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(app.descendants(matching: .any)["notifications.list"].firstMatch.waitForExistence(timeout: 10))
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.isSelected)
    }

    func testDrawerAccountOpensSignInAndReturnsToNotifications() {
        app.selectTab(.notifications)
        app.openMainNavigation()
        let account = app.buttons["navigation.account"]
        XCTAssertTrue(account.waitForExistence(timeout: 8))
        XCTAssertEqual(account.label, "登录灵犀账户")
        account.tap()

        XCTAssertTrue(app.textFields["account.email"].waitForExistence(timeout: 8))
        app.settingsPageBackButton().tap()
        XCTAssertTrue(app.descendants(matching: .any)["notifications.list"].firstMatch.waitForExistence(timeout: 8))
    }

    func testProjectConversationReturnsToTheProject() {
        app.selectTab(.projects)
        app.buttons["projects.create"].tap()
        app.buttons["新建本地项目"].tap()
        let alert = app.alerts.firstMatch
        alert.textFields.firstMatch.tap()
        alert.textFields.firstMatch.typeText("Drawer " + UUID().uuidString.prefix(8))
        alert.buttons["创建"].tap()
        let newChat = app.buttons["project.new-session"].firstMatch
        XCTAssertTrue(newChat.waitForExistence(timeout: 15), app.debugDescription)
        app.buttons["project.terminal"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["terminal.root"].firstMatch.waitForExistence(timeout: 12))
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(newChat.waitForExistence(timeout: 10))
        newChat.tap()
        XCTAssertTrue(app.textViews["composer.input"].waitForExistence(timeout: 15), app.debugDescription)
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(newChat.waitForExistence(timeout: 10), app.debugDescription)
    }

    func testEightSectionsOpenTheirPages() {
        let compact = app.windows.firstMatch.frame.width < 840
        let titleButton = app.buttons["navigation.open"].firstMatch
        func assertTitle(_ title: String) {
            if compact {
                XCTAssertTrue(titleButton.waitForExistence(timeout: 12), app.debugDescription)
                XCTAssertEqual(titleButton.label, title)
                XCTAssertTrue(titleButton.wait(for: \.isHittable, toEqual: true, timeout: 5))
            } else {
                XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 12), app.debugDescription)
            }
        }

        assertTitle("私聊")
        app.openMainNavigation()
        let rows = ShellTab.allCases.map { app.buttons[$0.identifier].firstMatch }
        XCTAssertTrue(rows.allSatisfy(\.exists))
        XCTAssertEqual(rows.map { $0.frame.minY }, rows.map { $0.frame.minY }.sorted())
        XCTAssertFalse(app.buttons["navigation.teams.home"].exists)
        XCTAssertFalse(app.tabBars.firstMatch.exists)
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Main navigation"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        let teams = app.buttons["tab.teams"]
        let home = app.buttons["navigation.teams.home"]
        teams.tap()
        XCTAssertTrue(home.waitForExistence(timeout: 5))
        teams.tap()
        XCTAssertFalse(home.exists)
        teams.tap()
        home.tap()
        XCTAssertTrue(app.descendants(matching: .any)["teams.signedout"].firstMatch.waitForExistence(timeout: 10), app.debugDescription)
        assertTitle("团队")
        let titles: [(ShellTab, String)] = [
            (.projects, "项目"), (.friends, "好友"), (.bots, "远程控制器"), (.cron, "定时任务"), (.notifications, "通知")
        ]
        for (section, title) in titles {
            app.selectTab(section)
            assertTitle(title)
        }
        app.selectTab(.settings)
        XCTAssertTrue(app.descendants(matching: .any)["settings.root"].firstMatch.waitForExistence(timeout: 10))
        assertTitle("设置")
        app.selectTab(.chats)
        XCTAssertTrue(app.buttons["inbox.options"].waitForExistence(timeout: 10))
    }

    func testCompactDrawerUsesTheEdgeAndDismissesFromTheBackdrop() throws {
        try XCTSkipUnless(app.windows.firstMatch.frame.width < 840)
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        let projects = app.buttons["tab.projects"].firstMatch
        XCTAssertTrue(projects.waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["inbox.options"].waitForExistence(timeout: 5))
        XCTAssertFalse(projects.isHittable)
    }

    func testTeamsAndWorkspaceReturnToMessages() {
        app.selectTab(.teams)
        app.buttons["navigation.teams.home"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["teams.signedout"].firstMatch.waitForExistence(timeout: 12))
        app.selectTab(.chats)
        let options = app.buttons["inbox.options"]
        XCTAssertTrue(options.waitForExistence(timeout: 12))
        options.tap()
        app.buttons["inbox.workspace"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["drawer.search"].firstMatch.waitForExistence(timeout: 12))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(options.waitForExistence(timeout: 12))
    }

    func testNewConversationWorksFromTheEmptyInboxAndKeepsItsDraft() {
        app.buttons["inbox.options"].tap()
        app.buttons["inbox.new-conversation"].tap()
        let input = app.textViews["composer.input"]
        XCTAssertTrue(input.waitForExistence(timeout: 15))
        input.tap()
        input.typeText("drawer draft")
        app.buttons["settings.gear"].tap()
        app.buttons["settings.done"].tap()
        XCTAssertEqual(input.value as? String, "drawer draft")
    }

    private func dismissTabletKeyboard() {
        let dismiss = app.keyboards.buttons["隐藏键盘"].firstMatch
        if dismiss.isHittable { dismiss.tap() }
        // UIKit keeps a zero-height keyboard in the accessibility tree.
        XCTAssertTrue(app.buttons["tab.chats"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 8), app.debugDescription)
    }

    func testSettingsAccountDraftSurvivesSidebarNavigation() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        // Nested editors have no drawer gesture. These paths require a persistent sidebar.
        try XCTSkipUnless(min(app.windows.firstMatch.frame.width, app.windows.firstMatch.frame.height) >= 840,
                          "Run this sidebar scenario on a 13-inch iPad in portrait")
        app.selectTab(.settings)
        let account = app.buttons["settings.page.account"].firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 8))
        account.tap()
        let email = app.textFields["account.email"]
        XCTAssertTrue(email.waitForExistence(timeout: 8))
        email.tap()
        email.typeText("drawer@example.test")
        dismissTabletKeyboard()
        app.selectTab(.projects)
        app.selectTab(.settings)
        XCTAssertTrue(email.waitForExistence(timeout: 8))
        XCTAssertEqual(email.value as? String, "drawer@example.test")
    }

    func testCronShortcutKeepsTheEditedTaskUntilDiscardIsConfirmed() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        // Nested editors have no drawer gesture. These paths require a persistent sidebar.
        try XCTSkipUnless(min(app.windows.firstMatch.frame.width, app.windows.firstMatch.frame.height) >= 840,
                          "Run this sidebar scenario on a 13-inch iPad in portrait")
        let name = app.textFields["任务名称"]
        app.selectTab(.cron)
        app.buttons["cron.add"].tap()
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        name.tap()
        name.typeText("Drawer draft")
        dismissTabletKeyboard()
        func openWorkspaceShortcut() {
            app.selectTab(.chats)
            app.buttons["inbox.options"].tap()
            app.buttons["inbox.workspace"].tap()
            app.buttons["drawer.entry.cron"].tap()
            XCTAssertTrue(app.alerts.firstMatch.waitForExistence(timeout: 8))
        }
        openWorkspaceShortcut()
        app.alerts.buttons["继续编辑"].tap()
        app.selectTab(.cron)
        XCTAssertEqual(name.value as? String, "Drawer draft")
        openWorkspaceShortcut()
        app.alerts.buttons["放弃"].tap()
        XCTAssertTrue(app.buttons["cron.add"].waitForExistence(timeout: 10))
        XCTAssertFalse(name.exists)
    }

    func testNotificationSettingsReturnToTheirSource() {
        app.selectTab(.notifications)
        app.buttons["settings.gear"].tap()
        app.buttons["settings.done"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["notifications.list"].firstMatch.waitForExistence(timeout: 10))
    }
}
