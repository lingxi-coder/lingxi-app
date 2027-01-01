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

private struct PublicBotSkillEditor: View {
    @Environment(\.dismiss) private var dismiss
    @Binding private var skills: [PersonalBotMarketDraftSkill]
    private let originalName: String?
    @State private var skill: PersonalBotMarketDraftSkill
    @State private var saving = false
    @State private var issue: String?

    init(skills: Binding<[PersonalBotMarketDraftSkill]>, original: PersonalBotMarketDraftSkill? = nil) {
        _skills = skills
        originalName = original?.name
        _skill = State(initialValue: original ?? .init(name: "", text: ""))
    }

    var body: some View {
        Form {
            Section {
                TextField("local_bot_market_skill_name", text: $skill.name)
                    .accessibilityIdentifier("bots.local.market.skill.name")
            }
            Section {
                TextEditor(text: $skill.text)
                    .font(.body.monospaced())
                    .frame(minHeight: 240)
                    .accessibilityLabel("local_bot_market_skill_text")
                    .accessibilityIdentifier("bots.local.market.skill.text")
            } header: {
                Text("local_bot_market_skill_text")
            } footer: {
                Text("local_bot_market_skill_hint")
            }
            if let issue { Text(issue).foregroundStyle(.red) }
            if let originalName {
                Button("common_delete", role: .destructive) {
                    skills.removeAll { $0.name == originalName }
                    dismiss()
                }
            }
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .disabled(saving)
        .navigationTitle(originalName ?? String(localized: "local_bot_market_add_skill"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                if saving {
                    ProgressView()
                } else {
                    Button("common_save") { saving = true }
                        .disabled(skill.name.allSatisfy(\.isWhitespace) || skill.text.allSatisfy(\.isWhitespace))
                        .accessibilityIdentifier("bots.local.market.skill.save")
                }
            }
        }
        .task(id: saving) {
            if saving { await save() }
        }
    }

    private func save() async {
        defer { saving = false }
        do {
            let input = skill
            let value = try await Task.detached(priority: .userInitiated) { try input.validated() }.value
            guard !Task.isCancelled else { return }
            let key = value.name.lowercased()
            guard !skills.contains(where: { $0.name != originalName && $0.name.lowercased() == key }) else {
                issue = String(localized: "local_bot_market_invalid_extras")
                return
            }
            if let originalName {
                guard let index = skills.firstIndex(where: { $0.name == originalName }) else { return }
                skills[index] = value
            } else {
                skills.append(value)
            }
            dismiss()
        } catch let failure as MarketFailure {
            issue = failure.message
        } catch {
            issue = String(localized: "local_bot_market_invalid_extras")
        }
    }
}

private struct PersonalBotMarketSheet: View {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(ProjectStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var expected: ProjectRecord
    @State private var draft: PersonalBotMarketDraft
    @State private var resourceIDs = ""
    @State private var exampleLines = ""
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
        optionalFields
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
                var input = draft
                input.resources = publicLines(resourceIDs)
                input.examples = publicLines(exampleLines)
                let owner = BotMarketHandoff.currentUser?.uid
                let package = try await Task.detached(priority: .userInitiated) { [input] in
                    try PersonalBotMarketPackage(input)
                }.value
                try checkOwner(owner)
                author = owner
                confirmed = false
                preview = package
            }
        }
        .accessibilityIdentifier("bots.local.market.preview")
    }

    private var optionalFields: some View {
        Section("local_bot_market_optional") {
            DisclosureGroup {
                ForEach(draft.skills, id: \.name) { skill in
                    NavigationLink {
                        PublicBotSkillEditor(skills: $draft.skills, original: skill)
                    } label: {
                        Text(verbatim: skill.name)
                    }
                }
                NavigationLink {
                    PublicBotSkillEditor(skills: $draft.skills)
                } label: {
                    Label("local_bot_market_add_skill", systemImage: "plus")
                }
                .disabled(draft.skills.count >= PersonalBotMarketDraft.maxSkills)
                .accessibilityIdentifier("bots.local.market.addSkill")
            } label: {
                LabeledContent("local_bot_market_skills", value: draft.skills.count.formatted())
            }
            DisclosureGroup("local_bot_market_resources") {
                TextField("local_bot_market_resource_ids", text: $resourceIDs, axis: .vertical)
                    .lineLimit(3...10).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("bots.local.market.resources")
                Text("local_bot_market_resource_ids_hint").font(.footnote).foregroundStyle(.secondary)
            }
            DisclosureGroup("local_bot_market_examples") {
                TextField("local_bot_market_example_lines", text: $exampleLines, axis: .vertical)
                    .lineLimit(3...10).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("bots.local.market.examples")
            }
        }
    }

    private func publicLines(_ text: String) -> [String] {
        text.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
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
        reviewExtras(listing)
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
                    .accessibilityIdentifier("bots.local.market.confirm")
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
                guard confirmed else { return }
                do { try checkOwner(author); exporting = true }
                catch { notice = error.localizedDescription }
            }
            .disabled(!confirmed)
            .accessibilityIdentifier("bots.local.market.export")
            Button("remote_back") {
                self.preview = nil
                confirmed = false
                listingChange = nil
                status = nil
                notice = nil
            }
        }
    }

    @ViewBuilder private func reviewExtras(_ listing: PersonalBotMarketDraft) -> some View {
        if !listing.skills.isEmpty {
            Section("local_bot_market_skills") {
                ForEach(listing.skills, id: \.name) { skill in
                    NavigationLink {
                        ScrollView {
                            Text(verbatim: skill.text)
                                .font(.body.monospaced()).textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading).padding()
                        }
                        .navigationTitle(Text(verbatim: skill.path))
                        .navigationBarTitleDisplayMode(.inline)
                    } label: {
                        Text(verbatim: skill.path)
                    }
                }
            }
        }
        if !listing.resources.isEmpty {
            Section("local_bot_market_resources") {
                ForEach(listing.resources, id: \.self) { id in
                    LabeledContent {
                        Text("local_bot_market_required")
                    } label: {
                        Text(verbatim: id).textSelection(.enabled)
                    }
                }
            }
        }
        if !listing.examples.isEmpty {
            Section("local_bot_market_examples") {
                ForEach(listing.examples.indices, id: \.self) { index in
                    Text(verbatim: listing.examples[index]).textSelection(.enabled)
                }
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
                case "INVALID_BOT_EXTRAS": notice = String(localized: "local_bot_market_invalid_extras")
                case "ACCOUNT_CHANGED", "SIGN_IN_REQUIRED", "INVALID_BOT_METADATA", "SECRET_MATERIAL_FORBIDDEN":
                    notice = failure.message
                default: notice = String(localized: "local_bot_market_failed") + " (\(failure.code))"
                }
            } catch { notice = String(localized: "local_bot_market_failed") }
        }
    }
}
