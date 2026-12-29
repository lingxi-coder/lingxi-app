import XCTest

final class WorkspaceDirectoryUITests: XCTestCase {
    private func openNewWorkspacePicker(_ app: XCUIApplication) -> XCUIElement {
        app.launchEnvironment["LINGXI_UI_TESTING"] = "1"
        app.launchEnvironment["LINGXI_ISOLATED_SIM_TEST"] = "1"
        app.launchEnvironment["LINGXI_UI_TEST_OWNER_PROBE"] = "1"
        app.launch()
        XCTAssertTrue(app.textViews["composer.input"].waitForExistence(timeout: 15))
        let owner = app.staticTexts["test.owner.current"]
        let navigation = app.staticTexts["test.owner.navigation"]
        XCTAssertTrue(owner.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(navigation.waitForExistence(timeout: 5), app.debugDescription)
        let idle = NSPredicate(format: "label BEGINSWITH %@", "busy=false|")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: idle, object: navigation)],
                                      timeout: 15), .completed, app.debugDescription)
        let previous = owner.label.components(separatedBy: "|")
        app.buttons["conversation.new-chat"].tap()
        // The picker binds to the session at presentation. Opening it while
        // the previous owner is still retiring can correctly disable changes.
        let admitted = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            let fields = owner.label.components(separatedBy: "|")
            return navigation.label.hasPrefix("busy=false|") && fields.count == 4
                && fields[3] == "ready" && UUID(uuidString: fields[2]) != nil
                && (previous.count != 4 || fields[1] != previous[1])
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [admitted], timeout: 20), .completed, app.debugDescription)
        let workspace = app.buttons["newchat.workspace"]
        XCTAssertTrue(workspace.waitForExistence(timeout: 8), app.debugDescription)
        workspace.tap()
        return workspace
    }

    func testPickerAdaptsToDarkAppearanceAndLargeText() {
        continueAfterFailure = false
        for theme in ["light", "dark"] {
            let app = XCUIApplication()
            app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-theme", theme]
            if theme == "dark" {
                app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
            }
            _ = openNewWorkspacePicker(app)
            let browse = app.buttons["workspace.browse"]
            for _ in 0..<4 {
                if browse.isHittable { break }
                app.swipeUp()
            }
            XCTAssertTrue(browse.isHittable, app.debugDescription)
            capture(app, "Workspace-Picker-\(theme)-Chinese")
            browse.tap()
            let choose = app.buttons["workspace.browser.choose"]
            XCTAssertTrue(choose.waitForExistence(timeout: 5), app.debugDescription)
            // The button appears before the asynchronous directory listing completes.
            XCTAssertTrue(choose.wait(for: \.isEnabled, toEqual: true, timeout: 10), app.debugDescription)
            XCTAssertTrue(choose.wait(for: \.isHittable, toEqual: true, timeout: 5), app.debugDescription)
            XCTAssertGreaterThanOrEqual(choose.frame.height, 44)
            XCTAssertLessThanOrEqual(choose.frame.maxY, app.frame.maxY)
            capture(app, "Workspace-Browser-\(theme)-Chinese")
            app.terminate()
        }
    }

    func testCreatePickEditUnlinkAndDeleteFolder() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-theme", "light"]
        let workspace = openNewWorkspacePicker(app)
        XCTAssertTrue(app.descendants(matching: .any)["workspace.runtime-user"].firstMatch.waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["workspace.browse"].tap()
        // The toolbar can appear before the first directory load completes.
        let choose = app.buttons["workspace.browser.choose"]
        XCTAssertTrue(choose.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(choose.wait(for: \.isEnabled, toEqual: true, timeout: 5), app.debugDescription)
        app.buttons["workspace.browser.actions"].tap()
        let create = app.buttons["workspace.browser.new-folder"]
        XCTAssertTrue(create.wait(for: \.isHittable, toEqual: true, timeout: 5), app.debugDescription)
        create.tap()
        let folder = "UI-Folder-" + String(UUID().uuidString.prefix(4))
        let name = app.alerts.textFields.firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5), app.debugDescription)
        name.tap()
        name.typeText(folder)
        app.alerts.buttons["Save"].tap()
        let row = app.buttons["workspace.folder.\(folder)"]
        XCTAssertTrue(row.waitForExistence(timeout: 5), app.debugDescription)
        capture(app, "Workspace-Folder-Browser")
        row.tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace.browser.path"].firstMatch.label.contains(folder), app.debugDescription)
        app.buttons["workspace.browser.choose"].tap()
        XCTAssertTrue(workspace.waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertEqual(workspace.label, folder, app.debugDescription)

        workspace.tap()
        let saved = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "workspace.location.", folder)).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 5), app.debugDescription)
        capture(app, "Workspace-Picker-Selected-Folder")
        saved.press(forDuration: 1)
        app.buttons["Edit location"].tap()
        let label = app.textFields["workspace.location.name"]
        XCTAssertTrue(label.waitForExistence(timeout: 4), app.debugDescription)
        label.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        label.typeText(" alias")
        capture(app, "Workspace-Edit-Location")
        app.buttons["workspace.location.save"].tap()
        XCTAssertTrue(saved.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(saved.label.contains("alias"), app.debugDescription)
        saved.press(forDuration: 1)
        app.buttons["Remove from list"].tap()
        XCTAssertTrue(gone(saved), app.debugDescription)

        // Removing the saved entry leaves the actual selected directory intact.
        app.buttons["workspace.add-location"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace.browser.path"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["workspace.browser.path"].firstMatch.label.contains(folder))
        app.buttons["workspace.browser.choose"].tap()
        XCTAssertTrue(saved.waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["workspace.default"].tap()
        XCTAssertTrue(workspace.waitForExistence(timeout: 5))
        XCTAssertNotEqual(workspace.label, folder)
        workspace.tap()
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        saved.press(forDuration: 1)
        app.buttons["Delete folder"].tap()
        XCTAssertTrue(app.trashConfirmation(for: folder).waitForExistence(timeout: 5), app.debugDescription)
        app.buttons["Delete folder"].tap()
        XCTAssertTrue(gone(saved), app.debugDescription)
    }

    private func gone(_ element: XCUIElement) -> Bool {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
        return XCTWaiter.wait(for: [expectation], timeout: 6) == .completed
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
