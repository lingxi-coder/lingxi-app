import SwiftUI

struct DesktopHooksPage: View {
    private struct Source: Equatable {
        let generation: Int
        let scope: String
        let revision: String
        let json: String
    }

    @State private var repository = DesktopSettingsRepository.shared
    @State private var layer = DesktopSettingsLayer.user
    @State private var draft = "{}"
    @State private var draftSource: Source?
    private var document: [String: Any] { DesktopSettingsRepository.object(repository.documents["hook"] ?? "{}") ?? [:] }
    private var source: Source? {
        let row = document
        guard row["scope"] as? String == layer.rawValue,
              let revision = row["revision_sha256"] as? String,
              let json = row["own_json"] as? String else { return nil }
        return Source(generation: repository.sourceGeneration, scope: layer.rawValue, revision: revision, json: json)
    }
    private var writable: Bool {
        draftSource != nil && draftSource == source && repository.canEdit(key: "hooks", layer: layer)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SettingsConnectionStatus()
            Picker(String(localized: "settings_layer_label"), selection: $layer) {
                ForEach(DesktopSettingsLayer.allCases.filter { $0 != .local }) { Text($0.title).tag($0) }
            }.pickerStyle(.segmented)
            Text(String(localized: "settings_hooks_intro")).font(.footnote)
            TextEditor(text: $draft).font(.system(.body, design: .monospaced)).frame(minHeight: 260)
                .autocorrectionDisabled().textInputAutocapitalization(.never).disabled(!writable)
            HStack {
                Button(String(localized: "settings_reload")) { Task { await load() } }.disabled(!repository.connected)
                Button("settings_parity_validate_hooks") { submit(action: "validate_document") }.disabled(!writable)
            }
            DisclosureGroup("settings_parity_effective_hooks") {
                Text(document["effective_json"] as? String ?? "{}").font(.system(.caption, design: .monospaced)).textSelection(.enabled)
            }
        }
        .toolbar {
            SettingsConfirmAction(id: "settings.hooks.save", label: "settings_parity_save_hooks", enabled: writable) {
                submit(action: "save_document")
            }
        }
        .task(id: "\(layer.rawValue)-\(repository.sourceGeneration)") { await load() }
        // A cached reply can be identical on re-entry. Bind the draft before enabling Save.
        .onChange(of: source, initial: true) { _, next in
            draft = next?.json ?? "{}"
            draftSource = next
        }
    }
    private func load() async { await repository.admin(domain: "hook", action: "get_document", scope: layer.rawValue) }
    private func submit(action: String) {
        guard writable, let snapshot = draftSource else { return }
        guard let value = DesktopSettingsRepository.object(draft) else { repository.errorMessage = String(localized: "settings_hooks_json_required"); return }
        let payload = DesktopSettingsRepository.json(["scope": snapshot.scope, "hooks": value])
        Task {
            guard snapshot == source, writable else { return }
            await repository.admin(domain: "hook", action: action, scope: snapshot.scope, revision: snapshot.revision,
                                   payload: payload, mutation: true)
        }
    }
}

struct DesktopPluginsPage: View {
    let host: SettingsHost
    @State private var repository = DesktopSettingsRepository.shared
    private var catalog: PluginCatalog { repository.pluginCatalog }
    @State private var layer = DesktopSettingsLayer.user
    @State private var marketplaceSource = ""
    @State private var previewPayload: [String: Any]?
    @State private var previewRevision: String?
    @State private var previewSummary: String?
    private var writable: Bool { repository.canEdit(key: "enabledPlugins", layer: layer) }
    private var currentRevision: String? { catalog.revisions[layer.rawValue] }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            SettingsConnectionStatus()
            Button(String(localized: "plugins_refresh_all")) { Task { await load() } }.disabled(!repository.connected)
            SettingsLayerPicker(selection: $layer)
            ForEach(catalog.installed) { row in
                let id = row.id
                GroupBox(row.displayName.isEmpty ? id : row.displayName) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(row.version)
                        PluginSensitiveFields(pluginID: id, schemaJSON: row.configSchemaJSON,
                                              readOnly: !repository.canEdit(key: "pluginConfigs", layer: layer), reconnect: host.onReconnectAfterSecretChange)
                        HStack {
                            Button(String(localized: "settings_provider_enable")) { preview(action: "enable", target: ["plugin": id]) }
                            Button(String(localized: "plugins_action_disable")) { preview(action: "disable", target: ["plugin": id]) }
                            if !row.builtin {
                                Button(String(localized: "plugins_action_update")) { preview(action: "update", target: ["plugin": id]) }
                                Button(String(localized: "plugins_action_uninstall"), role: .destructive) { preview(action: "uninstall", target: ["plugin": id]) }
                            }
                        }.disabled(!writable)
                    }
                }
            }
            ForEach(catalog.marketplaces) { item in
                let name = item.name
                HStack {
                    Label(name, systemImage: "shippingbox")
                    Spacer()
                    Button(String(localized: "plugins_action_update")) { preview(action: "marketplace_update", target: ["name": name]) }
                    Button("settings_parity_remove", role: .destructive) { preview(action: "marketplace_remove", target: ["name": name]) }
                }.disabled(!writable)
            }
            if repository.catalogs["plugin"] != nil && catalog.installed.isEmpty { Text(String(localized: "plugins_installed_empty")).foregroundStyle(.secondary) }
            ForEach(catalog.available) { row in
                let id = row.id
                HStack {
                    Text(id)
                    Spacer()
                    Button(String(localized: "plugins_install_or_update")) { preview(action: row.installed ? "update" : "install", target: ["plugin": id]) }.disabled(!writable)
                }
            }
            TextField("settings_parity_marketplace_source", text: $marketplaceSource).textFieldStyle(.roundedBorder)
            Button("settings_parity_preview_marketplace") { preview(action: "marketplace_add", target: ["source": marketplaceSource]) }
                .disabled(!writable || marketplaceSource.isEmpty)
            if let previewSummary {
                GroupBox(String(localized: "plugins_review_operation")) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(previewSummary).textSelection(.enabled)
                        Button("settings_parity_confirm_apply") { applyPreview() }.disabled(!writable || previewPayload == nil)
                        Button("common_cancel") { self.previewSummary = nil; previewPayload = nil }
                    }
                }
            }
            DisclosureGroup(String(localized: "plugins_advanced")) { ForEach(["enabledPlugins", "pluginConfigs", "extraKnownMarketplaces"], id: \.self) { PluginConfigurationEditor(key: $0, layer: layer) } }
        }.task(id: repository.sourceGeneration) { await load() }
        .onChange(of: repository.documents["plugin"]) { _, json in
            guard let json, let doc = DesktopSettingsRepository.object(json),
                  let payload = previewPayload, doc["action"] as? String == payload["action"] as? String else { return }
            previewSummary = doc["summary"] as? String
        }
        .onChange(of: layer) { _, _ in previewPayload = nil; previewSummary = nil }
        .onChange(of: repository.sourceGeneration) { _, _ in previewPayload = nil; previewSummary = nil }
    }
    private func load() async { await repository.admin(domain: "plugin", action: "get_catalog") }
    private func preview(action: String, target: [String: String]) {
        guard let currentRevision else { repository.errorMessage = String(localized: "plugins_catalog_refresh_first"); return }
        var payload: [String: Any] = target
        payload["action"] = action; payload["scope"] = layer.rawValue
        previewPayload = payload; previewRevision = currentRevision; previewSummary = nil
        Task { await repository.admin(domain: "plugin", action: "preview_operation", scope: layer.rawValue, revision: currentRevision,
                                      payload: DesktopSettingsRepository.json(payload), mutation: true) }
    }
    private func applyPreview() {
        guard var payload = previewPayload, let previewRevision, previewSummary != nil else { return }
        payload["confirmed"] = true
        previewPayload = nil; previewSummary = nil
        Task { await repository.admin(domain: "plugin", action: "apply_operation", scope: layer.rawValue, revision: previewRevision,
                                      payload: DesktopSettingsRepository.json(payload), mutation: true) }
    }
}

private struct PluginConfigurationEditor: View {
    let key: String
    let layer: DesktopSettingsLayer
    @State private var repository = DesktopSettingsRepository.shared
    @State private var draft = "{}"
    @State private var original = "{}"
    @State private var expectedRevision: String?
    private var currentRevision: String? {
        repository.pluginCatalog.revisions[layer.rawValue]
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(key).font(.headline)
            TextEditor(text: $draft).font(.system(.body, design: .monospaced)).frame(minHeight: 150)
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .disabled(!repository.canEdit(key: key, layer: layer))
            if expectedRevision != currentRevision && draft != original {
                Text("settings_parity_external_change").font(.caption).foregroundStyle(.orange)
            }
            HStack {
                Button("settings_save") { save() }
                    .disabled(!repository.canEdit(key: key, layer: layer) || expectedRevision == nil || draft == original)
                Button("settings_parity_discard_draft") { reload() }
            }
        }.onAppear { reload() }
        .onChange(of: layer) { _, _ in reload() }
        .onChange(of: repository.sourceGeneration) { _, _ in reload() }
        .onChange(of: currentRevision) { _, _ in if draft == original { reload() } }
    }
    private func reload() {
        draft = DesktopSettingsRepository.json(repository.ownValue(key: key, layer: layer) ?? [:])
        original = draft
        expectedRevision = currentRevision
    }
    private func save() {
        guard let expectedRevision, let value = DesktopSettingsRepository.object(draft) else {
            repository.errorMessage = String(localized: "plugins_configuration_json_required"); return
        }
        Task {
            await repository.admin(domain: "plugin", action: "save_config", scope: layer.rawValue, revision: expectedRevision,
                                   payload: DesktopSettingsRepository.json(["scope": layer.rawValue, key: value]), mutation: true)
        }
    }
}

struct PluginSensitiveFields: View {
    let pluginID: String
    let schemaJSON: String?
    let readOnly: Bool
    let reconnect: (() async throws -> Void)?
    @State private var repository = PluginSecretRepository.shared
    private var fields: [String: [String: Any]] {
        let schema = DesktopSettingsRepository.object(schemaJSON ?? "{}") ?? [:]
        return (schema["fields"] as? [String: [String: Any]] ?? [:]).filter { $0.value["sensitive"] as? Bool == true }
    }
    var body: some View {
        if !fields.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(fields.keys.sorted(), id: \.self) { key in
                    PluginSecretField(pluginID: pluginID, fieldKey: key, title: fields[key]?["title"] as? String ?? key,
                                      help: fields[key]?["description"] as? String ?? "", readOnly: readOnly)
                }
                if let message = repository.message { Text(message).font(.caption).foregroundStyle(.secondary) }
                if let error = repository.errorMessage { Text(error).font(.caption).foregroundStyle(.red) }
                if repository.needsReconnect {
                    Text(String(localized: "plugins_secret_reconnect_hint"))
                        .font(.caption).foregroundStyle(.secondary)
                    if let reconnect {
                        Button("settings_parity_reconnect") { Task { await repository.reconnect(using: reconnect) } }
                            .disabled(repository.busy)
                    }
                }
                Button("settings_parity_refresh_status") { Task { await repository.refresh() } }.disabled(repository.busy)
            }.task { await repository.refresh() }
        }
    }
}

private struct PluginSecretField: View {
    let pluginID: String
    let fieldKey: String
    let title: String
    let help: String
    let readOnly: Bool
    @State private var repository = PluginSecretRepository.shared
    @State private var settings = DesktopSettingsRepository.shared
    @State private var secret = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            LabeledContent(title, value: status)
            if !help.isEmpty { Text(help).font(.caption).foregroundStyle(.secondary) }
            SecureField("settings_parity_plugin_secret", text: $secret).textFieldStyle(.roundedBorder)
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .disabled(readOnly || repository.busy)
            HStack {
                Button("settings_save") {
                    let value = secret
                    secret = ""
                    Task { await repository.save(plugin: pluginID, key: fieldKey, secret: value) }
                }.disabled(readOnly || repository.busy || secret.isEmpty)
                Button(String(localized: "plugins_secret_delete"), role: .destructive) {
                    secret = ""
                    Task { await repository.delete(plugin: pluginID, key: fieldKey) }
                }.disabled(readOnly || repository.busy || repository.isConfigured(plugin: pluginID, key: fieldKey) != true)
            }
        }.onDisappear { secret = "" }
        .onChange(of: pluginID) { _, _ in secret = "" }
        .onChange(of: fieldKey) { _, _ in secret = "" }
        .onChange(of: settings.sourceGeneration) { _, _ in secret = "" }
    }
    private var status: String {
        switch repository.isConfigured(plugin: pluginID, key: fieldKey) {
        case true: String(localized: "settings_parity_secret_configured") + " · ••••••••"
        case false: String(localized: "settings_parity_secret_missing")
        case nil: String(localized: "settings_parity_secret_unknown")
        }
    }
}
