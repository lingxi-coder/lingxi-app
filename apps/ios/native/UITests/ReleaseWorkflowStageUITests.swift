import XCTest

/// The Stage fixture owns this account and channel. Exercise the signed app without mocked chat or data.
@MainActor
final class ReleaseWorkflowStageUITests: XCTestCase {
    func testReleaseChannelReportRequiresConfirmationAndPersistsAcrossLaunches() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let email = environment["LINGXI_RELEASE_IOS_EMAIL"],
              let password = environment["LINGXI_RELEASE_IOS_PASSWORD"],
              let channel = environment["LINGXI_RELEASE_IOS_CHANNEL"] else {
            throw XCTSkip("Requires an isolated Stage account and channel")
        }
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.lingxi.code.datasetqa.release")
        app.launchArguments = ["-AppleLanguages", "(en)"]
        app.launch()
        app.selectTab(.teams, timeout: 25)

        signIn(app, email: email, password: password)

        app.terminate()
        app.launch()
        app.selectTab(.teams, timeout: 25)
        tap(app.buttons["teams.row." + channel])
        let report = app.webViews.firstMatch
        let note = report.textFields["Review note"]
        tap(note, timeout: 40)
        note.typeText("iphone-release-reviewed")
        let keyboardDone = app.keyboards.buttons["Done"]
        if keyboardDone.exists { keyboardDone.tap() }
        let save = report.buttons["Save to Dataset"]
        tap(save)
        XCTAssertTrue(app.navigationBars["Confirm data changes"].waitForExistence(timeout: 20))
        tap(app.buttons["Cancel"])
        XCTAssertTrue(report.staticTexts["Review cancelled"].waitForExistence(timeout: 20))

        tap(save)
        XCTAssertTrue(app.navigationBars["Confirm data changes"].waitForExistence(timeout: 20))
        tap(app.buttons["Apply changes"])
        XCTAssertTrue(report.staticTexts["Review saved"].waitForExistence(timeout: 30))

        app.terminate()
        app.launch()
        app.selectTab(.teams, timeout: 25)
        tap(app.buttons["teams.row." + channel], timeout: 30)
        XCTAssertTrue(app.webViews.firstMatch.buttons["Save to Dataset"].waitForExistence(timeout: 30))
        app.terminate()
        app.launch()
        app.openSettingsTab(timeout: 25)
        tap(app.buttons["settings.page.account"])
        tap(app.buttons["account.signout"])
        XCTAssertTrue(app.textFields["account.email"].waitForExistence(timeout: 15))
    }

    func testReleaseShowsDatasetCanvasAndPeerUpdates() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let email = environment["LINGXI_RELEASE_IOS_EMAIL"],
              let password = environment["LINGXI_RELEASE_IOS_PASSWORD"],
              let channel = environment["LINGXI_RELEASE_IOS_CHANNEL"],
              let page = environment["LINGXI_RELEASE_IOS_VISUALIZATION"] else {
            throw XCTSkip("Requires the isolated Stage account, Channel, and Bot publication")
        }
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.lingxi.code.datasetqa.release")
        app.launchArguments = ["-AppleLanguages", "(en)"]
        app.launch()
        app.selectTab(.teams, timeout: 35)
        let needsSignIn = app.buttons["teams.signin"].waitForExistence(timeout: 8)
        if needsSignIn {
            signIn(app, email: email, password: password)
        } else {
            app.openSettingsTab(timeout: 25)
            tap(app.buttons["settings.page.account"])
            assertSignedIn(app, email: email)
        }
        app.terminate()
        app.launch()
        app.selectTab(.teams, timeout: 35)
        tap(app.buttons["teams.row." + channel], timeout: 45)

        let card = app.descendants(matching: .any)["teams.visualization." + page]
        for _ in 0..<5 {
            if card.exists { break }
            app.swipeUp()
        }
        XCTAssertTrue(card.waitForExistence(timeout: 30))
        let surface = card.webViews.firstMatch
        XCTAssertTrue(surface.buttons["Save drawing"].waitForExistence(timeout: 30))
        if let expected = environment["LINGXI_RELEASE_IOS_STROKES"] {
            let count = surface.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", expected)).firstMatch
            XCTAssertTrue(count.waitForExistence(timeout: 40), "The confirmed remote strokes should render")
        }
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "Dataset Canvas in Channel Release"
        attachment.lifetime = .keepAlways
        add(attachment)
        if needsSignIn {
            app.openSettingsTab(timeout: 25)
            tap(app.buttons["settings.page.account"])
            tap(app.buttons["account.signout"])
            XCTAssertTrue(app.textFields["account.email"].waitForExistence(timeout: 15))
        }
    }

    private func signIn(_ app: XCUIApplication, email: String, password: String) {
        tap(app.buttons["teams.signin"])
        let emailField = app.textFields["account.email"]
        tap(emailField)
        emailField.typeText(email)
        let passwordField = app.secureTextFields["account.password"]
        tap(passwordField)
        passwordField.typeText(password)
        tap(app.buttons["account.submit"])
        assertSignedIn(app, email: email)
        let savePassword = app.buttons["Not Now"]
        if savePassword.waitForExistence(timeout: 3) { savePassword.tap() }
    }

    private func assertSignedIn(_ app: XCUIApplication, email: String) {
        let signedInEmail = app.staticTexts["account.email.value"]
        XCTAssertTrue(signedInEmail.waitForExistence(timeout: 45))
        XCTAssertEqual(signedInEmail.label, email)
    }

    private func tap(_ element: XCUIElement, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), element.identifier, file: file, line: line)
        element.tap()
    }
}
