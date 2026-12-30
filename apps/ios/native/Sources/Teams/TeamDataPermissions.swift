import SwiftUI

private extension ConversationData.Proposal {
    var label: LocalizedStringKey {
        switch action {
        case "create": return "teams_data_create"
        case "insert": return "teams_data_insert"
        default: return "teams_data_patch"
        }
    }
}

@MainActor
struct TeamDataPrompt: View {
    let context: TeamConversationContext
    let watch: String
    @State private var pending: ConversationData.Proposal?
    @State private var review = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(spacing: 0) {
            if let pending {
                Button { review = true } label: {
                    HStack {
                        Image(systemName: "checkmark.circle")
                        Text(pending.label)
                        Text(verbatim: pending.title).lineLimit(1)
                        Spacer()
                        Image(systemName: "chevron.forward").font(.caption)
                    }.font(.subheadline).padding(.horizontal).frame(minHeight: 44)
                }.accessibilityIdentifier("teams.data.pending")
            }
        }
        .inboxReadCovered(review)
        .sheet(isPresented: $review) {
            NavigationStack {
                TeamDataPermissions(model: context.model, conversation: context.conversation.id,
                                    person: context.userName, scope: context.team.name + " · " + context.label)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("common_done") { review = false } } }
            }
        }
        .task(id: "\(watch):\(context.model.conversationDataRevision):\(context.model.offline):\(phase == .active)") {
            guard phase == .active, !context.model.offline else { pending = nil; return }
            do {
                let result = try await context.model.conversationData(context.conversation.id, request: ["action": "list", "pendingOnly": true])
                try Task.checkCancellation()
                pending = try ConversationData(result).proposals.first { $0.canDecide && $0.expiresAt > Date() }
            } catch { if !Task.isCancelled { pending = nil } }
        }
    }
}

/// Both entry points use the same authority. The card filter is resolved by
/// the server from the published message, never from guest-supplied IDs.
@MainActor
struct TeamDataPermissions: View {
    let model: TeamMessagingModel
    let conversation: String
    let person: (String) -> String
    var scope: String? = nil
    var messageID: String? = nil
    @State private var result: ConversationData?
    @State private var editing: Set<String> = []
    @State private var busy = false
    @State private var failed = false
    @State private var confirm: ConversationData.Grant?
    @State private var revision = UUID()
    @Environment(\.scenePhase) private var phase

    var body: some View {
        List {
            if let scope { Text(verbatim: scope).font(.subheadline).foregroundStyle(.secondary) }
            if failed {
                Text("teams_data_unavailable")
                Button("teams_visualization_retry") { Task { await load() } }
            } else if let result {
                if messageID == nil {
                    ForEach(result.proposals) { proposal in review(proposal) }
                }
                ForEach(result.pendingAccess) { pending in
                    Section {
                        Text(verbatim: pending.title).font(.headline)
                        Text(verbatim: pending.dataset + " · " + pending.grant).font(.caption).foregroundStyle(.secondary)
                        Text(pending.mode == "revoke" ? "teams_data_revoke" :
                                pending.mode == "edit" ? "teams_data_make_edit" : "teams_data_make_view")
                        Button("teams_visualization_retry") { mutate { pending.request } }
                        if pending.mode != "revoke" {
                            Button("teams_data_revoke", role: .destructive) {
                                confirm = pending.stopGrant
                            }
                        }
                    } header: { Text("teams_data_pending") }
                }
                if result.grants.isEmpty && result.pendingAccess.isEmpty && (messageID != nil || result.proposals.isEmpty) {
                    Text("teams_data_empty").foregroundStyle(.secondary)
                }
                ForEach(result.grants) { grant in access(grant) }
            } else { ProgressView() }
        }
        .disabled(busy || model.offline)
        .refreshable { await load() }
        .navigationTitle("teams_data_permissions")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: phase == .active && !model.offline) {
            guard phase == .active, !model.offline else {
                revision = UUID()
                result = nil
                return
            }
            await load()
        }
        .confirmationDialog("teams_data_revoke", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }),
                            titleVisibility: .visible, presenting: confirm) { grant in
            Button("teams_data_revoke", role: .destructive) { mutate { try grant.request(mode: "revoke") } }
            Button("common_cancel", role: .cancel) {}
        } message: { grant in Text(verbatim: grant.title + " · " + grant.id) }
        .accessibilityIdentifier("teams.data.permissions")
    }

    private func access(_ grant: ConversationData.Grant) -> some View {
        Section {
            if grant.renewal != nil {
                Text(verbatim: grant.title).font(.headline)
            } else {
                LabeledContent {
                    Text(grant.mode == "edit" ? "teams_data_edit" : "teams_data_view")
                } label: { Text(verbatim: grant.title) }
            }
            Text(verbatim: grant.dataset + " · " + grant.id).font(.caption).foregroundStyle(.secondary)
            if grant.canManage && grant.canChangeMode {
                if grant.renewal != nil {
                    Text("teams_data_renew")
                    Button("teams_data_view") { mutate { try grant.request(mode: "live") } }
                        .accessibilityIdentifier("teams.data.renew.view")
                    Button("teams_data_edit") { mutate { try grant.request(mode: "edit") } }
                        .accessibilityIdentifier("teams.data.renew.edit")
                } else {
                    Button(grant.mode == "edit" ? "teams_data_make_view" : "teams_data_make_edit") {
                        mutate { try grant.request(mode: grant.mode == "edit" ? "live" : "edit") }
                    }
                }
            }
            if grant.canManage {
                Button("teams_data_revoke", role: .destructive) { confirm = grant }
            }
        }
    }

    private func review(_ proposal: ConversationData.Proposal) -> some View {
        Section {
            Text(verbatim: proposal.title).font(.headline)
            LabeledContent("teams_data_requester", value: person(proposal.requester))
            if let bot = proposal.bot { LabeledContent("Bot", value: bot) }
            if let dataset = proposal.dataset { Text(verbatim: dataset).font(.caption) }
            if let record = proposal.record { Text(verbatim: record).font(.caption) }
            ForEach(proposal.fields.indices, id: \.self) { index in
                let field = proposal.fields[index]
                LabeledContent(field["label"] ?? "", value: field["type"] ?? "")
            }
            if !proposal.value.isEmpty {
                if proposal.action == "create" { Text("teams_data_insert").font(.subheadline.weight(.semibold)) }
                ForEach(proposal.value.keys.sorted(), id: \.self) { key in
                    let before = proposal.previous[key].map { TeamDataValue.display($0) + " → " } ?? ""
                    LabeledContent(key, value: before + TeamDataValue.display(proposal.value[key]))
                }
            }
            if proposal.action == "create" { Text("teams_data_bot_scope").font(.footnote).foregroundStyle(.secondary) }
            if proposal.canDecide {
                if proposal.saving {
                    Text("teams_data_pending").font(.footnote).foregroundStyle(.secondary)
                    if proposal.choosesMode { Text(proposal.savingMode == "edit" ? "teams_data_edit" : "teams_data_view") }
                } else if proposal.choosesMode {
                    Picker("teams_data_permissions", selection: Binding(get: { editing.contains(proposal.id) }, set: { enabled in
                        if enabled { editing.insert(proposal.id) } else { editing.remove(proposal.id) }
                    })) {
                        Text("teams_data_view").tag(false)
                        Text("teams_data_edit").tag(true)
                    }
                }
                HStack {
                    if !proposal.saving {
                        Button("teams_data_deny", role: .destructive) { mutate { try proposal.decision(approve: false, edit: false) } }
                    }
                    Spacer()
                    Button(proposal.saving ? "teams_visualization_retry" : "teams_data_approve") {
                        let edit = proposal.saving ? proposal.savingMode == "edit" : editing.contains(proposal.id)
                        mutate { try proposal.decision(approve: true, edit: edit) }
                    }
                }.buttonStyle(.borderless).disabled(proposal.expiresAt <= Date())
            }
        } header: { Text(proposal.label) }
    }

    private func load() async {
        let token = UUID()
        revision = token
        var request: [String: Any] = ["action": "list"]
        request["messageId"] = messageID
        do {
            let bytes = try await model.conversationData(conversation, request: request)
            guard revision == token, !Task.isCancelled else { return }
            result = try ConversationData(bytes)
            failed = false
        } catch {
            if revision == token && !Task.isCancelled { result = nil; failed = true }
        }
    }

    private func mutate(_ make: () throws -> [String: Any]) {
        guard !busy, phase == .active, !model.offline else { return }
        // Snapshot the user's decision before the asynchronous request starts.
        let request = Result(catching: make)
        busy = true
        revision = UUID()
        Task {
            defer { busy = false }
            do {
                let bytes = try await model.conversationData(conversation, request: request.get())
                guard let response = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                      response["status"] is String else { throw TeamMessageFailure(code: "INVALID_DATA") }
                if phase == .active { await load() }
            } catch {
                result = nil
                failed = true
            }
        }
    }
}
