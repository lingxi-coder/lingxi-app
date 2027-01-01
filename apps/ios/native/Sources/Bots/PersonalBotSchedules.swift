import SwiftUI

/// The scope, project and installed Bot must name the same owner before
/// reading a store. An absent Bot must not fall back to the global scope.
@MainActor
func loadPersonalBotSchedules(
    projectID: String, scopes: [CronScope],
    list: (CronScope) async throws -> [CronTaskRecord]
) async throws -> [CronTaskRecord] {
    let matches = scopes.filter { $0.scopeID == projectID }
    guard matches.count == 1, let owner = matches.first, owner.projectID == projectID,
          owner.personalBotProjectID == projectID else { throw ProjectRepositoryError.invalidProjectData }
    try Task.checkCancellation()
    let rows = try await list(owner)
    try Task.checkCancellation()
    var ids = Set<String>()
    guard rows.allSatisfy({ !$0.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && ids.insert($0.id).inserted })
    else { throw ProjectRepositoryError.invalidProjectData }
    return rows.sorted { ($0.nextFireMs ?? .max, $0.id) < ($1.nextFireMs ?? .max, $1.id) }
}

struct PersonalBotSchedules: View {
    let projectID: String
    let load: @MainActor (String) async throws -> [CronTaskRecord]
    let open: @MainActor (String) -> Void
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            Label("settings_title_cron", systemImage: "checklist")
        }
        .accessibilityIdentifier("bots.local.schedules")
        .sheet(isPresented: $showing) {
            PersonalBotScheduleList(projectID: projectID, load: load) { taskID in
                showing = false
                if let taskID { open(taskID) }
            }
            .id(projectID)
        }
    }
}

private struct PersonalBotScheduleList: View {
    let projectID: String
    let load: @MainActor (String) async throws -> [CronTaskRecord]
    let close: @MainActor (String?) -> Void
    @State private var rows: [CronTaskRecord]?
    @State private var failed = false
    @State private var revision = 0

    var body: some View {
        NavigationStack {
            Group {
                if failed {
                    ContentUnavailableView {
                        Label("cron_load_failed_default", systemImage: "exclamationmark.triangle")
                    } actions: {
                        Button("common_retry") { revision += 1 }
                    }
                } else if let rows {
                    if rows.isEmpty {
                        ContentUnavailableView("cron_no_tasks_yet", systemImage: "clock")
                    } else {
                        List(rows) { task in
                            Button { close(task.id) } label: { row(task) }
                                .accessibilityIdentifier("bots.local.schedule.\(task.id)")
                        }
                    }
                } else {
                    ProgressView("remote_loading")
                }
            }
            .navigationTitle("settings_title_cron")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("common_close") { close(nil) } }
            }
            .task(id: revision) {
                failed = false
                do {
                    let current = try await load(projectID)
                    try Task.checkCancellation()
                    rows = current
                } catch {
                    if !Task.isCancelled { failed = true }
                }
            }
        }
    }

    private func row(_ task: CronTaskRecord) -> some View {
        let name = task.automation.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let expired = task.isExpired(at: UInt64(Date.now.timeIntervalSince1970 * 1000))
        return VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: name.isEmpty ? task.prompt.split(whereSeparator: \.isNewline).first.map(String.init) ?? task.id : name)
                .foregroundStyle(.primary).lineLimit(2)
            Text(verbatim: task.human.isEmpty ? task.cron : task.human)
                .font(.subheadline).foregroundStyle(.secondary)
            Text(expired ? String(localized: "cron_expired") : task.status.label)
                .font(.caption).foregroundStyle(.secondary)
            if let reason = task.automation.statusReason ?? task.unsupportedReason {
                Text(verbatim: reason).font(.caption).foregroundStyle(.orange)
            } else if let next = task.nextFireMs, task.status == .active && !expired {
                Text(String(localized: "cron_run_summary_next \(formatCronEpoch(next))"))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }
}
