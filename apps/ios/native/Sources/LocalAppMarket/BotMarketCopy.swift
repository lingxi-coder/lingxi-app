import Foundation
import FirebaseAuth
import SwiftUI

extension PersonalBotMarketInstall {
    @MainActor var isAuthorized: Bool {
        (try? authorization.check()) != nil && FirebaseAccount.shared.user?.uid == owner && SafetyConsent.shared.termsAccepted
    }
}

/// Review is deliberately separate from the editor. A market link can never
/// save a project, grant skills or prefill an installer's resource bindings.
struct BotMarketCopyAction: View {
    let listing: String
    let version: String?
    let apiRoot: URL
    var installed: ProjectRecord? = nil
    @Environment(TabCoordinator.self) private var tabs
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(ProjectStore.self) private var store
    @State private var presenting = false
    @State private var draft: PersonalBotMarketInstall?
    @State private var expected: ProjectRecord?
    @State private var upgrade: PersonalBotMarketUpgrade?
    @State private var useReleaseRole: Bool?
    @State private var access = false
    @State private var current = false
    @State private var applying = false
    @State private var approved = false
    @State private var proceed = false
    @State private var failure: String?
    @State private var retry = 0

    private var title: LocalizedStringKey { installed == nil ? "local_bot_market_install" : "local_bot_upgrade_check" }

    var body: some View {
        Button(title) {
            expected = installed
            resetReview()
            presenting = true
        }
        .accessibilityIdentifier(installed == nil ? "bots.local.market.install" : "bots.local.market.upgrade")
        .sheet(isPresented: $presenting, onDismiss: {
            defer { resetReview(); expected = nil }
            guard expected == nil, proceed, approved, let draft, draft.isAuthorized else { return }
            tabs.reviewMarketBot(draft)
        }) {
            CommunityTerms(onDecline: { presenting = false }) {
                NavigationStack {
                    List {
                        if FirebaseAccount.shared.user == nil {
                            Button("remote_sign_in") {
                                presenting = false
                                navigation.showSettings(.account, origin: tabs.sessionTab)
                            }
                        } else if let failure {
                            Text(failure).foregroundStyle(.red)
                            Button("common_retry") { retry += 1 }
                        } else if current {
                            Text("local_bot_upgrade_current")
                        } else if let draft, draft.owner == FirebaseAccount.shared.user?.uid {
                            if let upgrade {
                                upgradeSummary(upgrade)
                            } else {
                                Text("local_bot_market_install_hint").foregroundStyle(.secondary)
                            }
                            PersonalBotMarketReview(install: draft)
                            Section {
                                if upgrade?.needsAccessReview == true {
                                    Toggle("local_bot_upgrade_access", isOn: $access)
                                        .accessibilityIdentifier("bots.local.market.access")
                                }
                                Toggle("local_bot_market_approve", isOn: $approved)
                                    .accessibilityIdentifier("bots.local.market.approve")
                                if let expected, let upgrade {
                                    Button("local_bot_upgrade_apply") { apply(upgrade, expected: expected, draft: draft) }
                                        .disabled(!approved || !draft.isAuthorized ||
                                            !upgrade.ready(useReleaseRole: useReleaseRole, access: access))
                                        .accessibilityIdentifier("bots.local.market.apply")
                                } else if expected == nil {
                                    Button("local_bot_review") {
                                        proceed = true
                                        presenting = false
                                    }
                                    .disabled(!approved || !draft.isAuthorized)
                                }
                            }
                        } else {
                            ProgressView()
                        }
                    }
                    .disabled(applying)
                    .interactiveDismissDisabled(applying)
                    .navigationTitle(title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("common_cancel") { presenting = false }.disabled(applying)
                        }
                        if applying { ToolbarItem(placement: .confirmationAction) { ProgressView() } }
                    }
                }
                .task(id: LoadKey(owner: FirebaseAccount.shared.user?.uid, retry: retry)) { await load() }
            }
        }
    }

    private func resetReview() {
        draft = nil
        approved = false
        proceed = false
        failure = nil
        current = false
        upgrade = nil
        access = false
        useReleaseRole = nil
    }

    @ViewBuilder private func change(_ key: LocalizedStringKey, _ values: [String]) -> some View {
        if !values.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(key).font(.subheadline).foregroundStyle(.secondary)
                Text(verbatim: values.joined(separator: ", "))
            }
        }
    }

    @ViewBuilder private func upgradeSummary(_ plan: PersonalBotMarketUpgrade) -> some View {
        Section {
            Text(verbatim: plan.old.version + " → " + plan.next.version).font(.headline)
            Text("local_bot_upgrade_hint").font(.subheadline).foregroundStyle(.secondary)
            if plan.old.license != plan.next.license {
                Text(verbatim: plan.old.license + " → " + plan.next.license)
            }
            change("local_bot_upgrade_added", plan.added)
            change("local_bot_upgrade_changed", plan.changed)
            change("local_bot_upgrade_removed", plan.removed)
            change("local_bot_upgrade_resources", plan.addedResources)
            change("local_bot_upgrade_required", plan.required)
            change("local_bot_upgrade_unbound", plan.removedResources)
            change("local_bot_upgrade_retained", plan.retainedGrants)
        }
        if plan.chooseRole {
            Section("local_bot_upgrade_role") {
                role(false, "local_bot_upgrade_mine", plan.current.persona)
                role(true, "local_bot_upgrade_theirs", plan.incomingRole)
            }
        }
    }

    private func role(_ incoming: Bool, _ label: LocalizedStringKey, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                useReleaseRole = incoming
                approved = false
            } label: {
                Label(label, systemImage: useReleaseRole == incoming ? "checkmark.circle.fill" : "circle")
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier(incoming ? "bots.local.market.role.new" : "bots.local.market.role.local")
            Text(verbatim: text).textSelection(.enabled)
        }
    }

    private func apply(_ plan: PersonalBotMarketUpgrade, expected: ProjectRecord, draft: PersonalBotMarketInstall) {
        guard !applying, approved, draft.isAuthorized,
              let profile = try? plan.merge(useReleaseRole: useReleaseRole, access: access) else { return }
        applying = true
        Task { @MainActor in
            defer { applying = false }
            do {
                _ = try await store.upgradePersonalBot(expected: expected, profile: profile, marketFiles: draft.materials)
                presenting = false
            } catch {
                failure = String(localized: "local_bot_upgrade_failed")
            }
        }
    }

    private struct LoadKey: Equatable { let owner: String?; let retry: Int }

    private func load() async {
        struct Listing: Decodable {
            struct Release: Decodable { let id: String }
            let id: String
            let summary: String
            let currentVersion: Release?
        }
        resetReview()
        guard let user = BotMarketHandoff.currentUser else { return }
        let owner = user.uid
        do {
            guard BotMarketHandoff.validID(listing), BotMarketHandoff.validatedAPIRoot(apiRoot.absoluteString) == apiRoot else {
                throw MarketFailure("INVALID_ROUTE")
            }
            let authorization = PersonalBotMarketAuthorization(owner: owner, origin: apiRoot.absoluteString) {
                BotMarketHandoff.currentUser?.uid == owner
            }
            try authorization.observe {
                _ = SafetyConsent.shared.revocation
                return FirebaseAccount.shared.connectOwner.uid == owner && SafetyConsent.shared.termsAccepted
            }
            let api = try MarketAPI(baseURL: apiRoot, followsRedirects: false)
            let token = try await user.getIDToken()
            func authorized() throws -> String {
                try Task.checkCancellation()
                try authorization.check()
                return token
            }
            let entry: Listing = try await api.authenticatedValue("bots/\(listing)", bearer: authorized())
            guard entry.id == listing, let releaseID = version ?? entry.currentVersion?.id, BotMarketHandoff.validID(releaseID) else {
                throw MarketFailure("NO_RELEASE")
            }
            _ = try authorized()
            if let expected {
                guard let old = expected.personalBot?.market, old.listingId == entry.id else {
                    throw MarketFailure("INVALID_BOT_UPGRADE")
                }
                if old.versionId == releaseID {
                    current = true
                    return
                }
            }
            let release: BotMarketRelease = try await api.authenticatedValue(
                "bots/\(listing)/versions/\(releaseID)", bearer: authorized())
            try release.validateRoute(listing: listing, version: releaseID)
            let bytes = try await api.botArchive(listing: listing, version: releaseID, size: release.sizeBytes, bearer: authorized())
            _ = try authorized()
            let check = Task.detached(priority: .userInitiated) {
                try release.verified(listing: entry.id, version: releaseID, summary: entry.summary,
                                     authorization: authorization, archive: bytes)
            }
            let checked = try await withTaskCancellationHandler { try await check.value } onCancel: { check.cancel() }
            _ = try authorized()
            if let profile = expected?.personalBot {
                upgrade = try PersonalBotMarketUpgrade(current: profile, incoming: checked.profile, capabilities: checked.capabilities)
            }
            draft = checked
        } catch {
            if !Task.isCancelled { failure = String(localized: "local_bot_market_verify_failed") }
        }
    }
}
