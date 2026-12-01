import SwiftUI

/// The account's data providers: where its datasets read from. A phone lists them and removes one; adding a provider or replacing its
/// credential is done on Web or Desktop. Only the owner's own providers are ever listed.
struct TeamProvidersView: View {
    let model: TeamMessagingModel
    let conversation: String

    private struct Removal: Identifiable {
        let provider: DatasetProvider
        let operation = UUID().uuidString.lowercased()
        var id: String { provider.id }
    }

    @State private var providers: [DatasetProvider]?
    @State private var failure: LiveFailure?
    @State private var confirming: Removal?
    @State private var removing = false
    @State private var attempt = 0

    var body: some View {
        List {
            if let failure { Section { Text(LocalizedStringKey(failure.messageKey)).foregroundStyle(.red) } }
            if let providers {
                Section {
                    ForEach(providers) { provider in row(provider) }
                    if providers.isEmpty { Text("teams_providers_none").foregroundStyle(.secondary) }
                } footer: { Text("teams_providers_manage_elsewhere") }
            } else if failure == nil {
                ProgressView()
            } else {
                Button("common_retry") { attempt += 1 }
            }
        }
        .navigationTitle("teams_providers_title")
        .task(id: attempt) { await load() }
        .confirmationDialog(Text("teams_providers_remove_title \(confirming?.provider.name ?? "")"),
                            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), titleVisibility: .visible) {
            Button("teams_list_remove", role: .destructive) { if let confirming { Task { await remove(confirming) } } }
            Button("common_cancel", role: .cancel) { confirming = nil }
        } message: { Text("teams_providers_remove_message") }
    }

    private func row(_ provider: DatasetProvider) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: provider.name).font(.body)
            HStack(spacing: 6) {
                kind(provider.kind)
                Text(verbatim: "·")
                switch provider.plane {
                case .cloud: Text("teams_providers_plane_cloud")
                case .desktop: Text("teams_providers_plane_device \(provider.device ?? "")")
                }
                if !provider.enabled { Text(verbatim: "·"); Text("teams_providers_disabled") }
            }.font(.caption).foregroundStyle(.secondary)
            if provider.plane == .cloud, let hint = provider.hint {
                Text(verbatim: hint).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .swipeActions {
            Button("teams_list_remove", role: .destructive) { confirming = Removal(provider: provider) }.disabled(removing)
        }
    }

    private func kind(_ kind: DatasetProviderKind) -> Text {
        switch kind {
        case .postgres: Text(verbatim: "PostgreSQL")
        case .mysql: Text(verbatim: "MySQL")
        case .sqlite: Text(verbatim: "SQLite")
        case .mongodb: Text(verbatim: "MongoDB")
        case .redis: Text(verbatim: "Redis")
        case .files: Text("teams_providers_kind_files")
        case .objects: Text("teams_providers_kind_objects")
        }
    }

    private func send(_ command: [String: Any], operation: String? = nil) async throws -> [String: Any] {
        var body: [String: Any] = ["protocol": DatasetResourceRef.protocolVersion, "dataset": "", "command": command]
        if let operation { body["operation"] = operation }
        let data = try await model.dataset(conversationId: conversation, body: body)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return json
    }

    private func load() async {
        failure = nil
        do {
            let list = try DatasetProvider.parseList(try await send(["action": "listProviders"]))
            try Task.checkCancellation()
            providers = list
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { failure = LiveFailure(error) }
        }
    }

    private func remove(_ removal: Removal) async {
        guard !removing else { return }
        removing = true
        failure = nil
        confirming = nil
        defer { removing = false }
        do {
            _ = try await send(["action": "removeProvider", "provider": removal.provider.id], operation: removal.operation)
            providers?.removeAll { $0.id == removal.provider.id }
        } catch {
            failure = LiveFailure(error)
        }
    }
}
