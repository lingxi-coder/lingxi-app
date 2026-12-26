import FirebaseAuth
import FirebaseCore
import FirebaseMessaging
import FirebaseInstallations
import Foundation
import Network
import UIKit
import UserNotifications

/// Main actor ownership follows UIApplication, notification authorization, and
/// Firebase account lifecycle. Network calls suspend; no blocking work/locks.
@MainActor
final class PushRegistration: NSObject, MessagingDelegate {
    static let shared = PushRegistration()
    private var listener: AuthStateDidChangeListenerHandle?
    private var task: Task<Void, Never>?
    private let monitor = NWPathMonitor()
    private var identity: PushInstallationIdentity?
    private let identityURL: URL
    private(set) var lastFailure: String?
    private var registeredFID: String?
    /// The same installation identifier registered with the push service.
    var remoteInstallationId: String? { listener == nil ? nil : identity?.id }

    private override init() {
        identityURL = URL.applicationSupportDirectory.appendingPathComponent("push-installation.json")
        super.init()
        do {
            try FileManager.default.createDirectory(at: identityURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: identityURL.path) {
                identity = try JSONDecoder().decode(PushInstallationIdentity.self, from: Data(contentsOf: identityURL))
            } else {
                identity = .create()
                try persist()
            }
        } catch { lastFailure = "installation_storage_unavailable" }
    }

    // Only the production project has a deployed push installation service.
    static func supportsPush(projectID: String?) -> Bool { projectID == "lingxi-5e4b2" }

    func start() {
        guard Self.supportsPush(projectID: FirebaseApp.app()?.options.projectID), listener == nil else { return }
        Messaging.messaging().delegate = self
        listener = Auth.auth().addStateDidChangeListener { [weak self] _, _ in
            Task { @MainActor in
                self?.refresh()
                await self?.removeOtherAccountsNotifications()
            }
        }
        monitor.pathUpdateHandler = { [weak self] path in
            if path.status == .satisfied { Task { @MainActor in self?.refresh() } }
        }
        monitor.start(queue: DispatchQueue(label: "com.lingxi.push-connectivity"))
    }

    func signedOut() {
        guard listener != nil else { return }
        UIApplication.shared.unregisterForRemoteNotifications()
        Messaging.messaging().apnsToken = nil
        Messaging.messaging().isAutoInitEnabled = false
        Task { await removeOtherAccountsNotifications() }
        refresh()
    }

    func refresh() {
        guard listener != nil, var identity else { return }
        let uid = Auth.auth().currentUser?.uid
        if uid != nil {
            Messaging.messaging().isAutoInitEnabled = true
            // APNs can deliver a token before UIApplication updates its flag.
            // Re-registering from that callback cancels the binding upload forever.
            if Self.needsAPNsRegistration(hasToken: Messaging.messaging().apnsToken != nil,
                                           systemRegistered: UIApplication.shared.isRegisteredForRemoteNotifications) {
                UIApplication.shared.registerForRemoteNotifications()
            }
        } else {
            Messaging.messaging().isAutoInitEnabled = false
            UIApplication.shared.unregisterForRemoteNotifications()
            Messaging.messaging().apnsToken = nil
        }
        identity.revision += 1
        self.identity = identity
        do { try persist() } catch { lastFailure = "installation_storage_unavailable"; return }
        // Cancellation plus a durable monotonic revision handles both local
        // suspension races and requests that reach the server out of order.
        let previous = task
        previous?.cancel()
        task = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            for delay in [0, 2, 10, 30] {
                do {
                    if delay > 0 { try await Task.sleep(for: .seconds(delay)) }
                    try Task.checkCancellation()
                    guard self.identity?.revision == identity.revision else { return }
                    try await self.synchronize(identity: identity, uid: uid)
                    try Task.checkCancellation()
                    self.lastFailure = nil
                    return
                } catch is CancellationError { return }
                catch {
                    guard !Task.isCancelled, self.identity?.revision == identity.revision,
                          Auth.auth().currentUser?.uid == uid else { return }
                    self.lastFailure = "registration_sync_failed"
                }
            }
        }
    }

    private func synchronize(identity: PushInstallationIdentity, uid: String?) async throws {
        var body: [String: Any] = ["installationSecret": identity.secret, "revision": identity.revision]
        func current() -> Bool {
            self.identity?.id == identity.id && self.identity?.revision == identity.revision && Auth.auth().currentUser?.uid == uid
        }
        if let uid {
            guard let user = Auth.auth().currentUser, user.uid == uid,
                  Messaging.messaging().apnsToken != nil else { return }
            let center = UNUserNotificationCenter.current()
            var settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                _ = try await center.requestAuthorization(options: [.alert, .sound, .badge])
                settings = await center.notificationSettings()
            }
            try await Messaging.messaging().register()
            let fid = try await Installations.installations().installationID()
            let allowed: [UNAuthorizationStatus] = [.authorized, .provisional, .ephemeral]
            let preferences = NotificationPreferencesStore.load()
            body.merge([
                "fcmInstallationId": fid, "platform": "ios", "appId": Bundle.main.bundleIdentifier ?? "com.lingxi.code",
                "appVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0",
                "osVersion": UIDevice.current.systemVersion, "deviceModel": UIDevice.current.model,
                "locale": Locale.current.identifier,
                "notificationsEnabled": allowed.contains(settings.authorizationStatus) && preferences.enabled,
                "disabledNotificationKinds": preferences.disabledCloudNotificationKinds,
            ]) { _, new in new }
            try await PushBinding.run(initialized: self.identity?.canBindDirectly == true, current: current,
                                      token: { try await user.getIDToken(forcingRefresh: $0) },
                                      markBound: { try self.persistBinding(true) }) { initialize, bearer in
                if initialize {
                    try await self.send(identity: identity, method: "POST", body: ["installationSecret": identity.secret],
                                        bearer: bearer, suffix: "/initialize")
                } else {
                    try await self.send(identity: identity, method: "PUT", body: body, bearer: bearer)
                }
            }
        } else if self.identity?.mayBeBound == true && current() {
            try Task.checkCancellation()
            try await send(identity: identity, method: "DELETE", body: body, bearer: nil)
            if current() { try persistBinding(false) }
        }
    }

    private func send(identity: PushInstallationIdentity, method: String, body: [String: Any], bearer: String?, suffix: String = "") async throws {
        let url = URL(string: "https://us-central1-lingxi-5e4b2.cloudfunctions.net/pushApi/v1/push/installations/\(identity.id)\(suffix)")!
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw SyncError.rejected }
        guard (200..<300).contains(http.statusCode) else { throw PushRejection(status: http.statusCode, body: data) }
    }

    private func persistBinding(_ bound: Bool) throws {
        guard let previous = identity else { throw SyncError.storage }
        identity?.initialized = previous.canBindDirectly || bound
        identity?.mayBeBound = bound
        guard identity != previous else { return }
        do { try persist() }
        catch { identity = previous; throw error }
    }

    private func persist() throws {
        guard let identity else { throw SyncError.storage }
        try JSONEncoder().encode(identity).write(to: identityURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var url = identityURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
    }

    private func removeOtherAccountsNotifications() async {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()
        let uid = Auth.auth().currentUser?.uid
        let ids = delivered.filter { PushMessagePolicy.removeDelivered($0.request.content.userInfo, uid: uid) }
            .map { $0.request.identifier }
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    nonisolated func messaging(_ messaging: Messaging, didReceiveRegistration installationId: String?) {
        guard let installationId else { return }
        Task { @MainActor in
            let registration = PushRegistration.shared
            // Manual register() also invokes this callback. A repeated FID
            // must not restart the upload that requested the registration.
            guard registration.registeredFID != installationId else { return }
            registration.registeredFID = installationId
            registration.refresh()
        }
    }
    static func needsAPNsRegistration(hasToken: Bool, systemRegistered: Bool) -> Bool {
        !hasToken && !systemRegistered
    }

    private enum SyncError: Error { case rejected, storage }
}
