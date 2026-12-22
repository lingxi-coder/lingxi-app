import SwiftUI

#if canImport(harness_runtimeFFI)
private struct DecisionConfiguration: Codable {
    var name: String?
    var source: String
    var protocolID: String
    var endpoint: String
    var model: String
    var accountId: String?

    enum CodingKeys: String, CodingKey {
        case name, source, protocolID = "protocol", endpoint, model, accountId
    }
}

private struct DecisionProvider: Decodable, Identifiable {
    let id: String
    let configuration: DecisionConfiguration
    let credentialConfigured: Bool
}

private struct DecisionSettingsResponse: Decodable {
    struct ModelBinding: Decodable {
        let profileId: String
        let model: String
    }
    struct Snapshot: Decodable {
        let revision: String
        let activeProviderId: String?
        let modelBinding: ModelBinding?
        let providers: [DecisionProvider]
    }

    struct Account: Decodable {
        let accountId: String
        let displayName: String
    }

    let snapshot: Snapshot
    let accounts: [Account]?
    let presets: [String: DecisionConfiguration]?
}

@MainActor
struct RemoteDecisionSettings: View {
    let manager: RemoteControlManager
    let hostID: String
    @Environment(\.dismiss) private var dismiss
    @State private var snapshot: DecisionSettingsResponse.Snapshot?
    @State private var presets: [String: DecisionConfiguration] = [:]
    @State private var accounts: [DecisionSettingsResponse.Account] = []
    @State private var selectedID: String?
    @State private var draft: DecisionConfiguration?
    @State private var credential = ""
    @State private var clearKey = false
    @State private var busy = false
    @State private var failed = false
    @State private var confirmingRemoval = false
    @State private var operation: Task<Void, Never>?

    private var connected: Bool { manager.connection?.hostId == hostID && manager.connection?.phase == .ready }
    private var selected: DecisionProvider? { snapshot?.providers.first { $0.id == selectedID } }
    private var savedKey: Bool {
        guard let selected, let draft else { return false }
        return selected.credentialConfigured && draft.accountId == nil &&
            selected.configuration.endpoint == draft.endpoint && selected.configuration.protocolID == draft.protocolID
    }

    var body: some View {
        Form {
            Section {
                if let binding = snapshot?.modelBinding {
                    let active = snapshot?.activeProviderId == "global-model"
                    HStack {
                        VStack(alignment: .leading) {
                            Text(verbatim: binding.profileId)
                            Text(verbatim: binding.model).font(.footnote).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if active { Text("remote_decision_active").font(.footnote) }
                        Button(active ? "remote_decision_disable" : "remote_decision_activate") {
                            submit("activate", target: "global-model")
                        }
                    }
                }
                ForEach(snapshot?.providers ?? []) { provider in
                    Button {
                        if provider.id != selectedID { select(provider) }
                    } label: {
                        HStack {
                            VStack(alignment: .leading) {
                                Text(provider.configuration.name ?? serviceName(provider.configuration.source))
                                Text(provider.configuration.model).font(.footnote).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if provider.id == snapshot?.activeProviderId {
                                Text("remote_decision_active").font(.footnote)
                            }
                            if provider.id == selectedID { Image(systemName: "checkmark").accessibilityHidden(true) }
                        }
                    }
                    .accessibilityAddTraits(provider.id == selectedID ? .isSelected : [])
                }
                if selected != nil { Button("remote_decision_add") { select(nil) } }
            } header: { Text("remote_decision_providers") }
            if let draft = Binding($draft) {
                Section {
                    fields(draft)
                } header: {
                    if selectedID == nil { Text("remote_decision_add") }
                }
                Section {
                    Button("remote_decision_save") { submit("save") }
                        .disabled(draft.wrappedValue.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if let selected {
                        Button(selected.id == snapshot?.activeProviderId ? "remote_decision_disable" : "remote_decision_activate") {
                            submit("activate")
                        }
                        Button("remote_decision_remove", role: .destructive) { confirmingRemoval = true }
                    }
                }
            }
            if !connected { Text("remote_reconnecting") }
            else if busy { ProgressView() }
            if failed { Text("remote_decision_error").foregroundStyle(.red) }
            Button("remote_decision_refresh") { submit("get") }.disabled(busy)
        }
        .disabled(busy || !connected)
        .navigationTitle("Decision")
        .task { await request("get") }
        .onChange(of: connected) { _, ready in if !ready { dismiss() } }
        .onDisappear { operation?.cancel(); credential = ""; clearKey = false }
        .confirmationDialog("remote_decision_remove_help", isPresented: $confirmingRemoval, titleVisibility: .visible) {
            Button("remote_decision_remove", role: .destructive) { submit("remove") }
            Button("common_cancel", role: .cancel) {}
        }
    }

    @ViewBuilder private func fields(_ form: Binding<DecisionConfiguration>) -> some View {
        TextField("remote_decision_name", text: Binding(get: { form.wrappedValue.name ?? "" }, set: { form.wrappedValue.name = $0 }))
        Picker("remote_decision_service", selection: Binding(get: { form.wrappedValue.source }, set: { source in
            guard var preset = presets[source] else { return }
            preset.name = form.wrappedValue.name
            form.wrappedValue = preset
            credential = ""
            clearKey = false
        })) {
            Text("OpenAI Decisions").tag("openai")
            Text("Jev · TypeSafe").tag("jev")
            Text("remote_decision_custom").tag("custom")
        }
        TextField("remote_decision_model", text: form.model).textInputAutocapitalization(.never).autocorrectionDisabled()
        if form.wrappedValue.source == "custom" {
            Picker("remote_decision_protocol", selection: form.protocolID) {
                Text("OpenAI Decisions").tag("openai_decisions")
                Text("TypeSafe System One").tag("typesafe_systemone")
            }
            TextField("remote_decision_endpoint", text: form.endpoint)
                .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
        } else {
            LabeledContent("remote_decision_endpoint", value: form.wrappedValue.endpoint)
        }
        if form.wrappedValue.source == "openai" && (!accounts.isEmpty || form.wrappedValue.accountId != nil) {
            Picker("remote_decision_account", selection: Binding(get: { form.wrappedValue.accountId ?? "" }, set: {
                form.wrappedValue.accountId = $0.isEmpty ? nil : $0
                credential = ""
                clearKey = false
            })) {
                Text("remote_decision_separate_key").tag("")
                if let id = form.wrappedValue.accountId, !accounts.contains(where: { $0.accountId == id }) {
                    Text("remote_decision_account_unavailable").tag(id)
                }
                ForEach(accounts, id: \.accountId) { Text($0.displayName).tag($0.accountId) }
            }
        }
        if form.wrappedValue.accountId == nil {
            SecureField("API Key", text: $credential).textInputAutocapitalization(.never)
                .onChange(of: credential) { _, value in if !value.isEmpty { clearKey = false } }
            if savedKey {
                Toggle("remote_decision_clear_key", isOn: $clearKey)
                    .onChange(of: clearKey) { _, clear in if clear { credential = "" } }
            }
        }
    }

    private func serviceName(_ source: String) -> String {
        switch source {
        case "openai": "OpenAI Decisions"
        case "jev": "Jev · TypeSafe"
        default: String(localized: "remote_decision_custom")
        }
    }

    private func select(_ provider: DecisionProvider?) {
        selectedID = provider?.id
        draft = provider?.configuration ?? presets["openai"]
        credential = ""
        clearKey = false
    }

    private func submit(_ action: String, target: String? = nil) {
        guard connected, !busy else { return }
        operation = Task { await request(action, target: target) }
    }

    private func request(_ action: String, target: String? = nil) async {
        guard connected, !busy else { return }
        busy = true
        failed = false
        defer { busy = false }
        do {
            let priorID = target ?? selectedID
            var payload: [String: Any] = ["action": action]
            var key: String?
            if action != "get" { payload["revision"] = snapshot?.revision }
            switch action {
            case "save":
                if let draft { payload["configuration"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(draft)) }
                payload["providerId"] = priorID
                key = savedKey && clearKey ? "" : credential.isEmpty ? nil : credential
            case "remove":
                payload["providerId"] = priorID
            case "activate":
                if let priorID, priorID != snapshot?.activeProviderId { payload["providerId"] = priorID }
                else { payload["providerId"] = NSNull() }
            default: break
            }
            let request = String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
            let result = try await manager.decisionSettings(hostID: hostID, request: request, credential: key)
            try Task.checkCancellation()
            let next = try JSONDecoder().decode(DecisionSettingsResponse.self, from: Data(result.utf8))
            snapshot = next.snapshot
            if let presets = next.presets { self.presets = presets }
            if action == "get" { accounts = next.accounts ?? [] }
            let providers = next.snapshot.providers
            if action == "save" { select(providers.first { $0.id == priorID } ?? providers.last) }
            else if action != "activate" { select(providers.first { $0.id == next.snapshot.activeProviderId } ?? providers.first) }
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled { failed = true }
        }
    }
}
#endif
