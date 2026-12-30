import AuthenticationServices
import SwiftUI

/// Account authentication owns its native form; model-provider credentials live
/// in Models & Services and are intentionally outside this page.
struct LingxiAccountSection: View {
    @Environment(\.theme) private var theme
    @State private var account = FirebaseAccount.shared
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            if let user = account.user {
                profile(user)
            } else {
                AccountSignInView(account: account)
            }
        }
        .onChange(of: scenePhase) { _, phase in if phase == .active { account.reload() } }
    }

    private func profile(_ user: LingxiAccountProfile) -> some View {
        Form {
            Section {
                profileIdentity(user)
                if !user.isEmailVerified && user.email != nil {
                    Button(action: account.verifyEmail) {
                        Label("account_send_verification", systemImage: "envelope")
                    }
                }
                Button(action: account.reload) {
                    Label("account_refresh", systemImage: "arrow.clockwise")
                }
                .accessibilityIdentifier("account.refresh")
            } footer: {
                AccountFeedback(account: account)
            }
            .disabled(account.busy)

            Section {
                Button(role: .destructive, action: account.signOut) {
                    Label {
                        Text("account_sign_out")
                    } icon: {
                        Image(systemName: "rectangle.portrait.and.arrow.right")
                            .foregroundStyle(.red)
                            .accessibilityHidden(true)
                    }
                }
                .accessibilityIdentifier("account.signout")
                .disabled(account.busy)
                Link(destination: SafetyText.deletion) {
                    Label("privacy_deletion_link", systemImage: "person.crop.circle.badge.minus").foregroundStyle(.red)
                }
                .accessibilityIdentifier("account.delete")
            }
            Section {
                Link(destination: Self.privacyURL) {
                    Label("privacy_policy_link", systemImage: "hand.raised")
                }
            } footer: {
                Text("account_local_use_note")
            }
        }
        .formStyle(.grouped)
    }

    private func profileIdentity(_ user: LingxiAccountProfile) -> some View {
        let name = user.displayName ?? user.email ?? String(localized: "account_signed_in")
        return HStack(spacing: 12) {
            if !typeSize.isAccessibilitySize {
                Image(systemName: "person.fill")
                    .font(.title3)
                    .foregroundStyle(theme.accent)
                    .frame(width: 48, height: 48)
                    .background(theme.selection, in: Circle())
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(name)
                    .font(.title3.weight(.semibold))
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("account.profile")
                if let email = user.email {
                    if email != name {
                        Text(email)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .accessibilityIdentifier("account.email.value")
                    }
                    Label {
                        Text(user.isEmailVerified ? "account_email_verified" : "account_email_unverified")
                    } icon: {
                        Image(systemName: user.isEmailVerified ? "checkmark.seal" : "clock")
                            .foregroundStyle(user.isEmailVerified ? theme.accent : Color.secondary)
                            .accessibilityHidden(true)
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 8)
    }

    fileprivate static let privacyURL = URL(string: "https://lingxios.net/privacy")!
}

private struct AccountSignInView: View {
    @Environment(\.theme) private var theme
    let account: FirebaseAccount
    @State private var email = ""
    @State private var password = ""
    @State private var register = false
    @State private var presenter: UIViewController?
    @FocusState private var focus: Field?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize

    private enum Field { case email, password }

    private var hasEmail: Bool { !email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var canSubmit: Bool { hasEmail && !password.isEmpty && !account.busy }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 14) {
                    Image("LingxiAppMark").resizable().frame(width: 50, height: 50)
                        .accessibilityHidden(true)
                    Text(register ? "account_create" : "account_sign_in_title")
                        .font(.largeTitle.bold())
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("account.heading")
                }

                VStack(spacing: 12) {
                    VStack(spacing: 0) {
                        fieldRow(.email, symbol: "envelope", label: "account_email", isEmpty: email.isEmpty) {
                            TextField("account_email", text: $email, prompt: Text(verbatim: ""))
                                .textContentType(.username).keyboardType(.emailAddress)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .submitLabel(.next).onSubmit { focus = .password }
                                .accessibilityIdentifier("account.email")
                        }
                        Divider().padding(.leading, typeSize.isAccessibilitySize ? 16 : 52)
                        fieldRow(.password, symbol: "lock", label: "account_password", isEmpty: password.isEmpty) {
                            SecureField("account_password", text: $password, prompt: Text(verbatim: ""))
                                .textContentType(register ? .newPassword : .password)
                                .submitLabel(.go).onSubmit(submit)
                                .accessibilityIdentifier("account.password")
                        }
                    }
                    .textFieldStyle(.plain)
                    .background(Color(uiColor: .secondarySystemGroupedBackground))
                    .clipShape(.rect(cornerRadius: 16))

                    Button(action: submit) {
                        Text(register ? "account_create" : "account_sign_in")
                            .font(.headline)
                            .frame(maxWidth: .infinity, minHeight: 30)
                    }
                    .accentButtonStyle().controlSize(.large)
                    .buttonBorderShape(.roundedRectangle(radius: 14))
                    .disabled(!canSubmit)
                    .accessibilityIdentifier("account.submit")

                    AccountFeedback(account: account)

                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 20) { accountLinks }.fixedSize(horizontal: true, vertical: false)
                        VStack(spacing: 0) { accountLinks }
                    }
                    .font(.subheadline.weight(.medium))
                    .multilineTextAlignment(.center)
                }
                .disabled(account.busy)

                Divider()

                if account.socialLoginEnabled {
                    SignInWithAppleButton(.continue, onRequest: account.prepareApple, onCompletion: account.completeApple)
                        .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
                        .frame(height: 50)
                        .disabled(account.busy)
                        .accessibilityIdentifier("account.apple")
                    googleButton
                } else {
                    Text(SafetyText.value("recovery")).font(.footnote).foregroundStyle(.secondary)
                    Button("account_forgot_password") {
                        register = false
                        if hasEmail { account.resetPassword(email: email) } else { focus = .email }
                    }
                    .disabled(account.busy)
                    .accessibilityIdentifier("account.recover")
                }
                Link(SafetyText.value("terms"), destination: SafetyText.terms).font(.footnote)
                VStack(spacing: 0) {
                    Text("account_local_use_note")
                        .font(.footnote).foregroundStyle(.secondary)
                    Link("privacy_policy_link", destination: LingxiAccountSection.privacyURL)
                        .font(.footnote.weight(.medium))
                        .padding(.horizontal, 8)
                        .frame(minHeight: 44)
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
            }
            .frame(maxWidth: 440)
            .padding(.horizontal, 24).padding(.vertical, 20)
            .frame(maxWidth: .infinity)
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .scrollDismissesKeyboard(.interactively)
        .background(AccountPresentationAnchor { presenter = $0 }.frame(width: 0, height: 0))
    }

    private func fieldRow(
        _ field: Field, symbol: String, label: LocalizedStringKey, isEmpty: Bool,
        @ViewBuilder input: () -> some View
    ) -> some View {
        HStack(spacing: 14) {
            if !typeSize.isAccessibilitySize {
                Image(systemName: symbol).resizable().scaledToFit()
                    .frame(width: 22, height: 20)
                    .foregroundStyle(focus == field ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
                    .accessibilityHidden(true)
            }
            ZStack(alignment: .leading) {
                if isEmpty {
                    Text(label).foregroundStyle(.secondary)
                        .accessibilityHidden(true).allowsHitTesting(false)
                }
                input().focused($focus, equals: field)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .frame(minHeight: 54)
        .background(focus == field ? theme.selection : .clear)
        .contentShape(.rect)
        .onTapGesture { focus = field }
    }

    @ViewBuilder private var accountLinks: some View {
        Button {
            focus = nil
            password = ""
            register.toggle()
            account.clearMessage()
        } label: {
            Text(register ? "account_existing" : "account_register").frame(minHeight: 44)
        }
        .accessibilityIdentifier("account.mode")
        if !register {
            Button {
                focus = nil
                account.resetPassword(email: email)
            } label: {
                Text("account_forgot_password").frame(minHeight: 44)
            }
            .disabled(!hasEmail)
            .accessibilityIdentifier("account.reset")
        }
    }

    private var googleButton: some View {
        Button {
            focus = nil
            if let presenter { account.google(presenting: presenter) }
        } label: {
            HStack(spacing: 12) {
                Image("GoogleG").renderingMode(.original).resizable()
                    .frame(width: 20, height: 20).accessibilityHidden(true)
                Text("account_google").font(.body.weight(.medium))
            }
            .foregroundStyle(colorScheme == .dark ? Color.white : .black)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(uiColor: .systemGray)) }
            .contentShape(.rect(cornerRadius: 14))
        }
        .buttonStyle(AccountProviderButtonStyle())
        .disabled(account.busy || presenter == nil)
        .accessibilityIdentifier("account.google")
    }

    private func submit() {
        guard canSubmit else { return }
        focus = nil
        account.emailSignIn(email: email, password: password, register: register)
    }
}

private struct AccountProviderButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(isEnabled ? (configuration.isPressed ? 0.72 : 1) : 0.48)
    }
}

private struct AccountFeedback: View {
    let account: FirebaseAccount

    var body: some View {
        if account.busy {
            ProgressView("account_processing")
        } else if let message = account.message {
            Text(message).font(.subheadline).foregroundStyle(.secondary)
                .accessibilityIdentifier("account.message")
                .onAppear { AccessibilityNotification.Announcement(message).post() }
        }
    }
}

private struct AccountPresentationAnchor: UIViewControllerRepresentable {
    let resolve: (UIViewController) -> Void
    func makeUIViewController(context: Context) -> UIViewController {
        let controller = UIViewController()
        DispatchQueue.main.async { resolve(controller) }
        return controller
    }
    func updateUIViewController(_ controller: UIViewController, context: Context) {}
}
