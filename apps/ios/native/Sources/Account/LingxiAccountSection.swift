import SwiftUI

/// Account authentication owns its native form; model-provider credentials live
/// in Models & Services and are intentionally outside this page.
struct LingxiAccountSection: View {
    @State private var account = FirebaseAccount.shared
    @Environment(\.scenePhase) private var scenePhase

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
                VStack(spacing: 12) {
                    Image(systemName: "person.crop.circle.fill")
                        .font(.system(size: 56)).foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    Text("account_title").font(.title2.bold())
                        .accessibilityIdentifier("account.heading")
                    Text(user.displayName ?? user.email ?? String(localized: "account_signed_in"))
                        .font(.headline).textSelection(.enabled)
                        .accessibilityIdentifier("account.profile")
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
            }
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)

            Section {
                if let email = user.email {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("account_email").font(.subheadline).foregroundStyle(.secondary)
                        Text(email).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("account.email.value")
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                Label(user.isEmailVerified ? "account_email_verified" : "account_email_unverified",
                      systemImage: user.isEmailVerified ? "checkmark.seal.fill" : "exclamationmark.circle")
                    .foregroundStyle(user.isEmailVerified ? Color.green : Color.secondary)
                if !user.isEmailVerified && user.email != nil {
                    Button("account_send_verification", action: account.verifyEmail)
                }
                Button(action: account.reload) {
                    Label("account_refresh", systemImage: "arrow.clockwise")
                }
                .accessibilityIdentifier("account.refresh")
            }
            Section {
                Button("account_sign_out", role: .destructive, action: account.signOut)
                    .accessibilityIdentifier("account.signout")
            }
            if account.busy || account.message != nil {
                Section { AccountFeedback(account: account) }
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
        .disabled(account.busy)
    }

    fileprivate static let privacyURL = URL(string: "https://lingxios.net/privacy")!
}

private struct AccountSignInView: View {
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
                    .buttonStyle(.borderedProminent).controlSize(.large)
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

                googleButton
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
        .background(focus == field ? Color.accentColor.opacity(0.07) : .clear)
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
        .buttonStyle(.plain)
        .disabled(account.busy || presenter == nil)
        .accessibilityIdentifier("account.google")
    }

    private func submit() {
        guard canSubmit else { return }
        focus = nil
        account.emailSignIn(email: email, password: password, register: register)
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
