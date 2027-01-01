import SwiftUI

struct BotDecisionSettings: View {
    let uid, team, bot: String
    let generation: Int
    @Binding var selection: BotDecisionRoute?
    @State private var expanded = false
    @State private var provider = "openai"
    @State private var model = "gpt-6-luna"
    @State private var secret = ""
    @State private var busy = false
    @State private var failed = false

    private var proposed: BotDecisionRoute {
        BotDecisionRoute(provider: provider, model: model.trimmingCharacters(in: .whitespacesAndNewlines),
                         id: UUID().uuidString.lowercased())
    }

    var body: some View {
        Section {
            if let selection {
                LabeledContent(selection.provider == "openai" ? "OpenAI Decisions" : "Jev · TypeSafe", value: selection.model)
                Button("bot_service_remove", role: .destructive) { change(selection, remove: true) }
            } else if expanded {
                Picker("bot_service_title", selection: $provider) {
                    Text(verbatim: "OpenAI Decisions").tag("openai")
                    Text(verbatim: "Jev · TypeSafe").tag("jev")
                }.onChange(of: provider) { _, next in
                    secret = ""
                    model = next == "openai" ? "gpt-6-luna" : "jev-1.16.0"
                }
                TextField("session_details_model", text: $model).textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField("API Key", text: $secret).textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("bot_service_save") { change(proposed, remove: false) }
                    .disabled(!proposed.valid || !(1...4096).contains(secret.utf8.count) ||
                        !secret.utf8.allSatisfy { (33...126).contains($0) })
                Button("common_cancel") { secret = ""; expanded = false }
            } else {
                Button("bot_service_add") { expanded = true }
            }
            if failed { Text("bot_service_error").foregroundStyle(.red) }
        } header: { Text("bot_service_title") } footer: { Text("bot_service_hint") }
        .disabled(busy)
        .onDisappear { secret = "" }
    }

    private func change(_ route: BotDecisionRoute, remove: Bool) {
        guard !busy else { return }
        let key = Data(secret.utf8)
        secret = ""
        failed = false
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do {
                let account = try route.account(uid: uid, team: team, generation: generation, bot: bot)
                let store = SecureStorageImpl()
                if remove { try await store.delete(service: BotDecisionRoute.service, account: account) }
                else { try await store.store(service: BotDecisionRoute.service, account: account, blob: key) }
                selection = remove ? nil : route
                expanded = false
            } catch { failed = true }
        }
    }
}
