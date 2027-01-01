import SwiftUI

struct BotAccessEditor: View {
    @Binding var access: BotAccess?
    @Environment(\.dismiss) private var dismiss
    @State private var draft: BotAccess
    @State private var entry = ""
    @State private var apps: [String: (grant: BotAppGrant, name: String)] = [:]
    @State private var tables: [BotTable] = []
    @State private var tableOwner: String?
    @State private var unavailable = false
    @State private var loadingApps = DistributionFeatures.localApps
    @State private var loadingTables = false
    private var uid: String? { FirebaseAccount.shared.user?.uid }

    init(access: Binding<BotAccess?>) {
        _access = access
        _draft = State(initialValue: access.wrappedValue ?? BotAccess())
    }

    var body: some View {
        Form {
            Section {
                Toggle("bot_scope_sandbox", isOn: $draft.sandbox)
                    .accessibilityIdentifier("bots.scope.sandbox")
                if draft.sandbox {
                    HStack {
                        TextField("bot_scope_domain", text: $entry).textInputAutocapitalization(.never)
                            .keyboardType(.URL).autocorrectionDisabled().accessibilityIdentifier("bots.scope.domain")
                        let domain = entry.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        Button("bot_scope_add") { draft.domains.append(domain); entry = "" }
                            .disabled(!BotAccess.validDomain(domain) || draft.domains.contains(domain) || draft.domains.count >= 64)
                            .buttonStyle(.borderless).accessibilityIdentifier("bots.scope.add")
                    }
                    ForEach(draft.domains, id: \.self) { domain in
                        HStack {
                            Text(domain)
                            Spacer()
                            Button(role: .destructive) { draft.domains.removeAll { $0 == domain } }
                                label: { Image(systemName: "minus.circle").accessibilityLabel(Text("common_delete")) }
                        }
                    }
                }
            } footer: {
                Text(draft.sandbox ? "bot_scope_hint" : "bot_scope_warning")
            }
            if DistributionFeatures.localApps { appChoices }
            if DistributionFeatures.datasetManagement { tableChoices }
            if unavailable { Text("bot_scope_unavailable").foregroundStyle(.secondary) }
            if !draft.valid { Text("bot_scope_invalid").foregroundStyle(.red) }
        }
        .navigationTitle("bot_scope_title")
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("common_done") { access = draft; dismiss() }
                    .disabled(!draft.valid || (draft.sandbox && !entry.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                    .accessibilityIdentifier("bots.scope.done")
            }
        }
        .task {
            guard DistributionFeatures.localApps else { return }
            defer { loadingApps = false }
            do {
                let list = try await LocalApps.library.client.summaries()
                for row in list {
                    let item = row.record
                    apps[item.appId] = (BotAppGrant(id: item.appId, revision: item.currentRevision), item.name)
                }
            } catch { if !Task.isCancelled { unavailable = true } }
        }
        .task(id: uid) {
            tableOwner = nil
            tables = []
            guard DistributionFeatures.datasetManagement, let uid else { return }
            loadingTables = true
            defer { if !Task.isCancelled { loadingTables = false } }
            do {
                let rows = try await BotDatasets.discover(uid)
                try Task.checkCancellation()
                guard self.uid == uid else { return }
                tableOwner = uid
                tables = rows
            } catch { if !Task.isCancelled { unavailable = true } }
        }
    }

    private var appChoices: some View {
        Section("bot_scope_apps") {
            if loadingApps { ProgressView() }
            else if !unavailable && apps.isEmpty && draft.localApps.isEmpty { Text("apps_mine_empty") }
            ForEach(apps.keys.sorted(), id: \.self) { id in
                if let app = apps[id] {
                    Toggle("\(app.name) · \(id) · v\(app.grant.revision)", isOn: Binding(
                        get: { draft.localApps.contains(app.grant) },
                        set: { enabled in
                            draft.localApps.removeAll { $0.id == id }
                            if enabled { draft.localApps.append(app.grant) }
                        }))
                        .disabled(draft.localApps.count >= 64 && !draft.localApps.contains(where: { $0.id == id }))
                }
            }
            ForEach(draft.localApps.filter { apps[$0.id]?.grant != $0 }, id: \.id) { app in
                Button(role: .destructive) { draft.localApps.removeAll { $0 == app } } label: {
                    Label("\(app.id) · v\(app.revision)", systemImage: "minus.circle")
                }
            }
        }
    }

    private var tableChoices: some View {
        let sameAccount = uid != nil && (draft.account == nil || draft.account == uid)
        let available = sameAccount && tableOwner == uid ? tables : []
        let ids = Set(available.map(\.id)).union(draft.datasets.map(\.id)).sorted()
        return Section("bot_scope_tables") {
            if !sameAccount { Text("bot_scope_account").foregroundStyle(.secondary) }
            else if loadingTables { ProgressView() }
            else if !unavailable && ids.isEmpty { Text("bot_scope_no_tables") }
            ForEach(ids, id: \.self) { id in
                let table = available.first { $0.id == id }
                let grant = draft.datasets.first { $0.id == id }
                let title = table?.title ?? id
                Toggle(title.isEmpty || title == id ? id : title + " · " + id, isOn: Binding(get: { grant != nil }, set: { on in
                    update(id, on && tableOwner == uid ? BotDatasetGrant(id: id) : nil)
                })).disabled(grant == nil && draft.datasets.count >= 64)
                if let grant {
                    Toggle("bot_scope_write", isOn: Binding(get: { grant.write }, set: { on in
                        update(id, BotDatasetGrant(id: id, write: on, reportReview: on && grant.reportReview))
                    })).padding(.leading).disabled(!grant.write && table?.writable != true)
                    if grant.write {
                        Toggle("bot_scope_report", isOn: Binding(get: { grant.reportReview }, set: { on in
                            update(id, BotDatasetGrant(id: id, write: true, reportReview: on))
                        })).padding(.leading).disabled(!grant.reportReview && table?.writable != true)
                    }
                }
            }
        }
    }

    private func update(_ id: String, _ next: BotDatasetGrant?) {
        draft.datasets.removeAll { $0.id == id }
        if let next { draft.datasets.append(next) }
        draft.account = draft.datasets.isEmpty ? nil : draft.account ?? tableOwner
    }
}
