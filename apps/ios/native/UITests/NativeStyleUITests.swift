import UIKit
import XCTest

/// Exercise the real app's complete settings navigation, with deterministic
/// conversation data and without modifying credentials or remote accounts.
final class NativeStyleUITests: XCTestCase {
    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    func testEverySettingsPageInLightAppearance() { auditSettings(theme: "light") }
    func testEverySettingsPageInDarkAppearance() { auditSettings(theme: "dark") }

    func testVoiceSettingsRateInBothAppearances() throws {
        for theme in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
            app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
            app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
            app.launchArguments = ["-AppleLanguages", "(en)", "-theme", theme]
            app.launch()
            defer { app.terminate() }
            app.openSettingsTab(timeout: 15)
            let voice = app.buttons["settings.group.voice"].firstMatch
            XCTAssertTrue(voice.waitForExistence(timeout: 8))
            voice.tap()
            XCTAssertTrue(app.buttons["voice.recognition-source"].waitForExistence(timeout: 8))
            XCTAssertTrue(app.buttons["voice.input-limit"].exists)
            XCTAssertTrue(app.buttons["voice.try-input"].exists)
            capture(app, "Voice-input-\(theme)")

            let increase = app.buttons["voice.rate.increase"]
            let decrease = app.buttons["voice.rate.decrease"]
            for _ in 0..<3 {
                if increase.exists && increase.isHittable { break }
                app.swipeUp(velocity: .slow)
            }
            XCTAssertTrue(increase.isHittable && decrease.isHittable)
            let slider = app.sliders.firstMatch
            let original = try XCTUnwrap(slider.value as? String)
            let (adjust, restore) = increase.isEnabled ? (increase, decrease) : (decrease, increase)
            adjust.tap()
            let changed = slider.value as? String
            capture(app, "Voice-output-\(theme)")
            restore.tap()
            XCTAssertNotNil(changed)
            XCTAssertNotEqual(changed, original)
            XCTAssertEqual(slider.value as? String, original)
        }
    }

    func testPrimaryScreensInBothAppearances() {
        for theme in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
            app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
            app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-theme", theme]
            app.launch()
            XCTAssertTrue(app.textViews["composer.input"].waitForExistence(timeout: 15))
            capture(app, "Chat-\(theme)")
            app.navigationBars.buttons.firstMatch.tap()
            for (entry, root) in [("home.apps", "apps.page"), ("home.terminal", "terminal.root")] {
                XCTAssertTrue(app.buttons["home.more"].waitForExistence(timeout: 8), app.debugDescription)
                capture(app, "Sessions-\(theme)")
                app.buttons["home.more"].tap()
                XCTAssertTrue(app.buttons[entry].waitForExistence(timeout: 8), app.debugDescription)
                app.buttons[entry].tap()
                XCTAssertTrue(app.descendants(matching: .any)[root].firstMatch.waitForExistence(timeout: 10), app.debugDescription)
                capture(app, "\(root)-\(theme)")
                app.navigationBars.buttons["BackButton"].firstMatch.tap()
            }
            app.selectTab(.code)
            XCTAssertTrue(app.descendants(matching: .any)["home.code"].firstMatch.waitForExistence(timeout: 10))
            capture(app, "home.code-\(theme)")
            app.selectTab(.cron)
            XCTAssertTrue(app.descendants(matching: .any)["cron.root"].firstMatch.waitForExistence(timeout: 10))
            capture(app, "cron.root-\(theme)")
            app.selectTab(.chat)
            XCTAssertTrue(app.buttons["home.new-session"].waitForExistence(timeout: 10))
            app.terminate()
        }
    }

    private func auditSettings(theme: String) {
        XCUIDevice.shared.orientation = UIDevice.current.userInterfaceIdiom == .pad ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_INBOX"] = "1"
        app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-theme", theme]
        app.launch()
        defer { app.terminate() }
        app.selectTab(.settings, timeout: 15)
        let search = app.pageSearchField
        XCTAssertTrue(search.exists || search.waitForExistence(timeout: 8), app.debugDescription)
        capture(app, "Settings-home-\(theme)")

        let pages = [
            "account", "appearance", "language", "notifications", "input",
            "archived-chats", "projects", "provider-credentials", "custom-providers",
            "voice", "permissions", "tools-agent", "skills", "mcp", "hooks", "plugins",
            "permission-mode", "dream", "linux-runtime",
            "typescript-lsp", "app-integration", "privacy", "diagnostics", "about",
        ]
        var previousQuery = ""
        for page in pages {
            XCTAssertTrue(search.exists || search.waitForExistence(timeout: 8), "Returned from \(previousQuery): \(app.debugDescription)")
            search.tap()
            let clear = search.buttons.firstMatch
            if clear.exists {
                clear.tap()
                search.tap()
            }
            search.typeText(page)
            XCTAssertEqual(search.value as? String, page)
            let identifier = page == "provider-credentials" ? "settings.provider.llm"
                : page == "app-integration" ? "settings.appIntegration" : "settings.page.\(page)"
            let row = app.buttons[identifier].firstMatch
            XCTAssertTrue(row.exists || row.waitForExistence(timeout: 5), "\(page): \(app.debugDescription)")
            row.tap()
            XCTAssertTrue(app.navigationBars.allElementsBoundByIndex.last!.exists)
            XCTAssertTrue(app.settingsPageBackButton().waitForExistence(timeout: 5), "\(page) did not navigate")
            capture(app, "Settings-\(page)-\(theme)")
            if page == "appearance" {
                let selected = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", theme == "light" ? "浅色" : "深色")).firstMatch
                XCTAssertTrue(selected.exists, app.debugDescription)
                XCTAssertTrue(selected.isSelected, app.debugDescription)
            }
            let back = app.settingsPageBackButton()
            if !back.isHittable {
                let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: back)
                XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 5), .completed, "\(page): \(app.debugDescription)")
            }
            back.tap()
            previousQuery = page
        }
        let closeSearch = app.buttons["关闭"].firstMatch
        if closeSearch.exists && closeSearch.isHittable { closeSearch.tap() }
        app.selectTab(.chat)
        XCTAssertTrue(app.buttons["home.new-session"].waitForExistence(timeout: 8))
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
