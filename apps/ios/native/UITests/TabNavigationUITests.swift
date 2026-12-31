import UIKit
import XCTest

enum ShellTab: String, CaseIterable {
    /// In drawer order; the last two share the footer.
    case chat, code, cron, messages, friends, teams, bots, settings, notifications
    var identifier: String { "tab." + rawValue }
}

extension XCUIApplication {
    /// Keep real account, push, and background services out of simulator fixtures.
    func isolateSimulatorServices() {
        launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
    }

    // The Chat and Code lists stay in the hierarchy while another section covers them, so `firstMatch` may find them first.
    /// The list of the page on screen, when that is not the Chat or Code list.
    var pageList: XCUIElement {
        collectionViews.matching(NSPredicate(format: "NOT (identifier IN %@)", ["home.chat", "home.code"])).firstMatch
    }

    /// The search field of the page on screen, when that is not the Chat or Code list.
    var pageSearchField: XCUIElement {
        let home = ["搜索会话", "搜尋會話", "Search sessions", "会話を検索", "대화 검색", "搜索会话和项目", "搜尋會話和專案", "Search sessions and projects", "会話とプロジェクトを検索", "대화 및 프로젝트 검색"]
        return searchFields.matching(NSPredicate(format: "NOT (placeholderValue IN %@)", home)).firstMatch
    }

    func openMainNavigation(timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        if buttons[ShellTab.chat.identifier].firstMatch.isHittable { return }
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

    func selectChatMenuAction(_ identifier: String, timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        let menu = buttons["conversation.summary-menu"].firstMatch
        XCTAssertTrue(menu.wait(for: \.isHittable, toEqual: true, timeout: timeout), debugDescription, file: file, line: line)
        menu.tap()
        let action = buttons[identifier].firstMatch
        if identifier == "settings.gear", UIDevice.current.userInterfaceIdiom == .phone {
            // The last row may be clipped. XCTest can fail just querying
            // its hit point until the menu has scrolled.
            XCTAssertTrue(action.waitForExistence(timeout: timeout), file: file, line: line)
            if action.frame.midY > frame.midY {
                let tools = buttons["conversation.summary.category.tools"].firstMatch
                if tools.exists && tools.isHittable { tools.swipeUp() }
            }
        } else {
            XCTAssertTrue(action.wait(for: \.isHittable, toEqual: true, timeout: timeout), debugDescription, file: file, line: line)
        }
        action.tap()
    }

    func openSettingsTab(timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        let chatMenu = buttons["conversation.summary-menu"].firstMatch
        let gear = buttons["settings.gear"].firstMatch
        // The offscreen drawer already contains tab.settings during launch.
        // Wait for an actionable entry on the actual foreground screen.
        let drawer = buttons["navigation.open"].firstMatch
        let settings = buttons[ShellTab.settings.identifier].firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            [chatMenu, gear, drawer, settings].contains { $0.exists && $0.isHittable }
        }, object: nil)
        guard XCTWaiter.wait(for: [ready], timeout: timeout) == .completed else {
            XCTFail("Settings entry did not appear. " + debugDescription, file: file, line: line)
            return
        }
        if chatMenu.exists && chatMenu.isHittable {
            selectChatMenuAction("settings.gear", timeout: timeout, file: file, line: line)
        } else if gear.exists && gear.isHittable {
            gear.tap()
        } else {
            selectTab(.settings, timeout: timeout, file: file, line: line)
        }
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
        XCTAssertTrue(app.buttons["home.new-session"].waitForExistence(timeout: 20), app.debugDescription)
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

    func testDrawerAccountOpensSettings() {
        app.selectTab(.notifications)
        app.openMainNavigation()
        let account = app.buttons["tab.settings"].firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 8))
        XCTAssertEqual(account.label, "登录灵犀账户")
        account.tap()

        XCTAssertTrue(app.descendants(matching: .any)["settings.root"].firstMatch.waitForExistence(timeout: 8))
    }

    /// Leaves the new project's page open and returns its "new session" button.
    private func createProject() -> XCUIElement {
        app.selectTab(.code)
        app.buttons["home.more"].firstMatch.tap()
        app.buttons["projects.create"].firstMatch.tap()
        let alert = app.alerts.firstMatch
        alert.textFields.firstMatch.tap()
        alert.textFields.firstMatch.typeText("Drawer " + UUID().uuidString.prefix(8))
        alert.buttons["创建"].tap()
        let newChat = app.buttons["project.new-session"].firstMatch
        XCTAssertTrue(newChat.waitForExistence(timeout: 15), app.debugDescription)
        return newChat
    }

    func testProjectConversationReturnsToTheProject() {
        let newChat = createProject()
        app.buttons["project.terminal"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["terminal.root"].firstMatch.waitForExistence(timeout: 12))
        app.navigationBars.buttons["BackButton"].firstMatch.tap()
        XCTAssertTrue(newChat.waitForExistence(timeout: 10))
        newChat.tap()
        XCTAssertTrue(app.textViews["composer.input"].waitForExistence(timeout: 15), app.debugDescription)
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(newChat.waitForExistence(timeout: 10), app.debugDescription)
    }

    func testEverySectionOpensItsPage() {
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

        assertTitle("Chat")
        app.openMainNavigation()
        let rows = ShellTab.allCases.map { app.buttons[$0.identifier].firstMatch }
        XCTAssertTrue(rows.allSatisfy(\.exists))
        let tops = rows.dropLast(2).map { $0.frame.minY }
        XCTAssertEqual(tops, tops.sorted())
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
            (.code, "Code"), (.messages, "私聊"), (.friends, "好友"), (.bots, "Bots"), (.cron, "定时任务"), (.notifications, "通知")
        ]
        for (section, title) in titles {
            app.selectTab(section)
            assertTitle(title)
        }
        app.selectTab(.settings)
        XCTAssertTrue(app.descendants(matching: .any)["settings.root"].firstMatch.waitForExistence(timeout: 10))
        assertTitle("设置")
        app.selectTab(.chat)
        XCTAssertTrue(app.buttons["home.new-session"].waitForExistence(timeout: 10))
    }

    func testBotsSwitchesBetweenLocalAndRemoteWhileSignedOut() {
        app.openBotsTab()
        let sources = app.segmentedControls["bots.source"].firstMatch
        XCTAssertTrue(sources.waitForExistence(timeout: 8), app.debugDescription)
        let local = sources.buttons.element(boundBy: 0)
        let remote = sources.buttons.element(boundBy: 1)
        XCTAssertTrue(local.isSelected)
        remote.tap()
        XCTAssertTrue(remote.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertFalse(app.buttons["bots.local.new"].firstMatch.isHittable)
        local.tap()
        XCTAssertTrue(app.buttons["bots.local.new"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 5))
    }

    func testPersonalBotEditorKeepsItsDraftAndOpensTheBotsProject() {
        app.openBotsTab()
        let create = app.buttons["bots.local.new"].firstMatch
        XCTAssertTrue(create.waitForExistence(timeout: 8), app.debugDescription)
        create.tap()
        let field = app.textFields["bots.local.name"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        let name = "Bot " + UUID().uuidString.prefix(8)
        field.tap()
        field.typeText(name)
        app.buttons["bots.local.cancel"].firstMatch.tap()
        let stay = app.buttons["继续编辑"].firstMatch
        XCTAssertTrue(stay.waitForExistence(timeout: 5))
        stay.tap()
        XCTAssertEqual(field.value as? String, name)
        app.buttons["bots.local.save"].firstMatch.tap()
        let project = app.buttons["bots.local.project"].firstMatch
        XCTAssertTrue(project.wait(for: \.isHittable, toEqual: true, timeout: 12), app.debugDescription)
        XCTAssertTrue(app.buttons["bots.local.newChat"].firstMatch.exists)
        for action in ["delegate", "team", "market"] {
            let button = app.buttons["bots.local.\(action)"].firstMatch
            if !button.exists { app.swipeUp() }
            XCTAssertTrue(button.waitForExistence(timeout: 3), app.debugDescription)
        }
        if !project.isHittable { app.swipeDown() }
        app.buttons["bots.local.edit"].firstMatch.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, name)
        app.buttons["bots.local.cancel"].firstMatch.tap()
        XCTAssertTrue(project.wait(for: \.isHittable, toEqual: true, timeout: 5))
        project.tap()
        XCTAssertTrue(app.buttons["project.new-session"].firstMatch.waitForExistence(timeout: 12), app.debugDescription)
    }

    func testCompactDrawerUsesTheEdgeAndDismissesFromTheBackdrop() throws {
        try XCTSkipUnless(app.windows.firstMatch.frame.width < 840)
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)))
        let code = app.buttons["tab.code"].firstMatch
        XCTAssertTrue(code.waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.96, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["home.new-session"].waitForExistence(timeout: 5))
        XCTAssertFalse(code.isHittable)
    }

    func testNewConversationWorksFromTheEmptyListAndKeepsItsDraft() {
        app.buttons["home.new-session"].tap()
        let input = app.textViews["composer.input"]
        XCTAssertTrue(input.waitForExistence(timeout: 15))
        input.tap()
        input.typeText("drawer draft")
        app.selectChatMenuAction("settings.gear")
        app.buttons["settings.done"].tap()
        XCTAssertEqual(input.value as? String, "drawer draft")
    }

    private func dismissTabletKeyboard() {
        let dismiss = app.keyboards.buttons["隐藏键盘"].firstMatch
        if dismiss.isHittable { dismiss.tap() }
        // UIKit keeps a zero-height keyboard in the accessibility tree.
        XCTAssertTrue(app.buttons["tab.chat"].firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 8), app.debugDescription)
    }

    func testSettingsAccountDraftSurvivesSidebarNavigation() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        // Nested editors have no drawer gesture. These paths require a persistent sidebar.
        try XCTSkipUnless(app.windows.firstMatch.frame.width >= 840,
                          "This scenario requires the persistent sidebar")
        app.selectTab(.settings)
        let account = app.buttons["settings.page.account"].firstMatch
        XCTAssertTrue(account.waitForExistence(timeout: 8))
        account.tap()
        let email = app.textFields["account.email"]
        XCTAssertTrue(email.waitForExistence(timeout: 8))
        email.tap()
        email.typeText("drawer@example.test")
        dismissTabletKeyboard()
        app.selectTab(.code)
        app.selectTab(.settings)
        XCTAssertTrue(email.waitForExistence(timeout: 8))
        XCTAssertEqual(email.value as? String, "drawer@example.test")
    }

    func testCronShortcutKeepsTheEditedTaskUntilDiscardIsConfirmed() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad)
        // Nested editors have no drawer gesture. These paths require a persistent sidebar.
        try XCTSkipUnless(app.windows.firstMatch.frame.width >= 840,
                          "This scenario requires the persistent sidebar")
        let name = app.textFields["任务名称"]
        _ = createProject()
        app.selectTab(.cron)
        app.buttons["cron.add"].tap()
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        name.tap()
        name.typeText("Drawer draft")
        dismissTabletKeyboard()
        func openProjectShortcut() {
            app.selectTab(.code)
            app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "projects.row.")).firstMatch.tap()
            app.buttons["project.cron.manage"].tap()
            XCTAssertTrue(app.alerts.firstMatch.waitForExistence(timeout: 8))
        }
        openProjectShortcut()
        app.alerts.buttons["继续编辑"].tap()
        app.selectTab(.cron)
        XCTAssertEqual(name.value as? String, "Drawer draft")
        openProjectShortcut()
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
