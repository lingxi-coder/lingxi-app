import SwiftUI

struct TeamDatasetShareIntent {
    let id = UUID().uuidString.lowercased()
    let channelMode: String?
    let channelGeneration: Int?

    init(conversation: TeamMessageConversation, uid: String) {
        channelMode = conversation.kind == "channel" ? conversation.channelPosting.mode : nil
        channelGeneration = conversation.kind == "channel" ? conversation.channelGeneration(for: uid) : nil
    }
}

struct TeamDatasetShareChoice {
    let dataset: String
    let title: String
    let fields: [String]
    let digest: String
    let people: [String]
    let live: Bool

    @MainActor
    static func load(_ dataset: String, destination: [String: String],
                     read: @MainActor @Sendable (String, [String: Any]) async throws -> Data) async throws -> Self {
        async let descriptionData = read(dataset, ["action": "describe"])
        async let audienceData = read(dataset, ["action": "audience", "destination": destination])
        let (descriptionBytes, audienceBytes) = try await (descriptionData, audienceData)
        try Task.checkCancellation()
        guard let description = try JSONSerialization.jsonObject(with: descriptionBytes) as? [String: Any],
              let schema = description["schema"] as? [String: Any], let properties = schema["properties"] as? [String: Any],
              !properties.isEmpty, let audience = try JSONSerialization.jsonObject(with: audienceBytes) as? [String: Any],
              let digest = audience["audienceDigest"] as? String, let readers = audience["audience"] as? [String: Int] else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        return Self(dataset: dataset, title: schema["title"] as? String ?? dataset, fields: properties.keys.sorted(),
                    digest: digest, people: readers.keys.sorted(), live: description["mode"] as? String == "live")
    }
}

struct TeamDatasetShareSheet: View {
    private enum Mode: String, CaseIterable {
        case pinned, live, edit

        var label: LocalizedStringKey {
            switch self {
            case .pinned: "teams_dataset_fixed"
            case .live: "teams_dataset_live"
            case .edit: "teams_dataset_edit"
            }
        }
    }

    let context: TeamConversationContext
    @Environment(\.dismiss) private var dismiss
    @State private var items: [String] = []
    /// The live datasets among `items` and the name of the provider each is read from; their rows stay with the provider.
    @State private var providers: [String: String] = [:]
    @State private var cursor: String?
    @State private var choice: TeamDatasetShareChoice?
    @State private var fields: Set<String> = []
    @State private var mode = Mode.pinned
    @State private var operation: TeamDatasetShareIntent?
    @State private var busy = false
    @State private var failed = false

    var body: some View {
        NavigationStack {
            Form {
                if failed { Text("teams_data_unavailable").foregroundStyle(.red) }
                if let choice {
                    Section {
                        Text(choice.title).font(.headline)
                        BotReachButton(target: .table(choice.dataset, context.uid))
                        Text("teams_dataset_audience \(choice.people.map(personName).joined(separator: " · "))")
                        Picker("teams_dataset_access", selection: $mode) {
                            ForEach(choice.live ? [Mode.live] : Mode.allCases, id: \.self) { Text($0.label).tag($0) }
                        }.disabled(busy || operation != nil)
                        ForEach(choice.fields, id: \.self) { field in
                            Toggle(field, isOn: Binding(get: { fields.contains(field) }, set: { shown in
                                if shown { fields.insert(field) } else { fields.remove(field) }
                            })).disabled(busy || operation != nil)
                        }
                    }
                    Button(operation == nil ? LocalizedStringKey("teams_dataset_share") : "teams_dataset_continue") {
                        Task { await publish(choice) }
                    }.disabled(busy || fields.isEmpty)
                } else {
                    ForEach(items, id: \.self) { dataset in
                        Button { Task { await select(dataset) } } label: {
                            VStack(alignment: .leading) {
                                Text(dataset)
                                if let provider = providers[dataset], !provider.isEmpty { Text("teams_dataset_provider \(provider)").font(.caption).foregroundStyle(.secondary) }
                            }
                        }.disabled(busy)
                    }
                    if let cursor {
                        Button("teams_dataset_next") { Task { await discover(after: cursor) } }.disabled(busy)
                    }
                    if items.isEmpty && !busy {
                        if failed { Button("common_retry") { Task { await discover(after: nil) } } }
                        else { Text("teams_dataset_no_rows") }
                    }
                    NavigationLink("teams_providers_title") { TeamProvidersView(model: context.model, conversation: context.conversation.id) }
                }
                if busy { ProgressView() }
            }
            .navigationTitle("teams_dataset_title")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("common_close") { dismiss() }.disabled(busy) } }
        }
        .interactiveDismissDisabled(busy)
        .task { await discover(after: nil) }
    }

    private var destination: [String: String] { ["team": context.team.id, "conversation": context.conversation.id] }
    private var invalid: TeamMessageFailure { TeamMessageFailure(code: "INVALID_DATA") }

    private func personName(_ uid: String) -> String {
        guard let name = context.members.first(where: { $0.uid == uid })?.displayName, !name.isEmpty else { return uid }
        return name
    }

    private func send(_ body: [String: Any]) async throws -> [String: Any] {
        let data = try await context.model.dataset(conversationId: context.conversation.id, body: body)
        guard let response = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw invalid }
        return response
    }

    private func read(_ dataset: String, _ command: [String: Any]) async throws -> Data {
        try await context.model.dataset(conversationId: context.conversation.id, body: [
            "protocol": DatasetResourceRef.protocolVersion, "dataset": dataset, "command": command
        ])
    }

    private func handling(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        failed = false
        defer { busy = false }
        do { try await work() }
        catch { if !Task.isCancelled { failed = true } }
    }

    private func discover(after: String?) async {
        await handling {
            var query: [String: Any] = ["action": "discover", "scope": ["kind": "mine"]]
            if let after { query["after"] = after }
            let bytes = try await read("", query)
            guard let page = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  let rows = page["resources"] as? [[String: Any]] else { throw invalid }
            var live: [String: String] = [:]
            let ids = rows.compactMap { row -> String? in
                guard row["canShare"] as? Bool == true, row["via"] == nil || row["via"] is NSNull,
                      let reference = row["reference"] as? [String: Any], reference["kind"] as? String == "dataset",
                      let dataset = reference["dataset"] as? String else { return nil }
                if row["mode"] as? String == "live" { live[dataset] = (row["provider"] as? [String: Any])?["name"] as? String ?? "" }
                return dataset
            }
            try Task.checkCancellation()
            providers = after == nil ? live : providers.merging(live) { $1 }
            items = after == nil ? ids : items + ids.filter { !items.contains($0) }
            cursor = page["cursor"] as? String
        }
    }

    private func select(_ dataset: String) async {
        await handling {
            let selected = try await TeamDatasetShareChoice.load(dataset, destination: destination, read: read)
            try Task.checkCancellation()
            choice = selected
            fields = Set(selected.fields)
            mode = selected.live ? .live : .pinned
        }
    }

    private func publish(_ choice: TeamDatasetShareChoice) async {
        await handling {
            let intent = operation ?? TeamDatasetShareIntent(conversation: context.conversation, uid: context.uid)
            operation = intent
            var request: [String: Any] = ["action": "share", "dataset": choice.dataset, "operation": intent.id, "destination": destination,
                "generation": context.team.generation, "audienceDigest": choice.digest, "text": choice.title,
                "mode": mode.rawValue, "projection": ["fields": fields.sorted()]]
            if let mode = intent.channelMode, let generation = intent.channelGeneration {
                request["channelMode"] = mode
                request["channelGeneration"] = generation
            }
            if context.conversation.kind == "bot_dm" {
                guard let bot = context.conversation.effectiveSharedBotId else { throw invalid }
                request["sharedBot"] = bot
            }
            if try await send(request)["status"] as? String == "published" { dismiss() }
        }
    }
}
