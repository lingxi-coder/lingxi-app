import SwiftUI

enum BotReachTarget: Hashable {
    case app(String, UInt64)
    case table(String, String)

    var resourceID: String {
        switch self { case .app(let id, _), .table(let id, _): id }
    }

    var label: String {
        switch self {
        case .app(let id, let version): "\(String(localized: "bot_scope_apps")) · \(id) · v\(version)"
        case .table(let id, _): "\(String(localized: "bot_scope_tables")) · \(id)"
        }
    }

    fileprivate var order: Int {
        if case .app = self { return 0 }
        return 1
    }
}

/// Project the grants on demand. The resource page receives no private Bot content or credential.
struct BotReach: Equatable {
    let botID: String
    let name: String
    let created: Date
    let revision: Int
    let target: BotReachTarget
    let write: Bool
    let review: Bool

    static func rows(_ records: [ProjectRecord], uid: String?, filter: BotReachTarget? = nil,
                     apps: Bool, datasets: Bool) -> [Self] {
        var entries = [Self]()
        for record in records {
            guard record.storageKind == .internal, let bot = record.personalBot,
                  let access = bot.botAccess, access.valid else { continue }
            func add(_ target: BotReachTarget, write: Bool = false, review: Bool = false) {
                guard filter == nil || filter == target else { return }
                entries.append(Self(botID: record.id, name: record.name, created: record.createdAt,
                    revision: bot.revision, target: target, write: write, review: review))
            }
            if apps {
                for app in access.localApps { add(.app(app.id, app.revision)) }
            }
            if datasets, let uid, access.account == uid {
                for table in access.datasets {
                    add(.table(table.id, uid), write: table.write, review: table.reportReview)
                }
            }
        }
        return entries.sorted {
            if $0.target.order != $1.target.order { return $0.target.order < $1.target.order }
            if $0.target.resourceID != $1.target.resourceID { return $0.target.resourceID < $1.target.resourceID }
            if case .app(_, let a) = $0.target, case .app(_, let b) = $1.target, a != b { return a < b }
            if $0.created != $1.created { return $0.created < $1.created }
            return $0.botID < $1.botID
        }
    }

    func reducing(_ record: ProjectRecord, uid: String?, readOnly: Bool) throws -> PersonalBotProfile {
        let stale = ProjectRepositoryError.invalidProjectData
        guard record.id == botID, record.name == name, record.createdAt == created,
              record.storageKind == .internal, var bot = record.personalBot, bot.revision == revision,
              var scope = bot.botAccess, scope.valid else { throw stale }
        switch target {
        case .app(let id, let version):
            let grant = BotAppGrant(id: id, revision: version)
            guard !readOnly, let index = scope.localApps.firstIndex(of: grant) else { throw stale }
            scope.localApps.remove(at: index)
        case .table(let id, let owner):
            let grant = BotDatasetGrant(id: id, write: write, reportReview: review)
            guard uid == owner, scope.account == owner, let index = scope.datasets.firstIndex(of: grant),
                  !readOnly || write else { throw stale }
            if readOnly { scope.datasets[index] = BotDatasetGrant(id: id) }
            else { scope.datasets.remove(at: index) }
            if scope.datasets.isEmpty { scope.account = nil }
        }
        guard scope.valid else { throw stale }
        bot.botAccess = scope
        return bot
    }
}

struct BotReachButton: View {
    @Environment(ProjectStore.self) private var store: ProjectStore?
    var target: BotReachTarget?
    @State private var open = false

    var body: some View {
        if let store, enabled {
            Button { open = true } label: {
                if target == nil { Label("bot_reach_title", systemImage: "lock.shield").labelStyle(.iconOnly) }
                else { Label("bot_reach_show", systemImage: "lock.shield") }
            }
            .accessibilityIdentifier("bots.reach")
            .sheet(isPresented: $open) {
                BotReachPage(store: store, target: target).id(FirebaseAccount.shared.user?.uid)
            }
        }
    }

    private var enabled: Bool {
        switch target {
        case .app: DistributionFeatures.localApps
        case .table(_, let uid): DistributionFeatures.datasetManagement && uid == FirebaseAccount.shared.user?.uid
        case nil: DistributionFeatures.localApps || DistributionFeatures.datasetManagement
        }
    }
}

private struct BotReachPage: View {
    let store: ProjectStore
    let target: BotReachTarget?
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var pending: BotReach?
    @State private var readOnly = false
    @State private var busy = false
    @State private var failed = false

    var body: some View {
        NavigationStack {
            let uid = FirebaseAccount.shared.user?.uid
            let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
            let rows = BotReach.rows(store.projects.map(\.record), uid: uid, filter: target,
                apps: DistributionFeatures.localApps, datasets: DistributionFeatures.datasetManagement)
                .filter { term.isEmpty || $0.name.localizedStandardContains(term) || $0.target.resourceID.localizedStandardContains(term) }
            let grouped = Dictionary(grouping: rows, by: \.target)
            let ordered = rows.enumerated().compactMap { index, row in
                index == 0 || rows[index - 1].target != row.target ? row.target : nil
            }
            List {
                Text("bot_reach_hint").font(.footnote).foregroundStyle(.secondary)
                if failed { Text("bot_reach_failed").foregroundStyle(.red) }
                if busy || store.loading { ProgressView() }
                if rows.isEmpty && !store.loading { Text("bot_reach_empty").foregroundStyle(.secondary) }
                ForEach(ordered, id: \.self) { resource in
                    let matches = grouped[resource] ?? []
                    let names = Dictionary(grouping: matches, by: \.name)
                    Section(resource.label) {
                        ForEach(matches, id: \.botID) { entry in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(entry.name).font(.headline)
                                if names[entry.name]?.count != 1 { Text(entry.botID).font(.caption).foregroundStyle(.secondary) }
                                if case .table = resource {
                                    Text(entry.write ? "bot_access_rw" : "bot_access_ro")
                                    if entry.review { Text("bot_scope_report").font(.footnote) }
                                }
                                HStack {
                                    if entry.write {
                                        Button("bot_access_downgrade") { readOnly = true; pending = entry }
                                    }
                                    Button("bot_access_revoke", role: .destructive) { readOnly = false; pending = entry }
                                }.buttonStyle(.borderless).disabled(busy || store.loading)
                            }
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: Text("bot_reach_search"))
            .navigationTitle("bot_reach_title")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("common_done") { dismiss() }.disabled(busy) } }
            .confirmationDialog(readOnly ? "bot_access_downgrade" : "bot_access_revoke",
                isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                titleVisibility: .visible, presenting: pending) { row in
                Button(readOnly ? "bot_access_downgrade" : "bot_access_revoke", role: .destructive) {
                    change(row, readOnly: readOnly)
                }
                Button("common_cancel", role: .cancel) {}
            } message: { row in Text(row.name + "\n" + row.botID + "\n" + row.target.label) }
        }
        .interactiveDismissDisabled(busy)
    }

    private func change(_ row: BotReach, readOnly: Bool) {
        guard !busy else { return }
        busy = true
        failed = false
        Task { @MainActor in
            defer { busy = false }
            do {
                guard let current = try store.projectsForOwnerAdmission().first(where: { $0.record.id == row.botID })?.record
                else { throw ProjectRepositoryError.invalidProjectData }
                let profile = try row.reducing(current, uid: FirebaseAccount.shared.user?.uid, readOnly: readOnly)
                _ = try await store.updatePersonalBot(expected: current, name: current.name, profile: profile)
            } catch { failed = true }
        }
    }
}
