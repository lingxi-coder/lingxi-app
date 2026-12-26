import UIKit
import UserNotifications
import FirebaseAuth
import FirebaseMessaging

extension Notification.Name {
    static let lingxiCronNotificationOpened = Notification.Name("LingxiCronNotificationOpened")
}

/// Opt-in isolation for task-owned simulator tests; release builds cannot
/// disable account or background services through their environment.
enum IsolatedSimulatorTesting {
    static var enabled: Bool {
        #if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.environment["LINGXI_ISOLATED_SIM_TEST"] == "1"
        #else
        false
        #endif
    }
}

final class AppNotificationDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static var cronBackgroundBridge: CronBackgroundTaskBridge = .shared
    static var cronBackgroundRegistrarFactory: () -> any CronBackgroundTaskRegistrar = {
        LiveCronBackgroundTaskRegistrar()
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        if !IsolatedSimulatorTesting.enabled {
            LegacyNotificationCleanup.remove()
            PushRegistration.shared.start()
        }
        // Isolated tests may supply their own bridge and registrar. Never
        // register the process-wide background scheduler in that mode.
        if !IsolatedSimulatorTesting.enabled || Self.cronBackgroundBridge !== CronBackgroundTaskBridge.shared {
            Self.cronBackgroundBridge.registerAtLaunch(
                taskIdentifier: cronBackgroundTaskIdentifier,
                registrar: Self.cronBackgroundRegistrarFactory()
            )
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        guard !IsolatedSimulatorTesting.enabled else { return }
        Messaging.messaging().apnsToken = deviceToken
        PushRegistration.shared.refresh()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let payload = notification.request.content.userInfo
        if payload["kind"] as? String == "notification" {
            let target: (uid: String, id: String)? = await MainActor.run {
                guard !IsolatedSimulatorTesting.enabled,
                      let uid = Auth.auth().currentUser?.uid,
                      NotificationPreferencesStore.load().allowsCloudNotification(payload["eventKind"] as? String),
                      let id = InboxPush.notificationID(payload, currentUID: uid) else { return nil }
                return (uid, id)
            }
            guard let target else { return [] }
            if payload["eventKind"] as? String == "invite" {
                let item = await InboxStore.shared.foregroundNotification(target.id, recipient: target.uid)
                return item?.kind == "invite" && item?.result == "pending" ? [.banner, .sound, .list] : []
            }
            Task { await InboxStore.shared.receiveNotification(target.id, recipient: target.uid) }
            return []
        }
        if LegacyNotificationCleanup.isLegacy(payload) { return [] }
        if PushMessagePolicy.isRemote(payload) {
            return await MainActor.run {
                let allowed = NotificationPreferencesStore.load().allowsCloudNotification(payload["eventKind"] as? String)
                return PushMessagePolicy.accepts(payload, uid: Auth.auth().currentUser?.uid, enabled: allowed)
                    ? [.banner, .sound, .list] : []
            }
        }
        return conversationAction(from: notification.request.content.userInfo) == nil
            ? [.banner, .sound, .list]
            : []
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        if userInfo["kind"] as? String == "notification" {
            await MainActor.run {
                let currentUID = Auth.auth().currentUser?.uid
                guard !IsolatedSimulatorTesting.enabled,
                      let uid = userInfo["recipientUid"] as? String,
                      currentUID == nil || currentUID == uid,
                      let id = InboxPush.notificationID(userInfo, currentUID: uid) else { return }
                Task { await InboxStore.shared.openNotification(id, recipient: uid) }
            }
            return
        }
        if LegacyNotificationCleanup.isLegacy(userInfo) { return }
        if PushMessagePolicy.isRemote(userInfo) {
            let action = await MainActor.run {
                PushMessagePolicy.remoteControlAction(userInfo, uid: Auth.auth().currentUser?.uid,
                    enabled: NotificationPreferencesStore.load().enabled)
            }
            if let action { await LingxiAppActionStore.shared.enqueue(action) }
            return
        }
        if let action = conversationAction(from: userInfo) {
            await LingxiAppActionStore.shared.enqueue(action)
            return
        }
        if let raw = userInfo["lingxi.url"] as? String, let url = URL(string: raw), let action = LingxiDeepLink.action(from: url) {
            await LingxiAppActionStore.shared.enqueue(action)
            return
        }
        await MainActor.run {
            NotificationCenter.default.post(
                name: .lingxiCronNotificationOpened,
                object: nil,
                userInfo: userInfo
            )
        }
    }

    private func conversationAction(from userInfo: [AnyHashable: Any]) -> LingxiAppAction? {
        ConversationNotificationRoute.appAction(from: userInfo)
    }
}


private enum LegacyNotificationCleanup {
    static func isLegacy(_ payload: [AnyHashable: Any]) -> Bool {
        guard let kind = payload["kind"] as? String else { return false }
        return ["inbox", "team_message", "friend_message", "friend_offer", "reply_approval"].contains(kind)
    }

    @MainActor
    static func remove() {
        let defaults = UserDefaults.standard, completed = "notificationCenter.legacyRemoved.v2"
        guard !defaults.bool(forKey: completed) else { return }
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("notifications.") {
            defaults.removeObject(forKey: key)
        }
        defaults.removeObject(forKey: "notificationCenter.legacyRemoved")
        let root = URL.applicationSupportDirectory.appending(path: "UnifiedInbox")
        Task { @MainActor in
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let pending = await center.pendingNotificationRequests()
            center.removeDeliveredNotifications(withIdentifiers: delivered.filter { isLegacy($0.request.content.userInfo) }.map { $0.request.identifier })
            center.removePendingNotificationRequests(withIdentifiers: pending.filter { isLegacy($0.content.userInfo) }.map(\.identifier))
            while !Task.isCancelled {
                do {
                    try removeLegacyDeliveryState(root: root)
                    defaults.set(true, forKey: completed)
                    return
                } catch {
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                }
            }
        }
    }

    private nonisolated static func removeLegacyDeliveryState(root: URL) throws {
        let fs = FileManager.default
        let properties: [URLResourceKey] = [.isDirectoryKey, .isSymbolicLinkKey]
        let accounts: [URL]
        do { accounts = try fs.contentsOfDirectory(at: root, includingPropertiesForKeys: properties) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { return }
        for account in accounts where NotificationRow.validID(account.lastPathComponent) {
            do {
                let values = try account.resourceValues(forKeys: Set(properties))
                guard values.isDirectory == true, values.isSymbolicLink != true else { continue }
                let file = account.appending(path: "state.json")
                let data = try Data(contentsOf: file)
                guard var state = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                guard state.removeValue(forKey: "delivered") != nil else { continue }
                try InboxFiles.write(JSONSerialization.data(withJSONObject: state), to: file)
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile { continue }
        }
    }
}
