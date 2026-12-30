import SwiftUI
import UniformTypeIdentifiers

struct ProviderBulkImportPage: View {
    let layer: DesktopSettingsLayer
    var initialInput: String? = nil
    @State private var repository = DesktopSettingsRepository.shared
    @State private var accounts = ProviderAccountRepository.shared
    @Environment(\.dismiss) private var dismiss
    @State private var input = ""
    @State private var rejectedInput: String?
    @State private var document: ProviderImportDocument?
    @State private var showingFile = false
    @State private var importing = false
    @State private var importTask: Task<Void, Never>?
    @State private var errorMessage: String?
    @State private var status: String?
    @State private var reviewedProviders = ""
    @State private var accountBindings: [UUID: String] = [:]
    @State private var reloadingBindings = false
    @State private var acceptedReloadGeneration: Int?
    private var own: [String: Any] { repository.ownValue(key: "providers", layer: layer) as? [String: Any] ?? [:] }
    private var writable: Bool { repository.canEdit(key: "providers", layer: layer) && !importing }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("settings_parity_import_intro")
                        .font(.footnote).foregroundStyle(.secondary)
                    LabeledContent(String(localized: "settings_layer_label"), value: layer.title)
                    if let errorMessage { Text(errorMessage).foregroundStyle(.red) }
                    if let status { Text(status).foregroundStyle(.secondary) }
                    if let document {
                        ForEach(document.errors, id: \.self) { Text($0).foregroundStyle(.red) }
                        ForEach(Array(document.warnings.enumerated()), id: \.offset) { _, warning in Text(warning).font(.caption).foregroundStyle(.secondary) }
                        ForEach(document.entries) { entry in
                            reviewRow(entry)
                        }
                        Button("settings_parity_import_apply") { startImport() }
                            .disabled(!writable || !document.errors.isEmpty || !document.entries.contains(where: \.selected))
                        Button("settings_parity_import_edit_source") { input = rejectedInput ?? ""; rejectedInput = nil; self.document = nil; status = nil; errorMessage = nil }
                            .disabled(importing)
                    } else {
                        TextEditor(text: $input).font(.system(.body, design: .monospaced)).frame(minHeight: 230)
                            .autocorrectionDisabled().textInputAutocapitalization(.never)
                            .accessibilityLabel(String(localized: "settings_parity_import_json"))
                        HStack {
                            PasteButton(payloadType: String.self) { values in
                                guard let value = values.first else { return }
                                if value.utf8.count > ProviderBulkImport.maximumBytes { errorMessage = String(localized: "settings_parity_import_too_large") }
                                else { input = value }
                            }
                            Button("settings_parity_import_choose_file") { showingFile = true }
                            Button("settings_parity_import_preview") { preview() }.disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }.disabled(importing)
                    }
                    if importing { ProgressView(String(localized: "settings_wait_engine_confirmation")) }
                }.padding()
            }
            .navigationTitle("settings_parity_import_providers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SettingsDismissAction(id: "provider.import.cancel", enabled: !importing) { dismiss() }
            }
            .interactiveDismissDisabled(importing)
            .fileImporter(isPresented: $showingFile, allowedContentTypes: [.json, .plainText], allowsMultipleSelection: false) { result in
                loadFile(result)
            }
        }
        .onChange(of: repository.sourceGeneration) { _, generation in
            guard !reloadingBindings, generation != acceptedReloadGeneration else { return }
            importTask?.cancel(); input = ""; rejectedInput = nil; document = nil; importing = false
            errorMessage = String(localized: "settings_parity_import_source_changed")
        }
        .onDisappear { importTask?.cancel(); input = ""; rejectedInput = nil; document = nil }
        .task {
            await accounts.refresh()
            if let initialInput { input = initialInput; preview() }
        }
    }

    private func reviewRow(_ entry: ProviderImportEntry) -> some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 10) {
                Toggle(isOn: Binding(get: { current(entry.id)?.selected ?? false }, set: { value in mutate(entry.id) { $0.selected = value } })) {
                    Text(entry.name)
                }
                if own[entry.name] != nil { Text("settings_parity_import_conflict").font(.caption).foregroundStyle(.orange) }
                TextField(String(localized: "settings_credential_profile_id"), text: string(entry.id, field: "name"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Picker(String(localized: "settings_provider_protocol"), selection: string(entry.id, field: "type")) {
                    Text(String(localized: "settings_provider_choose_protocol")).tag("")
                    ForEach(ProviderBulkImport.supportedTypes, id: \.self) { Text($0).tag($0) }
                }
                TextField(String(localized: "settings_parity_base_url"), text: string(entry.id, field: "baseUrl")).textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField(String(localized: "settings_parity_api_key_env"), text: string(entry.id, field: "apiKeyEnv")).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField(String(localized: "settings_provider_api_key"), text: string(entry.id, field: "credential")).textInputAutocapitalization(.never).autocorrectionDisabled()
                if bindingIDs(entry).count > 1 {
                    Picker("provider_account_scope_connection", selection: Binding(
                        get: { accountBindings[entry.id] ?? bindingIDs(entry)[0] },
                        set: { accountBindings[entry.id] = $0 }
                    )) {
                        ForEach(bindingIDs(entry), id: \.self) { Text($0).tag($0) }
                    }
                }
                if entry.credential?.isEmpty == false { Text("settings_parity_import_secret_detected").font(.caption).foregroundStyle(.secondary) }
                if let issue = ProviderBulkImport.validate(entry) { Text(issue).font(.caption).foregroundStyle(.red) }
                ForEach(Array(entry.warnings.enumerated()), id: \.offset) { _, warning in Text(warning).font(.caption).foregroundStyle(.secondary) }
                DisclosureGroup(String(localized: "settings_provider_sanitized")) {
                    Text(DesktopSettingsRepository.json(entry.draft)).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                }
            }.textFieldStyle(.roundedBorder).disabled(importing)
        }
    }

    private func bindingIDs(_ entry: ProviderImportEntry) -> [String] {
        let connections = entry.draft["connections"] as? [[String: Any]] ?? []
        let ids = connections.compactMap { ($0["id"] as? String).map { "\(entry.name):\($0)" } }
        return ids.isEmpty ? [entry.name] : ids
    }

    private func current(_ id: UUID) -> ProviderImportEntry? { document?.entries.first { $0.id == id } }
    private func mutate(_ id: UUID, _ action: (inout ProviderImportEntry) -> Void) {
        guard let index = document?.entries.firstIndex(where: { $0.id == id }) else { return }
        action(&document!.entries[index])
    }
    private func string(_ id: UUID, field: String) -> Binding<String> {
        Binding(get: {
            guard let entry = current(id) else { return "" }
            if field == "name" { return entry.name }
            if field == "credential" { return entry.credential ?? "" }
            return entry.draft[field] as? String ?? ""
        }, set: { value in
            mutate(id) { entry in
                if field == "name" { entry.name = value; if own[value] != nil { entry.selected = false } }
                else if field == "credential" { entry.credential = value.isEmpty ? nil : value }
                else { entry.draft[field] = value.isEmpty ? nil : value }
            }
        })
    }
    private func preview() {
        let parsed = ProviderBulkImport.parse(input, existing: own)
        rejectedInput = !parsed.errors.isEmpty || parsed.entries.contains { ProviderBulkImport.validate($0) != nil } ? input : nil
        document = parsed
        accountBindings = [:]
        input = ""
        reviewedProviders = DesktopSettingsRepository.json(own)
        errorMessage = nil; status = nil
        Task { await accounts.refresh() }
    }
    private func loadFile(_ result: Result<[URL], Error>) {
        do {
            guard let url = try result.get().first else { return }
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard size <= ProviderBulkImport.maximumBytes else { throw ProviderBulkImport.ImportError(String(localized: "settings_parity_import_too_large")) }
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            let data = try handle.read(upToCount: ProviderBulkImport.maximumBytes + 1) ?? Data()
            guard data.count <= ProviderBulkImport.maximumBytes, let text = String(data: data, encoding: .utf8) else { throw ProviderBulkImport.ImportError(String(localized: "settings_parity_import_file_failed")) }
            input = text; preview()
        } catch { errorMessage = String(localized: "settings_parity_import_file_failed") }
    }
    private func startImport() {
        guard let document, writable else { return }
        let generation = repository.sourceGeneration
        let accountScope = accounts.snapshot.storeScope
        let reviewed = reviewedProviders
        let entries = document.entries
        let original = own
        importing = true; errorMessage = nil; status = nil; rejectedInput = nil
        importTask = Task { @MainActor in
            var savedCredentials = false
            do {
                let merged = try ProviderBulkImport.merge(entries, into: original)
                try validateScope(generation: generation, reviewed: reviewed)
                await repository.save(key: "providers", json: DesktopSettingsRepository.json(merged), layer: layer)
                try await repository.waitForConfirmation(generation: generation)
                if entries.contains(where: { $0.selected && $0.credential?.isEmpty == false }) {
                    reloadingBindings = true
                    do {
                        try await ProviderRepository.shared.reloadAccountBindings()
                        acceptedReloadGeneration = repository.sourceGeneration
                        reloadingBindings = false
                    } catch {
                        reloadingBindings = false
                        throw error
                    }
                    await accounts.refresh()
                    for entry in entries where entry.selected {
                        try Task.checkCancellation()
                        guard !accountScope.isEmpty, accounts.snapshot.storeScope == accountScope else {
                            throw ProviderBulkImport.ImportError("The execution Host changed during import.")
                        }
                        guard let secret = entry.credential, !secret.isEmpty else { continue }
                        let provider = entry.name == "openai-chatgpt" ? "openai" : entry.name
                        let binding = accountBindings[entry.id] ?? bindingIDs(entry)[0]
                        let accepted = await accounts.perform(.init(action: "add", providerId: provider,
                            accountId: UUID().uuidString.lowercased(), displayName: entry.name,
                            executionBindingId: binding, authKind: "api_key"), credential: secret)
                        guard accepted else { throw ProviderBulkImport.ImportError(accounts.errorMessage ?? "Account import failed.") }
                        savedCredentials = true
                    }
                }
                status = String(localized: "settings_provider_import_saved")
                self.document = nil
            } catch {
                errorMessage = error.localizedDescription + (savedCredentials ? " " + String(localized: "settings_provider_import_partial_credentials") : "")
                // Keep only sanitized configuration after any attempted write.
                if var pending = self.document {
                    for i in pending.entries.indices { pending.entries[i].credential = nil }
                    self.document = pending
                }
            }
            importing = false
        }
    }
    private func validateScope(generation: Int, reviewed: String) throws {
        try Task.checkCancellation()
        guard generation == repository.sourceGeneration, DesktopSettingsRepository.json(own) == reviewed else {
            throw ProviderBulkImport.ImportError(String(localized: "settings_parity_import_layer_changed"))
        }
    }
}
