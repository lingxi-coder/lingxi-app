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
    private var loginGeneration = UUID()
    private(set) var user: LingxiAccountProfile? {
        didSet {
            if user?.uid != oldValue?.uid { loginGeneration = UUID() }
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
