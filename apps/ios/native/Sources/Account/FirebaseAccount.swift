import AuthenticationServices
import CryptoKit
import FirebaseAuth
import FirebaseFirestore
import FirebaseCore
import GoogleSignIn
import Observation
import UIKit

struct LingxiAccountProfile: Equatable {
    let uid: String
    let email: String?
    let displayName: String?
    let isEmailVerified: Bool
    init(_ user: FirebaseAuth.User) {
        uid = user.uid
        email = user.email
        let name = user.displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        displayName = name?.isEmpty == false ? name : nil
        isEmailVerified = user.isEmailVerified
    }
}

@MainActor
@Observable
final class FirebaseAccount {
    static let shared = FirebaseAccount()
    private static var databaseCache: AccountFirestoreCache?

    /// Only Firestore readers wait here. Navigation, local chats and push
    /// registration remain usable while the old disk cache is being cleared.
    static func waitForInitialCache() async {
        await databaseCache?.startup.wait()
    }
    private var loginGeneration = UUID()
    private(set) var user: LingxiAccountProfile? {
        didSet {
            if user?.uid != oldValue?.uid {
                loginGeneration = UUID()
                PersonalBotTeamBindings.accountChanged(to: user?.uid)
            }
        }
    }
    var connectOwner: ConnectOwner { ConnectOwner(uid: user?.uid, generation: loginGeneration) }
    private(set) var busy = false
    private(set) var socialLoginEnabled = (Bundle.main.object(forInfoDictionaryKey: "LingxiSocialLoginEnabled") as? String) == "YES"
    private(set) var message: String?
    @ObservationIgnored private var listener: AuthStateDidChangeListenerHandle?
    @ObservationIgnored private var appleNonce: String?
    @ObservationIgnored private var appleState: String?

    static func configure() {
        guard !IsolatedSimulatorTesting.enabled else { return }
        guard FirebaseApp.app() == nil else { return }
        FirebaseApp.configure()
        let database = Firestore.firestore()
        let settings = database.settings
        settings.cacheSettings = PersistentCacheSettings(sizeBytes: NSNumber(value: 28 * 1024 * 1024))
        database.settings = settings
        databaseCache = AccountFirestoreCache.install(database, auth: Auth.auth())
        CrashReporting.configure()
    }
    private init() {
        guard !IsolatedSimulatorTesting.enabled else { return }
        Self.configure()
        user = Auth.auth().currentUser.map(LingxiAccountProfile.init)
        listener = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            Task { @MainActor in self?.user = user.map(LingxiAccountProfile.init) }
        }
    }
    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard !IsolatedSimulatorTesting.enabled else { return }
        guard !busy else { return }
        busy = true
        message = nil
        Task { @MainActor in
            defer { busy = false; user = Auth.auth().currentUser.map(LingxiAccountProfile.init) }
            do { try await operation() }
            catch { message = Self.errorMessage(error) }
        }
    }
    func emailSignIn(email: String, password: String, register: Bool) {
        perform {
            let email = email.trimmingCharacters(in: .whitespacesAndNewlines)
            if register { _ = try await Auth.auth().createUser(withEmail: email, password: password) }
            else { _ = try await Auth.auth().signIn(withEmail: email, password: password) }
        }
    }
    private func signInWithProvider(_ credential: AuthCredential) async throws {
        guard socialLoginEnabled else { throw AccountError.unavailable }
        do { _ = try await Auth.auth().signIn(with: credential) }
        catch {
            let failure = error as NSError
            if failure.domain == AuthErrorDomain && failure.code == AuthErrorCode.operationNotAllowed.rawValue {
                socialLoginEnabled = false
            }
            throw error
        }
    }

    func google(presenting controller: UIViewController) {
        guard socialLoginEnabled else { return }
        perform {
            guard let clientID = FirebaseApp.app()?.options.clientID, controller.view.window != nil else {
                throw AccountError.unavailable
            }
            GIDSignIn.sharedInstance.configuration = GIDConfiguration(clientID: clientID)
            let result = try await GIDSignIn.sharedInstance.signIn(withPresenting: controller)
            guard let token = result.user.idToken?.tokenString else { throw AccountError.unavailable }
            let credential = GoogleAuthProvider.credential(withIDToken: token, accessToken: result.user.accessToken.tokenString)
            try await self.signInWithProvider(credential)
        }
    }
    func prepareApple(_ request: ASAuthorizationAppleIDRequest) {
        guard socialLoginEnabled, !busy else { return }
        var generator = SystemRandomNumberGenerator()
        let nonce = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max, using: &generator)) }.joined()
        let state = UUID().uuidString
        appleNonce = nonce
        appleState = state
        request.requestedScopes = [.fullName, .email]
        request.nonce = SHA256.hash(data: Data(nonce.utf8)).map { String(format: "%02x", $0) }.joined()
        request.state = state
        busy = true
        message = nil
    }
    func completeApple(_ result: Result<ASAuthorization, Error>) {
        guard appleNonce != nil, appleState != nil else { return }
        let nonce = appleNonce
        let state = appleState
        appleNonce = nil
        appleState = nil
        busy = false
        perform {
            let authorization = try result.get()
            guard let apple = authorization.credential as? ASAuthorizationAppleIDCredential,
                  let nonce, let state, apple.state == state,
                  let data = apple.identityToken, let token = String(data: data, encoding: .utf8) else {
                throw AccountError.unavailable
            }
            let credential = OAuthProvider.appleCredential(withIDToken: token, rawNonce: nonce, fullName: apple.fullName)
            try await self.signInWithProvider(credential)
        }
    }
    func clearMessage() { message = nil }

    func resetPassword(email: String) {
        perform {
            try await Auth.auth().sendPasswordReset(withEmail: email.trimmingCharacters(in: .whitespacesAndNewlines))
            self.message = String(localized: "account_reset_sent")
        }
    }
    func verifyEmail() {
        perform {
            guard let user = Auth.auth().currentUser else { throw AccountError.unavailable }
            try await user.sendEmailVerification()
            self.message = String(localized: "account_verification_sent")
        }
    }
    func reload() {
        guard user != nil else { return }
        perform { try await Auth.auth().currentUser?.reload() }
    }
    func signOut() {
        perform {
            try Auth.auth().signOut()
            AccountFirestoreCache.signedOut(Firestore.firestore())
            InboxStore.shared.clearPendingNotification()
            PushRegistration.shared.signedOut()
            GIDSignIn.sharedInstance.signOut()
        }
    }
    private enum AccountError: Error { case unavailable }
    private static func errorMessage(_ error: Error) -> String {
        let error = error as NSError
        if error.domain == ASAuthorizationError.errorDomain && error.code == ASAuthorizationError.canceled.rawValue { return String(localized: "account_error_cancelled") }
        if error.domain == kGIDSignInErrorDomain && error.code == GIDSignInError.canceled.rawValue { return String(localized: "account_error_cancelled") }
        guard error.domain == AuthErrorDomain else { return String(localized: "account_error_configuration") }
        switch error.code {
        case AuthErrorCode.wrongPassword.rawValue, AuthErrorCode.invalidCredential.rawValue, AuthErrorCode.userNotFound.rawValue: return String(localized: "account_error_credentials")
        case AuthErrorCode.emailAlreadyInUse.rawValue: return String(localized: "account_error_existing")
        case AuthErrorCode.weakPassword.rawValue: return String(localized: "account_error_weak_password")
        case AuthErrorCode.operationNotAllowed.rawValue: return String(localized: "account_error_provider_disabled")
        case AuthErrorCode.accountExistsWithDifferentCredential.rawValue: return String(localized: "account_error_other_provider")
        case AuthErrorCode.userDisabled.rawValue: return String(localized: "account_error_disabled")
        default: return String(localized: "account_error_network")
        }
    }
}

/// One probe per Firestore client. Each screen that requests it can keep
/// the probe alive, even if the first screen closes or comes back online.
@MainActor
final class FirestoreRecovery<Reader: AnyObject> {
    @MainActor
    final class Readers {
        private struct Waiter {
            weak var reader: Reader?
            let deadline: Int
        }
        private var waiting: [ObjectIdentifier: Waiter] = [:]
        private(set) var attempt = 0
        var hasRequests: Bool { !waiting.isEmpty }

        func add(_ reader: Reader) {
            // A late request gets a full window without resetting the backoff.
            waiting[ObjectIdentifier(reader)] = Waiter(reader: reader, deadline: attempt + 122)
        }

        func stillWaiting(_ test: (Reader) -> Bool) -> Bool {
            waiting = waiting.filter { $0.value.reader.map(test) == true }
            return hasRequests
        }

        func advance() {
            attempt += 1
            waiting = waiting.filter { $0.value.deadline > attempt }
        }
    }

    private var active: (readers: Readers, task: Task<Void, Never>)?

    @discardableResult
    func request(_ reader: Reader, probe: @escaping @MainActor (Readers) async -> Void) -> Task<Void, Never> {
        if let active {
            active.readers.add(reader)
            return active.task
        }
        let readers = Readers()
        readers.add(reader)
        let task = Task { [weak self] in
            if !Task.isCancelled { await probe(readers) }
            if self?.active?.readers === readers { self?.active = nil }
        }
        active = (readers, task)
        return task
    }

    func cancel() {
        active?.task.cancel()
        active = nil
    }
}

/// A cold store has no Firestore client yet. Calling terminate() at this point
/// starts one just to tear it down. Its initial token callback can then outlive
/// the auth listener. Clear the unopened store directly, before any collection
/// reference is constructed, and let all readers await the same operation.
@MainActor
final class FirestoreCacheStartup {
    private var cleanup: Task<Void, Never>?
    var preparing: Bool { cleanup != nil }

    func prepare(
        ownerMatches: Bool,
        deletionPending: Bool,
        writeFence: () -> Void,
        clear: @escaping @MainActor () async throws -> Void,
        persistOwner: @escaping @MainActor () -> Bool,
        finish: @escaping @MainActor (Bool) -> Void
    ) {
        guard !preparing, !ownerMatches || deletionPending else { return }
        writeFence()
        cleanup = Task {
            defer { self.cleanup = nil }
            do {
                try await clear()
                finish(persistOwner())
            } catch {
                finish(false)
            }
        }
    }

    func wait() async {
        await cleanup?.value
    }
}

/// The default Firestore cache is a shared read projection, not the HTTP outbox.
/// Rotate on the main actor so no new listener can open the retiring disk store.
@MainActor
final class AccountFirestoreCache {
    private static var clients: [ObjectIdentifier: AccountFirestoreCache] = [:]
    private let auth: Auth
    private let settings: FirestoreSettings
    private let pendingURL: URL
    private var ownerURL: URL { pendingURL.appendingPathExtension("owner") }
    private var ownerDigest: Data { Data(SHA256.hash(data: Data(owner.utf8))) }

    // Publish ownership atomically before removing the cleanup fence.
    private func persistOwner() -> Bool {
        do {
            try FileManager.default.createDirectory(at: ownerURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try ownerDigest.write(to: ownerURL, options: .atomic)
            return true
        } catch {
            NSLog("Could not persist Firestore cache ownership")
            return false
        }
    }
    private var owner: String
    private var token: AuthStateDidChangeListenerHandle?
    private(set) var current: Firestore
    fileprivate let startup = FirestoreCacheStartup()
    private var rotating = false
    var clearing: Bool { startup.preparing || rotating }
    private var retiring: Firestore?
    private var needsRetry = false
    private var deletionRequired = false
    private struct Subscription {
        weak var owner: AnyObject?
        let refresh: @MainActor () -> Void
    }
    private var readers: [ObjectIdentifier: Subscription] = [:]

    static func install(_ db: Firestore, auth: Auth) -> AccountFirestoreCache {
        let cache = AccountFirestoreCache(db, auth: auth)
        clients[ObjectIdentifier(db.app)] = cache
        cache.start()
        return cache
    }

    static func resolve(_ db: Firestore) -> Firestore {
        clients[ObjectIdentifier(db.app)]?.current ?? db
    }

    static func revoke(_ db: Firestore, uid: String) {
        guard let cache = clients[ObjectIdentifier(db.app)], !uid.isEmpty, cache.owner == uid else { return }
        cache.purge()
    }

    static func observe<T: AnyObject>(_ db: Firestore, _ reader: T, _ refresh: @escaping @MainActor (T) -> Void) {
        guard let cache = clients[ObjectIdentifier(db.app)] else { return }
        cache.readers = cache.readers.filter { $0.value.owner != nil }
        cache.readers[ObjectIdentifier(reader)] = Subscription(owner: reader) { [weak reader] in
            if let reader { refresh(reader) }
        }
    }

    private init(_ db: Firestore, auth: Auth) {
        self.auth = auth
        current = db
        settings = db.settings
        let scope = "firestore-owner." + db.app.name + "." + (db.app.options.projectID ?? "")
        let digest = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        pendingURL = URL.applicationSupportDirectory.appendingPathComponent("firestore-cleanup-" + digest)
        owner = auth.currentUser?.uid ?? ""
    }

    private func start() {
        startup.prepare(
            ownerMatches: (try? Data(contentsOf: ownerURL)) == ownerDigest,
            deletionPending: FileManager.default.fileExists(atPath: pendingURL.path),
            writeFence: writeCleanupFence,
            clear: { try await self.current.clearPersistence() },
            persistOwner: {
                // Auth can finish restoring the user while disk I/O is pending.
                // No reader has opened this store yet, so a single clear suffices.
                self.owner = self.auth.currentUser?.uid ?? ""
                return self.persistOwner()
            },
            finish: { safe in
                self.needsRetry = !safe
                if safe {
                    try? FileManager.default.removeItem(at: self.pendingURL)
                } else {
                    // The original database has never opened a collection. Set
                    // its cache policy before letting the first reader through.
                    self.configureMemoryCache()
                    NSLog("Firestore startup cleanup failed; using memory-only cache")
                }
            }
        )
        token = auth.addStateDidChangeListener { [weak self] _, _ in
            Task { @MainActor in self?.accountChanged() }
        }
    }

    func accountChanged() {
        let next = auth.currentUser?.uid ?? ""
        guard next != owner else { return }
        let previous = owner
        owner = next
        guard !startup.preparing else { return }
        if !previous.isEmpty || rotating || needsRetry { purge() }
        else if !persistOwner() { purge() }
    }

    private let recovery = FirestoreRecovery<TeamMessagingModel>()
    private var lastRestart: ContinuousClock.Instant?

    /// Only an established watch that fell back to cache may request recovery.
    /// A probe never authorizes a read. Coalesce by SDK instance and fence the
    /// result against logout, database rotation and views that have gone away.
    static func recover(_ db: Firestore, reader: TeamMessagingModel) {
        guard let cache = clients[ObjectIdentifier(db.app)], db === cache.current,
              !cache.clearing, !cache.needsRetry else { return }
        cache.recovery.request(reader) { [weak cache] readers in
            guard let cache else { return }
            guard let endpoint = cache.recoveryEndpoint else { return }
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.httpCookieStorage = nil
            config.urlCredentialStorage = nil
            let session = URLSession(configuration: config, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            // A stalled route can remain satisfied without a path transition.
            // Keep a bounded recovery window for the active reader.
            while readers.hasRequests {
                defer { readers.advance() }
                let delay: Int
                switch readers.attempt {
                case 0..<3: delay = 2
                case 3..<6: delay = 3
                case 6..<10: delay = 4
                case 10..<20: delay = 5
                default: delay = 8
                }
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                guard !Task.isCancelled, readers.stillWaiting({ $0.awaitingNetwork }) else { return }
                var request = URLRequest(url: endpoint, timeoutInterval: 2)
                request.httpMethod = "HEAD"
                guard let (_, response) = try? await session.data(for: request),
                      let http = response as? HTTPURLResponse, [200, 404].contains(http.statusCode) else { continue }
                guard !Task.isCancelled, db === cache.current, !cache.clearing,
                      readers.stillWaiting({ $0.awaitingNetwork }),
                      cache.owner == cache.auth.currentUser?.uid else { return }
                if let last = cache.lastRestart, last.duration(to: .now) < .seconds(10) { continue }
                cache.lastRestart = .now
                // Recreate a stalled channel without deleting the authorized
                // cache. An intervening logout or revocation takes precedence.
                cache.restartTransport()
                return
            }
        }
    }

    private var recoveryEndpoint: URL? {
        let host = settings.host
        if settings.isSSLEnabled && (host == "firestore.googleapis.com" || host == "firestore.googleapis.com:443") {
            return URL(string: "https://firestore.googleapis.com/")
        }
        #if DEBUG && targetEnvironment(simulator)
        if !settings.isSSLEnabled, host.hasPrefix("127.0.0.1:"), UInt16(host.dropFirst(10)) != nil {
            return URL(string: "http://" + host + "/")
        }
        #endif
        return nil
    }

    static func signedOut(_ db: Firestore) {
        clients[ObjectIdentifier(db.app)]?.accountChanged()
    }

    func restartTransport() {
        guard !clearing, !needsRetry, owner == auth.currentUser?.uid else { return }
        retire(delete: false)
    }

    private func purge() { retire(delete: true) }

    private func writeCleanupFence() {
        do {
            try FileManager.default.createDirectory(at: pendingURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data([1]).write(to: pendingURL, options: .atomic)
        } catch {
            // Deleting the prior authorization needs no new data blocks.
            try? FileManager.default.removeItem(at: ownerURL)
            NSLog("Could not persist Firestore cleanup marker")
        }
    }

    private func retire(delete: Bool) {
        guard !startup.preparing else { return }
        recovery.cancel()
        if delete {
            deletionRequired = true
            writeCleanupFence()
        }
        if rotating {
            // A second account change during disk deletion must not inherit
            // the first replacement's in-memory documents.
            let app = current.app
            current.terminate(completion: nil)
            useMemory(app)
            return
        }
        rotating = true
        let retired = current
        retiring = retired
        let app = retired.app
        retired.terminate { [weak self] error in
            Task { @MainActor in
                guard let self, let retired = self.retiring else { return }
                self.accountChanged()
                if error != nil { self.finished(false); return }
                if !self.deletionRequired { self.finished(true); return }
                do {
                    try await retired.clearPersistence()
                    self.finished(true)
                } catch { self.finished(false) }
            }
        }
        useMemory(app)
    }

    private func useMemory(_ app: FirebaseApp) {
        // Firebase unregisters the instance synchronously on terminate.
        current = Firestore.firestore(app: app)
        configureMemoryCache()
    }

    private func configureMemoryCache() {
        let temporary = current.settings
        temporary.host = settings.host
        temporary.isSSLEnabled = settings.isSSLEnabled
        temporary.cacheSettings = MemoryCacheSettings()
        current.settings = temporary
    }

    private func finished(_ cleared: Bool) {
        retiring = nil
        let safe = cleared && (!deletionRequired || persistOwner())
        needsRetry = !safe
        let deleted = deletionRequired
        deletionRequired = false
        if safe {
            let app = current.app
            current.terminate(completion: nil)
            current = Firestore.firestore(app: app)
            current.settings = settings
            if deleted { try? FileManager.default.removeItem(at: pendingURL) }
        } else {
            NSLog("Firestore cache purge failed; retaining memory-only mode until retry")
        }
        rotating = false
        for reader in Array(readers.values) { reader.refresh() }
    }
}
