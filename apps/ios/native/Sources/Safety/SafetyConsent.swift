import SwiftUI
import UIKit

@MainActor @Observable
final class SafetyConsent {
    static let shared = SafetyConsent()
    static let termsVersion = "2026-12-28"
    private let defaults: UserDefaults
    private var revision = 0
    private var presenting = false
    private(set) var revocation = UUID()

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    private var owner: String {
        let uid = FirebaseAccount.shared.user?.uid
        return AISharingRoute.hash([Self.termsVersion, uid.map { "uid:" + $0 } ?? "local"])
    }
    private var termsKey: String { "safety.terms." + owner }
    private var aiKey: String { "safety.ai.v1." + owner }
    private var testing: Bool {
        #if DEBUG && targetEnvironment(simulator)
        IsolatedSimulatorTesting.enabled || NSClassFromString("XCTestCase") != nil
        #else
        false
        #endif
    }
    var termsAccepted: Bool {
        _ = revision
        return testing || defaults.bool(forKey: termsKey)
    }
    func acceptTerms() {
        defaults.set(true, forKey: termsKey)
        revision += 1
    }

    private var grants: [String] {
        _ = revision
        return defaults.stringArray(forKey: aiKey) ?? []
    }
    var hasGrants: Bool { !grants.isEmpty }
    func revoke() {
        defaults.removeObject(forKey: aiKey)
        defaults.set(UUID().uuidString, forKey: aiKey + ".epoch")
        revocation = UUID()
        revision += 1
    }
    /// A later grant cannot resurrect a queued message from before revocation.
    var outboxEpoch: String { defaults.string(forKey: aiKey + ".epoch") ?? "initial" }

    func permitsQueued(digest: String, epoch: String?) -> Bool {
        testing || (termsAccepted && epoch == outboxEpoch && grants.contains(digest))
    }

    func permits(_ route: AISharingRoute) -> Bool {
        testing || (termsAccepted && grants.contains(route.digest))
    }

    /// Only interactive calls may show a prompt. The headless scheduler always
    /// uses permits() on the same launch snapshot that it passes to the engine.
    func request(_ route: AISharingRoute) async -> Bool {
        guard !Task.isCancelled else { return false }
        if permits(route) { return true }
        guard !presenting, !route.recipients.isEmpty,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive && $0.keyWindow != nil }),
              var presenter = scene.keyWindow?.rootViewController else { return false }
        while let next = presenter.presentedViewController { presenter = next }
        guard !presenter.isBeingDismissed, !(presenter is UIAlertController), presenter.view.window != nil else { return false }
        presenting = true
        defer { presenting = false }
        let account = owner
        let generation = revision
        let answer = await withCheckedContinuation { continuation in
            let decision = ConsentDecision(continuation)
            let page = SharingPermissionPage(route: route, needsTerms: !termsAccepted, decide: decision.finish)
            let controller = UIHostingController(rootView: page)
            controller.isModalInPresentation = true
            presenter.present(controller, animated: true)
        }
        guard answer, !Task.isCancelled, scene.activationState == .foregroundActive,
              account == owner, generation == revision else { return false }
        acceptTerms()
        defaults.set(Array((grants + [route.digest]).suffix(64)), forKey: aiKey)
        revision += 1
        return true
    }
}

private final class ConsentDecision {
    private var continuation: CheckedContinuation<Bool, Never>?
    init(_ value: CheckedContinuation<Bool, Never>) { continuation = value }
    func finish(_ allow: Bool) { continuation?.resume(returning: allow); continuation = nil }
    deinit { continuation?.resume(returning: false) }
}

private struct SharingPermissionPage: View {
    @Environment(\.dismiss) private var dismiss
    let route: AISharingRoute
    let needsTerms: Bool
    let decide: (Bool) -> Void
    @State private var agreed = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(SafetyText.value("sharing"))
                    if route.scheduled { Text(SafetyText.value("background")).bold() }
                    ForEach(Array(route.recipients.enumerated()), id: \.offset) { _, label in
                        Text(verbatim: label).font(.callout).textSelection(.enabled)
                    }
                } header: { Text(SafetyText.value("recipients")) }
                if needsTerms {
                    Section {
                        TermsContent()
                        Toggle(SafetyText.value("agree"), isOn: $agreed)
                    }
                }
                Section {
                    Link("privacy_policy_link", destination: URL(string: "https://lingxios.net/privacy")!)
                    Button(SafetyText.value("allow")) { dismiss(); decide(true) }
                        .disabled(needsTerms && !agreed)
                        .accessibilityIdentifier("safety.allow")
                    Button("common_cancel", role: .cancel) { dismiss(); decide(false) }
                }
            }
            .navigationTitle(SafetyText.value("permission"))
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

private struct TermsContent: View {
    var body: some View {
        Text(SafetyText.value("rules"))
        Link(SafetyText.value("terms"), destination: SafetyText.terms)
    }
}

struct CommunityTerms<Content: View>: View {
    let onDecline: () -> Void
    @ViewBuilder let content: () -> Content
    var body: some View {
        if SafetyConsent.shared.termsAccepted || FirebaseAccount.shared.user == nil {
            content()
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    TermsContent()
                    Button(SafetyText.value("agree")) { SafetyConsent.shared.acceptTerms() }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("safety.terms.accept")
                    Button("common_cancel", role: .cancel, action: onDecline)
                }
                .padding()
            }
        }
    }
}
