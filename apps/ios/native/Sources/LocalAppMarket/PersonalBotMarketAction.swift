import Foundation
import FirebaseAuth
import SwiftUI
import UniformTypeIdentifiers

private struct BotMarketExportDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.zip] }
    let bytes: Data
    init(bytes: Data) { self.bytes = bytes }
    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw MarketFailure("INVALID_ZIP") }
        bytes = data
    }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: bytes)
    }
}

struct PersonalBotMarketAction: View {
    let bot: PersonalBotRow
    @State private var presenting = false

    var body: some View {
        Button { presenting = true } label: {
            Label("local_bot_market_publish", systemImage: "shippingbox")
        }
        .accessibilityIdentifier("bots.local.market")
        .sheet(isPresented: $presenting) {
            CommunityTerms(onDecline: { presenting = false }) {
                PersonalBotMarketSheet(bot: bot)
            }
        }
    }
}

private struct PersonalBotMarketSheet: View {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(ProjectStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var expected: ProjectRecord
    @State private var draft: PersonalBotMarketDraft
    @State private var preview: PersonalBotMarketPackage?
    @State private var listingChange: PersonalBotListingChange?
    @State private var author: String?
    @State private var confirmed = false
    @State private var busy = false
    @State private var exporting = false
    @State private var status: PersonalBotMarketVersion?
    @State private var notice: String?

    init(bot: PersonalBotRow) {
        _expected = State(initialValue: bot.project.record)
        _draft = State(initialValue: .init(name: bot.project.record.name, summary: bot.profile.description,
                                           persona: bot.profile.persona))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section { Text("local_bot_market_intro").font(.subheadline).foregroundStyle(.secondary) }
                if let preview {
                    review(preview)
                } else {
                    fields
                }
                if let url = LocalApps.market.managementURL {
                    Link("local_bot_market_manage", destination: url)
                }
            }
            .disabled(busy)
            .navigationTitle("local_bot_market_publish")
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom) {
                if let notice {
                    Text(notice).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
                        .padding().background(.regularMaterial)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_close") { dismiss() }.disabled(busy)
                }
                if busy { ToolbarItem(placement: .confirmationAction) { ProgressView() } }
            }
        }
        .interactiveDismissDisabled(busy)
        .onChange(of: FirebaseAccount.shared.user?.uid) { _, owner in
            if author != owner { listingChange = nil }
        }
        .alert("local_bot_market_update_listing", isPresented: Binding(
            get: { listingChange != nil }, set: { if !$0 { listingChange = nil } }
        ), presenting: listingChange) { change in
            Button("local_bot_market_update_listing") {
                guard let preview else { return }
                perform { try await submit(preview, approved: change) }
            }
            Button("common_cancel", role: .cancel) {}
        } message: { change in
            Text(verbatim: [
                String(localized: "local_bot_market_update_notice"),
                change.name == change.newName ? nil : "\(change.name) → \(change.newName)",
                change.summary == change.newSummary ? nil : "\(change.summary) → \(change.newSummary)"
            ].compactMap { $0 }.joined(separator: "\n\n"))
        }
        .fileExporter(isPresented: $exporting, document: preview.map { BotMarketExportDocument(bytes: $0.bytes) },
                      contentType: .zip, defaultFilename: "bot-\(draft.version).zip") { result in
            switch result {
            case .success: notice = String(localized: "local_bot_market_exported")
            case .failure: notice = String(localized: "local_bot_market_failed")
            }
        }
    }

    @ViewBuilder private var fields: some View {
        Section {
            TextField("local_bot_market_name", text: $draft.name)
            TextField("local_bot_market_summary", text: $draft.summary, axis: .vertical).lineLimit(2...5)
        }
        Section("local_bot_market_persona") {
            TextField("local_bot_market_persona", text: $draft.persona, axis: .vertical).lineLimit(4...12)
        }
        Section {
            LabeledContent("local_bot_market_version") {
                TextField("local_bot_market_version", text: $draft.version)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().multilineTextAlignment(.trailing)
            }
            TextField("local_bot_market_license", text: $draft.license)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            TextField("local_bot_market_license_text", text: $draft.licenseText, axis: .vertical).lineLimit(4...12)
        }
        Button("local_bot_market_preview") {
            perform {
                let input = draft
                let owner = BotMarketHandoff.currentUser?.uid
                let package = try await Task.detached(priority: .userInitiated) { try PersonalBotMarketPackage(input) }.value
                try checkOwner(owner)
                author = owner
                confirmed = false
                preview = package
            }
        }
        .accessibilityIdentifier("bots.local.market.preview")
    }

    @ViewBuilder private func review(_ package: PersonalBotMarketPackage) -> some View {
        let listing = package.draft
        Section("local_bot_market_preview") {
            LabeledContent("local_bot_market_name", value: listing.name)
            LabeledContent("local_bot_market_summary", value: listing.summary)
            LabeledContent("local_bot_market_version", value: listing.version)
            LabeledContent("local_bot_market_license", value: listing.license)
            publicFile("persona.md", listing.persona)
            publicFile("LICENSE", listing.licenseText)
            DisclosureGroup("lingxi-bot.json") {
                Text(verbatim: String(decoding: package.manifest, as: UTF8.self))
                    .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
            }
            Text(verbatim: "SHA-256  " + package.sha256).font(.caption.monospaced()).textSelection(.enabled)
        }
        if let status {
            Section {
                LabeledContent("local_bot_market_listing", value: status.appId)
                LabeledContent("local_bot_market_release", value: status.id)
                LabeledContent("local_bot_market_status", value: status.status)
                if let error = status.error { Text(error.code).foregroundStyle(.red) }
                Button("local_bot_market_refresh") {
                    perform {
                        let (api, owner) = try publisherContext()
                        let next: PersonalBotMarketVersion = try await api.authenticatedValue(
                            "versions/\(status.id)", bearer: token(owner))
                        try checkOwner(owner)
                        try next.validate(listing: status.appId, version: status.id, package: package)
                        self.status = next
                    }
                }
            }
        } else {
            Section {
                Toggle("local_bot_market_confirm", isOn: $confirmed)
                if author == nil {
                    Text("local_bot_market_signin").foregroundStyle(.secondary)
                    Button("remote_sign_in") {
                        dismiss()
                        navigation.showSettings(.account, origin: .bots)
                    }
                }
                Button("local_bot_market_submit") { perform { try await submit(package) } }
                    .disabled(!confirmed || author == nil)
                    .accessibilityIdentifier("bots.local.market.submit")
            }
        }
        Section {
            Button("local_bot_market_export") {
                do { try checkOwner(author); exporting = true }
                catch { notice = error.localizedDescription }
            }
            .disabled(!confirmed)
            Button("remote_back") {
                self.preview = nil
                confirmed = false
                status = nil
                notice = nil
            }
        }
    }

    private func publicFile(_ path: String, _ content: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(path).font(.caption.monospaced()).foregroundStyle(.secondary)
            Text(verbatim: content).textSelection(.enabled)
        }
    }

    private func checkOwner(_ owner: String?) throws {
        try Task.checkCancellation()
        guard owner == BotMarketHandoff.currentUser?.uid,
              let current = store.projects.first(where: { $0.id == expected.id })?.record,
              current.personalBot == expected.personalBot, current.name == expected.name, current.personalBot != nil else {
            throw MarketFailure("ACCOUNT_CHANGED", String(localized: "local_bot_market_changed"))
        }
    }

    private func publisherContext() throws -> (MarketAPI, String) {
        try checkOwner(author)
        guard let author, SafetyConsent.shared.termsAccepted,
              let base = LocalApps.market.botAPIURL, BotMarketHandoff.validatedAPIRoot(base.absoluteString) == base
        else { throw MarketFailure("MARKET_NOT_CONFIGURED") }
        return (try MarketAPI(baseURL: base, followsRedirects: false), author)
    }

    private func token(_ owner: String) async throws -> String {
        try checkOwner(owner)
        guard let user = BotMarketHandoff.currentUser, user.uid == owner, SafetyConsent.shared.termsAccepted
        else { throw MarketFailure("SIGN_IN_REQUIRED", String(localized: "local_bot_market_signin")) }
        let token = try await user.getIDToken()
        try checkOwner(owner)
        return token
    }

    private func submit(_ package: PersonalBotMarketPackage, approved: PersonalBotListingChange? = nil) async throws {
        guard confirmed else { return }
        let (api, owner) = try publisherContext()
        let directory = URL(fileURLWithPath: MobileUserStorage.directories().configHome, isDirectory: true)
            .appendingPathComponent("bot-market-publishing", isDirectory: true)
        let receipts = try await LocalAppPublicationReceipts.open(directory: directory)
        let publisher = PersonalBotMarketPublisher(api: api, receipts: receipts, owner: owner, botID: expected.id)
        let response = try await publisher.submit(package, approved: approved) { try await token(owner) }
        try checkOwner(owner)
        status = response
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        notice = nil
        Task {
            defer { busy = false }
            do { try await action() }
            catch let change as PersonalBotListingChange {
                guard (try? checkOwner(author)) != nil, SafetyConsent.shared.termsAccepted else {
                    notice = String(localized: "local_bot_market_changed")
                    return
                }
                listingChange = change
            }
            catch let failure as MarketFailure {
                switch failure.code {
                case "REVISION_CONFLICT": notice = String(localized: "local_bot_market_listing_conflict")
                case "ACCOUNT_CHANGED", "SIGN_IN_REQUIRED", "INVALID_BOT_METADATA", "SECRET_MATERIAL_FORBIDDEN":
                    notice = failure.message
                default: notice = String(localized: "local_bot_market_failed") + " (\(failure.code))"
                }
            } catch { notice = String(localized: "local_bot_market_failed") }
        }
    }
}
