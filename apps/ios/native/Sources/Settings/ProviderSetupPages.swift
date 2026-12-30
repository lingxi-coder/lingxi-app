import SwiftUI

/// "Add model": pick a service, enter its key, done.
struct ProviderAddSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var repository = ProviderRepository.shared
    @State private var path: [String] = []
    @State private var query = ""

    private var presets: [ProviderPreset] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return query.isEmpty ? repository.catalogPresets : repository.catalogPresets.filter {
            $0.name.localizedStandardContains(query) || $0.sub.localizedStandardContains(query)
        }
    }

    var body: some View {
        let configured = Set(repository.profiles.map(\.profile.presetID))
        NavigationStack(path: $path) {
            List {
                Section {
                    ForEach(presets.filter { $0.id != "custom" }) { row($0, added: configured.contains($0.id)) }
                }
                // A custom endpoint needs more fields, so it stays apart from the presets.
                Section {
                    ForEach(presets.filter { $0.id == "custom" }) { row($0, added: false) }
                }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("provider_setup_search"))
            .overlay {
                if presets.isEmpty { ContentUnavailableView.search(text: query) }
            }
            .navigationTitle(String(localized: "settings_parity_add_model"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SettingsDismissAction(id: "provider.cancel") { dismiss() }
            }
            .navigationDestination(for: String.self) { presetID in
                ProviderSetupForm(setup: ProviderSetup(presetID: presetID)) { dismiss() }
            }
        }
        .task { await repository.refreshCatalog() }
    }

    private func row(_ preset: ProviderPreset, added: Bool) -> some View {
        Button { path.append(preset.id) } label: {
            HStack(spacing: 12) {
                ProviderTile(preset: preset, name: preset.name)
                Text(preset.name).foregroundStyle(Color.primary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if added {
                    Text("provider_setup_added").font(.subheadline).foregroundStyle(Color.secondary)
                }
                Image(systemName: "chevron.forward")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Color(uiColor: .tertiaryLabel))
                    .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("provider.preset.\(preset.id)")
    }
}

struct ProviderSetupForm: View {
    @Environment(\.theme) private var theme
    @State private var setup: ProviderSetup
    @State private var key = ""
    @State private var repository = ProviderRepository.shared
    @State private var accounts = ProviderAccountRepository.shared
    @FocusState private var focused: Bool
    let onDone: () -> Void

    init(setup: ProviderSetup, onDone: @escaping () -> Void) {
        _setup = State(initialValue: setup)
        self.onDone = onDone
    }

    private var preset: ProviderPreset { repository.preset(for: setup.presetID) }

    var body: some View {
        Form {
            Section {
                VStack(spacing: 10) {
                    ProviderBrandMark(providerID: preset.id, name: preset.name, size: 64, tint: preset.color)
                        .background(preset.color.opacity(0.10), in: .rect(cornerRadius: 16))
                    Text(preset.name).font(.title2.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                }
                .frame(maxWidth: .infinity)
            }
            .listRowBackground(Color.clear)
            if setup.isCustom { endpointSection }
            if !setup.usesOAuth { keySection }
            if !setup.isCustom, !setup.extendsExisting { modelSection }
            // Part of the form, so the keyboard can never push it over another row.
            Section { submitButton }
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
        }
        .formStyle(.grouped)
        .listSectionSpacing(.compact)
        .contentMargins(.top, 0, for: .scrollContent)
        .scrollDismissesKeyboard(.interactively)
        .disabled(setup.working)
        .navigationTitle(setup.isCustom ? preset.name : "")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(setup.working)
        .interactiveDismissDisabled(setup.working || !key.isEmpty)
        .alert("settings_provider_status_failed", isPresented: Binding(
            get: { setup.error != nil }, set: { if !$0 { setup.error = nil } }
        ), presenting: setup.error) { _ in
            Button("common_ok", role: .cancel) {}
        } message: { Text($0) }
        .sheet(isPresented: Binding(
            get: { setup.working && accounts.deviceFlow != nil },
            set: { if !$0 { accounts.cancelDeviceOAuth() } }
        )) {
            NavigationStack { ProviderDeviceCodePage() }
        }
        .onAppear { focused = !setup.isCustom && !setup.usesOAuth }
        .onDisappear { if !setup.working { key = "" } }
    }

    private var endpointSection: some View {
        Section {
            field("settings_api_url", text: $setup.draft.profile.baseURL, prompt: "https://api.example.com/v1", id: "url")
                .keyboardType(.URL)
            field("settings_provider_model_id", text: $setup.draft.profile.modelID, prompt: "model-name", id: "model-id")
        } footer: {
            Text("settings_provider_preset_custom_sub")
        }
    }

    private func field(_ label: LocalizedStringKey, text: Binding<String>, prompt: String, id: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.footnote).foregroundStyle(Color.secondary).accessibilityHidden(true)
            TextField(text: text, prompt: Text(verbatim: prompt)) { Text(label) }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("provider.setup.\(id)")
        }
    }

    private var keySection: some View {
        Section {
            HStack(spacing: 8) {
                SecureField("settings_provider_api_key", text: $key)
                    .focused($focused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit(submit)
                    .accessibilityIdentifier("provider.setup.api-key")
                if key.isEmpty {
                    // The system button reads the clipboard without a permission prompt.
                    PasteButton(payloadType: String.self) { values in
                        if let value = values.first { key = value.trimmingCharacters(in: .whitespacesAndNewlines) }
                    }
                    .labelStyle(.titleOnly)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                }
            }
            if let url = providerCredentialManagementURL(repository.logicalProviderID(for: setup.draft.profile)) {
                Link("provider_account_manage_api_key", destination: url)
                    .accessibilityIdentifier("provider.setup.get-key")
            }
        } footer: {
            if setup.extendsExisting { Text("provider_setup_existing") }
        }
    }

    private var modelSection: some View {
        Section {
            NavigationLink {
                ProviderSetupModelPage(draft: $setup.draft)
            } label: {
                LabeledContent("settings_provider_default_model") {
                    Text(setup.draft.profile.modelID.isEmpty
                         ? String(localized: "settings_provider_unconfigured")
                         : ModelDisplay.modelName(for: setup.draft.profile.modelID))
                }
            }
            .accessibilityIdentifier("provider.setup.model")
        }
    }

    private var submitButton: some View {
        Button(action: submit) {
            HStack(spacing: 8) {
                if setup.working { ProgressView() }
                Text(setup.working ? "provider_setup_adding"
                     : setup.usesOAuth ? "provider_setup_sign_in" : "workspace_confirm_add")
                    .fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .tint(theme.accent)
        .disabled(!setup.canSubmit(key: key))
        .accessibilityIdentifier("provider.setup.submit")
    }

    private func submit() {
        guard setup.canSubmit(key: key) else { return }
        focused = false
        Task {
            guard await setup.submit(key: key) else { return }
            key = ""
            onDone()
        }
    }
}

/// Choose one model. An id missing from the catalog can be typed into the search field.
private struct ProviderSetupModelPage: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.theme) private var theme
    @State private var repository = ProviderRepository.shared
    @State private var query = ""
    @Binding var draft: ProviderEditorDraft

    var body: some View {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let catalog = repository.editorModelCatalog(for: draft.profile, runtimeModelReferences: [])
        let (models, details): ([String], [String: ModelRuntimeDetails]) =
            if case .ready(let models, let details) = catalog { (models, details) } else { ([], [:]) }
        let matches = needle.isEmpty ? models : models.filter {
            $0.localizedStandardContains(needle)
                || (details[$0]?.preferredDisplayName?.localizedStandardContains(needle) ?? false)
        }
        List {
            ForEach(matches, id: \.self) { model in
                row(details[model]?.preferredDisplayName ?? ModelDisplay.modelName(for: model), model: model)
            }
            if !needle.isEmpty, !models.contains(needle) {
                Section("settings_provider_custom_model_id") { row(needle, model: needle) }
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if case .loading = catalog { ProgressView() }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("composer_search_models_placeholder"))
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .navigationTitle("settings_provider_default_model")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ title: String, model: String) -> some View {
        Button {
            draft.profile.modelID = model
            dismiss()
        } label: {
            HStack {
                Text(title).foregroundStyle(Color.primary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if draft.profile.modelID == model {
                    Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(theme.accent)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(draft.profile.modelID == model ? [.isSelected] : [])
        .accessibilityIdentifier("provider.setup.model.\(model)")
    }
}
