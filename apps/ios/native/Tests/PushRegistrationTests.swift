import XCTest
@testable import LingxiCode

final class PushRegistrationTests: XCTestCase {
    @MainActor
    func testStageDoesNotRegisterWithProductionPush() {
        XCTAssertFalse(PushRegistration.supportsPush(projectID: "lxi-data-https-stg-261119-e3d7"))
        XCTAssertFalse(PushRegistration.supportsPush(projectID: nil))
        XCTAssertTrue(PushRegistration.supportsPush(projectID: "lingxi-5e4b2"))
    }

    @MainActor
    func testReceivedAPNsTokenDoesNotRestartRegistrationWhileSystemFlagLags() {
        XCTAssertTrue(PushRegistration.needsAPNsRegistration(hasToken: false, systemRegistered: false))
        XCTAssertFalse(PushRegistration.needsAPNsRegistration(hasToken: true, systemRegistered: false))
        XCTAssertFalse(PushRegistration.needsAPNsRegistration(hasToken: true, systemRegistered: true))
        XCTAssertFalse(PushRegistration.needsAPNsRegistration(hasToken: false, systemRegistered: true))
    }

    func testInstallationIdentityRoundTripAndIndependentSecrets() throws {
        var identity = PushInstallationIdentity.create()
        identity.revision = 42
        identity.mayBeBound = true
        XCTAssertEqual(identity.secret.count, 64)
        XCTAssertNotNil(UUID(uuidString: identity.id))
        XCTAssertEqual(try JSONDecoder().decode(PushInstallationIdentity.self, from: JSONEncoder().encode(identity)), identity)
        XCTAssertNotEqual(identity.secret, PushInstallationIdentity.create().secret)
    }

    func testRemoteMessageMustMatchAccountPermissionAndExpiry() {
        let message: [AnyHashable: Any] = ["recipientUid": "user-a", "expiresAt": "2000"]
        let now = Date(timeIntervalSince1970: 1)
        XCTAssertTrue(PushMessagePolicy.isRemote(message))
        XCTAssertTrue(PushMessagePolicy.accepts(message, uid: "user-a", enabled: true, now: now))
        XCTAssertFalse(PushMessagePolicy.accepts(message, uid: nil, enabled: true, now: now))
        XCTAssertFalse(PushMessagePolicy.accepts(message, uid: "user-b", enabled: true, now: now))
        XCTAssertFalse(PushMessagePolicy.accepts(message, uid: "user-a", enabled: false, now: now))
        XCTAssertFalse(PushMessagePolicy.accepts(message, uid: "user-a", enabled: true, now: Date(timeIntervalSince1970: 2)))
        XCTAssertFalse(PushMessagePolicy.accepts(["recipientUid": "user-a", "expiresAt": "nan"], uid: "user-a", enabled: true, now: now))
        XCTAssertFalse(PushMessagePolicy.isRemote(["cronRunId": "local"]))
    }

    func testDeliveredNotificationsRespectCurrentOwner() {
        let owner: [AnyHashable: Any] = ["recipientUid": "alice", "gcm.message_id": "test"]
        XCTAssertFalse(PushMessagePolicy.removeDelivered(owner, uid: "alice"))
        XCTAssertTrue(PushMessagePolicy.removeDelivered(owner, uid: "bob"))
        XCTAssertTrue(PushMessagePolicy.removeDelivered(owner, uid: nil))
        XCTAssertFalse(PushMessagePolicy.removeDelivered(["cronRunId": "local"], uid: nil))
    }

    func testNativeCloudInterruptionFollowsPerKindPreferences() {
        var preferences = NotifConfig()
        preferences.inputNeededNotifEnabled = false
        preferences.taskCompleteNotifEnabled = false
        XCTAssertEqual(preferences.disabledCloudNotificationKinds, ["input", "approval", "completion", "failure"])
        XCTAssertFalse(preferences.allowsCloudNotification("approval"))
        XCTAssertFalse(preferences.allowsCloudNotification("completion"))
        XCTAssertTrue(preferences.allowsCloudNotification("invite"))
        preferences.enabled = false
        XCTAssertFalse(preferences.allowsCloudNotification("invite"))
    }
}
