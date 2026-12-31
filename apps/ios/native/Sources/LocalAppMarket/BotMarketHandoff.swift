import Foundation
import SwiftUI
import FirebaseAuth
import FirebaseCore

struct BotInstallReceipt: Decodable, Sendable {
    let id: String
    let listingId: String
    let versionId: String
    let releaseDigest: String
    let status: String
    let instanceId: String?
    let replacementId: String?
}

/// Public identities and an authenticated receipt; never a mobile worker or model binding.
struct BotMarketHandoff: Codable, Equatable {
    let listingID: String
    var versionID: String?
    var intentID: String? = nil
    var stage: String
    var requestID: String = UUID().uuidString
    var instanceID: String? = nil
    var canRestart: Bool { intentID != nil && ["awaiting_desktop", "claimed", "replaced", "expired"].contains(stage) }
    static func validID(_ value: String) -> Bool { value.range(of: #"^[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil }
    static func validatedAPIRoot(_ value: String) -> URL? {
        guard let parts = URLComponents(string: value), parts.scheme == "https", parts.host?.isEmpty == false,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.percentEncodedPath == "/api/v3/" else { return nil }
        return parts.url
    }
    var desktopURL: URL? {
        guard Self.validID(listingID), versionID.map(Self.validID) ?? true, intentID.map(Self.validID) ?? true else { return nil }
        var parts = URLComponents(string: "https://lingxios.net/open/market/bot/\(listingID)")!
        var query: [URLQueryItem] = []
        if let versionID { query.append(.init(name: "versionId", value: versionID)) }
        if let intentID { query.append(.init(name: "intentId", value: intentID)) }
        parts.queryItems = query.isEmpty ? nil : query
        return parts.url
    }
    static var currentUser: FirebaseAuth.User? {
        FirebaseApp.app().flatMap { Auth.auth(app: $0).currentUser }
    }
    static func key() -> String { "bot-market-handoff:" + (BotMarketHandoff.currentUser?.uid ?? "anonymous") }
    func save() { if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Self.key()) } }
    static func pending() -> Self? {
        guard let data = UserDefaults.standard.data(forKey: key()), let value = try? JSONDecoder().decode(Self.self, from: data), value.desktopURL != nil else { return nil }
        return value
    }
    func resolve(botAPIURL: URL?, create: Bool, restart: Bool = false, abandonCommit: Bool = false) async throws -> Self {
        guard let botAPIURL, let endpoint = Self.validatedAPIRoot(botAPIURL.absoluteString) else { throw MarketFailure("MARKET_NOT_CONFIGURED") }
        let api = try MarketAPI(baseURL: endpoint, followsRedirects: false)
        if intentID == nil && !create { return self }
        guard let user = BotMarketHandoff.currentUser else { throw MarketFailure("SIGN_IN_REQUIRED", String(localized: "bot_market_sign_in_required")) }
        let owner = user.uid
        let token = try await user.getIDToken()
        guard BotMarketHandoff.currentUser?.uid == owner else { throw MarketFailure("ACCOUNT_CHANGED") }
        var captured = Self.pending().flatMap { $0.requestID == requestID ? $0 : nil } ?? self
        var receipt: BotInstallReceipt
        if let intentID = captured.intentID {
            if restart {
                receipt = try await api.authenticatedValue("bot-install-intents/\(intentID)/restart", bearer: token,
                    body: abandonCommit ? ["abandonCommit": .bool(true)] : [:], idempotencyKey: captured.requestID)
            } else {
                receipt = try await api.authenticatedValue("bot-install-intents/\(intentID)", bearer: token)
            }
        } else {
            if captured.versionID == nil {
                struct Detail: Decodable { struct Version: Decodable { let id: String }; let currentVersion: Version? }
                let detail: Detail = try await api.authenticatedValue("bots/\(listingID)", bearer: token)
                captured.versionID = detail.currentVersion?.id
            }
            guard let versionID = captured.versionID, Self.validID(versionID) else { throw MarketFailure("NO_RELEASE") }
            guard BotMarketHandoff.currentUser?.uid == owner else { throw MarketFailure("ACCOUNT_CHANGED") }
            captured.save() // Freeze command identity and release before POST, including ACK loss.
            receipt = try await api.authenticatedValue("bot-install-intents", bearer: token, body: ["listingId": .string(listingID), "versionId": .string(versionID)], idempotencyKey: captured.requestID)
        }
        var followed = Set([receipt.id])
        while let replacementID = receipt.replacementId {
            guard Self.validID(replacementID), followed.count < 20, followed.insert(replacementID).inserted,
                  receipt.listingId == listingID,
                  captured.versionID == nil || captured.versionID == receipt.versionId,
                  restart || captured.intentID == receipt.id,
                  BotMarketHandoff.currentUser?.uid == owner else { throw MarketFailure("HANDOFF_CHANGED") }
            let prior = receipt
            receipt = try await api.authenticatedValue("bot-install-intents/\(replacementID)", bearer: token)
            guard receipt.id == replacementID, receipt.versionId == prior.versionId, receipt.releaseDigest == prior.releaseDigest else { throw MarketFailure("HANDOFF_CHANGED") }
            captured.intentID = replacementID
        }
        guard BotMarketHandoff.currentUser?.uid == owner else { throw MarketFailure("ACCOUNT_CHANGED") }
        guard receipt.listingId == listingID, captured.versionID == nil || captured.versionID == receipt.versionId,
              Self.validID(receipt.id), Self.validID(receipt.versionId) else { throw MarketFailure("HANDOFF_CHANGED") }
        guard restart || captured.intentID == nil || captured.intentID == receipt.id,
              ["awaiting_desktop", "claimed", "committing", "replaced", "installed", "expired"].contains(receipt.status),
              receipt.status != "installed" || receipt.instanceId?.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil else { throw MarketFailure("INVALID_HANDOFF_RECEIPT") }
        captured.versionID = receipt.versionId; captured.intentID = receipt.id; captured.stage = receipt.status; captured.instanceID = receipt.instanceId
        captured.save()
        return captured
    }
}

struct BotMarketHandoffPage: View {
    let listingID: String
    let versionID: String?
    let intentID: String?
    let marketURL: URL?
    let botAPIURL: URL?
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var handoff: BotMarketHandoff
    @State private var error: String?
    @State private var busy = false
    @State private var confirmRecovery = false
    init(listingID: String, versionID: String?, intentID: String?, marketURL: URL?, botAPIURL: URL?) {
        self.listingID = listingID; self.versionID = versionID; self.intentID = intentID; self.marketURL = marketURL
        self.botAPIURL = botAPIURL
        let pending = BotMarketHandoff.pending().flatMap { value in value.listingID == listingID && (versionID == nil || value.versionID == versionID) && (intentID == nil || value.intentID == intentID) ? value : nil }
        _handoff = State(initialValue: pending ?? .init(listingID: listingID, versionID: versionID, intentID: intentID, stage: "awaiting_desktop"))
    }
    private var detailURL: URL? {
        guard let marketURL, BotMarketHandoff.validID(listingID), var parts = URLComponents(url: marketURL, resolvingAgainstBaseURL: false) else { return nil }
        parts.path = "/bots/\(listingID)"; parts.queryItems = [.init(name: "platform", value: "macos")]; parts.fragment = nil
        return parts.url
    }
    var body: some View {
        List {
            Section("bot_market_download") {
                SafetyReportButton(kind: .bot, reference: listingID)
                LabeledContent("bot_market_listing") { Text(verbatim: listingID).textSelection(.enabled) }
                if let versionID = handoff.versionID { LabeledContent("bot_market_release") { Text(verbatim: versionID).textSelection(.enabled) } }
                if let botAPIURL, intentID == nil {
                    BotMarketCopyAction(listing: listingID, version: handoff.versionID, apiRoot: botAPIURL)
                        .disabled(busy)
                }
                if let detailURL { Button("bot_market_view") { handoff.save(); openURL(detailURL) { accepted in if !accepted { error = String(localized: "bot_market_browser_failed") } } } }
            }
            Section {
                Text(handoff.stage == "installed" ? "bot_market_downloaded_desktop" : "bot_market_continue_desktop").font(.headline)
                Text("bot_market_desktop_setup_hint")
                Button("bot_market_prepare_handoff") { Task { await refresh(create: true) } }.disabled(busy)
                if handoff.intentID != nil, let desktopURL = handoff.desktopURL {
                    if handoff.stage != "replaced" && handoff.stage != "expired" {
                        ShareLink(item: desktopURL) { Label("bot_market_send_desktop", systemImage: "square.and.arrow.up") }
                        Text(desktopURL.absoluteString).font(.caption).textSelection(.enabled)
                    }
                    Button("bot_market_check_download") { Task { await refresh(create: false) } }.disabled(busy)
                    if handoff.canRestart {
                        Button("Generate a new Desktop install link") { Task { await refresh(create: false, restart: true) } }.disabled(busy)
                    }
                }
                if handoff.stage == "committing" {
                    Text("Continue on the Desktop that started installation.").foregroundStyle(.secondary)
                    Button("Original Desktop unavailable") { confirmRecovery = true }.disabled(busy)
                }
                if handoff.stage == "expired" {
                    Text("The install link expired. Generate a new link to continue with the same release.").foregroundStyle(.secondary)
                }
                if handoff.intentID != nil {
                    Text(handoff.stage == "installed" ? "bot_market_installed_note" : "bot_market_handoff_saved_note").foregroundStyle(.secondary)
                }
            }
            if let error { Text(error).foregroundStyle(.red) }
        }
        .navigationTitle("bot_market_title")
        .confirmationDialog("Generate a new Desktop install link", isPresented: $confirmRecovery) {
            Button("Confirm new install link") { Task { await refresh(create: false, restart: true, abandonCommit: true) } }
        } message: {
            Text("The original Desktop may already have created the Bot.")
        }
        .task(id: scenePhase) { handoff.save(); if scenePhase == .active, handoff.intentID != nil { await refresh(create: false) } }
    }
    private func refresh(create: Bool, restart: Bool = false, abandonCommit: Bool = false) async {
        guard !busy else { return }
        busy = true; defer { busy = false }
        do { handoff = try await handoff.resolve(botAPIURL: botAPIURL, create: create, restart: restart, abandonCommit: abandonCommit); error = nil }
        catch { self.error = error.localizedDescription }
    }
}
