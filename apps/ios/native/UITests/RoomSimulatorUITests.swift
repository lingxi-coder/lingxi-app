#if LINGXI_ROOM_FIXTURE && DEBUG && targetEnvironment(simulator)
import XCTest

final class RoomSimulatorUITests: XCTestCase {
    @MainActor func testTeamRoom() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages","(en)","-AppleLocale","en_US"]
        app.launch()
        XCTAssertTrue(app.staticTexts["LingXi · Team audio"].waitForExistence(timeout:30))
        func press(_ name:String, _ seconds:Double = 25) {
            let item = app.buttons[name].firstMatch
            XCTAssertTrue(item.waitForExistence(timeout:seconds),name)
            if !item.isHittable { app.swipeUp() }
            item.tap()
        }
        press("Team call")
        press("Join call")
        press("Mute")
        press("Unmute")
        press("Allow temporary transcript",150)
        let approved = app.staticTexts.matching(NSPredicate(format:"label CONTAINS %@", "Receiving temporary transcript")).firstMatch
        XCTAssertTrue(approved.waitForExistence(timeout:120))
        let snap=XCTAttachment(screenshot:app.screenshot())
        snap.name = "All participants approved"
        snap.lifetime = .keepAlways
        add(snap)
        // Another participant revokes listening while a reply awaits approval.
        // The same account then requests a transfer from Web.
        press("Release and transfer",180)
        XCTAssertTrue(app.staticTexts["Call ended"].waitForExistence(timeout:15))
    }
}
#endif
