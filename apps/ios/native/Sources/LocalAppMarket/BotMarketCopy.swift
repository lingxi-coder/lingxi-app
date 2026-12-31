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
    @Environment(TabCoordinator.self) private var tabs
    @Environment(AppNavigationModel.self) private var navigation
    @State private var presenting = false
    @State private var draft: PersonalBotMarketInstall?
    @State private var approved = false
    @State private var proceed = false
    @State private var failed = false
    @State private var retry = 0

    var body: some View {
        Button("local_bot_market_install") {
            proceed = false
            approved = false
            failed = false
            draft = nil
            presenting = true
        }
        .sheet(isPresented: $presenting, onDismiss: {
            defer { draft = nil }
            guard proceed, approved, let draft, draft.isAuthorized else { return }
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
                        } else if let draft, draft.owner == FirebaseAccount.shared.user?.uid {
                            Text("local_bot_market_install_hint").foregroundStyle(.secondary)
                            PersonalBotMarketReview(install: draft)
                            Section {
                                Toggle("local_bot_market_approve", isOn: $approved)
                                Button("local_bot_review") {
                                    proceed = true
                                    presenting = false
                                }
                                .disabled(!approved || !draft.isAuthorized)
                            }
                        } else if failed {
                            Text("local_bot_market_verify_failed").foregroundStyle(.red)
                            Button("common_retry") { retry += 1 }
                        } else {
                            ProgressView()
                        }
                    }
                    .navigationTitle("local_bot_market_install")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("common_cancel") { presenting = false } }
                    }
                    .task(id: LoadKey(owner: FirebaseAccount.shared.user?.uid, retry: retry)) { await load() }
                }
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
        draft = nil
        approved = false
        failed = false
        guard let user = BotMarketHandoff.currentUser else { return }
        let owner = user.uid
        do {
            guard BotMarketHandoff.validID(listing), BotMarketHandoff.validatedAPIRoot(apiRoot.absoluteString) == apiRoot else {
                throw MarketFailure("INVALID_ROUTE")
            }
            let authorization = PersonalBotMarketAuthorization(owner: owner) {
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
            draft = checked
        } catch {
            if !Task.isCancelled { failed = true }
        }
    }
}
