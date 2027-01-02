import Foundation
import SwiftUI

/// An explicit, foreground-only handoff. No prompt, account, role or result
/// is written to disk. Durable archives are still a separate owner action.
@MainActor @Observable
final class BotTaskBoard {
    enum Phase {
        case calling, summarizing, completed, failed, stopped, expired
        var title: LocalizedStringKey {
            switch self {
            case .calling: "local_bot_delegate_calling"
            case .summarizing: "local_bot_delegate_summarizing"
            case .completed: "bot_tasks_done"
            case .failed: "local_bot_delegate_failed"
            case .stopped: "local_bot_delegate_cancelled"
            case .expired: "bot_tasks_timeout"
            }
        }
    }

    struct File { let path: String; let size: Int }
    struct Row: Identifiable {
        let id = UUID()
        let owner: String
        let request: PersonalBotDelegation
        let created = Date()
        let files: [File]
        var phase = Phase.calling
        var reply: String?
        var summary: String?
        var active: Bool { phase == .calling || phase == .summarizing }
        func includes(_ bot: String) -> Bool { request.source.id == bot || request.target.id == bot }
        func visible(uid: String, bot: String, records: [ProjectRecord]) -> Bool {
            owner == uid && includes(bot) && (try? request.check(records)) != nil
        }
        func privateSummary(_ bot: String) -> String? { request.source.id == bot ? summary : nil }
    }

    struct Impact: Equatable {
        let received: Int
        let sent: Int
    }

    func impact(uid: String, bot: String, records: [ProjectRecord]) -> Impact? {
        let active = rows.filter { $0.active && $0.visible(uid: uid, bot: bot, records: records) }
        guard !active.isEmpty else { return nil }
        let received = active.filter { $0.request.target.id == bot }.count
        return Impact(received: received, sent: active.count - received)
    }

    static let shared = BotTaskBoard()
    private(set) var rows = [Row]()
    @ObservationIgnored private var jobs = [UUID: Task<Void, Never>]()
    @ObservationIgnored private var timers = [UUID: Task<Void, Never>]()
    private let timeout: Duration
    init(timeout: Duration = .seconds(300)) { self.timeout = timeout }

    func start(owner: String, request: PersonalBotDelegation, files: [File],
               current: @escaping @MainActor () throws -> [ProjectRecord],
               prepare: @escaping @MainActor () async throws -> String?,
               turn: @escaping @MainActor (String, String, String) async throws -> String) -> UUID? {
        guard (try? request.check(current())) != nil, jobs.count < 2,
              !rows.contains(where: { $0.active && ($0.includes(request.source.id) || $0.includes(request.target.id)) })
        else { return nil }
        let row = Row(owner: owner, request: request, files: files)
        if rows.count >= 32, let last = rows.lastIndex(where: { !$0.active }) { rows.remove(at: last) }
        rows.insert(row, at: 0)
        let id = row.id
        timers[id] = Task { [weak self, timeout] in
            do { try await Task.sleep(for: timeout) } catch { return }
            self?.cancel(id, expired: true)
        }
        jobs[id] = Task { @MainActor in
            defer {
                timers.removeValue(forKey: id)?.cancel()
                jobs[id] = nil
            }
            do {
                try Task.checkCancellation()
                try request.check(current())
                var evidence = try await prepare()
                let answer = try await request.run(current: current, turn: { model, role, prompt in
                    let input = evidence ?? prompt
                    evidence = nil
                    return try await turn(model, role, input)
                }) { reply in
                    update(id) { $0.phase = .summarizing; $0.reply = reply }
                }
                try Task.checkCancellation()
                try request.check(current())
                update(id) { $0.phase = .completed; $0.summary = answer }
            } catch PersonalBotDelegation.Failure.changed {
                discard(id)
            } catch is CancellationError {
                update(id) { $0.phase = .stopped }
            } catch {
                update(id) { $0.phase = .failed }
            }
        }
        return id
    }

    private func update(_ id: UUID, _ block: (inout Row) -> Void) {
        guard let index = rows.firstIndex(where: { $0.id == id && $0.active }) else { return }
        block(&rows[index])
    }

    func cancel(_ id: UUID, expired: Bool = false) {
        update(id) { $0.phase = expired ? .expired : .stopped }
        timers.removeValue(forKey: id)?.cancel()
        jobs.removeValue(forKey: id)?.cancel()
    }

    func discard(_ id: UUID) {
        cancel(id)
        rows.removeAll { $0.id == id }
    }

    func reconcile(uid: String, foreground: Bool, records: [ProjectRecord]) {
        for row in rows {
            if row.owner != uid || (try? row.request.check(records)) == nil { discard(row.id) }
            else if row.active && !foreground { cancel(row.id) }
        }
    }
}

struct BotTaskLifetime: ViewModifier {
    let store: ProjectStore
    @Environment(\.scenePhase) private var phase
    private let board = BotTaskBoard.shared

    func body(content: Content) -> some View {
        content
            .onChange(of: phase) { _, new in if new == .background { check(false) } }
            .onChange(of: FirebaseAccount.shared.user?.uid) { _, _ in check(phase != .background) }
            .onChange(of: board.rows.isEmpty ? [] : store.projects.map(\.record)) { _, _ in check(phase != .background) }
    }

    private func check(_ foreground: Bool) {
        guard !board.rows.isEmpty else { return }
        board.reconcile(uid: FirebaseAccount.shared.user?.uid ?? "", foreground: foreground, records: store.projects.map(\.record))
    }
}

struct BotTaskCenter: View {
    let botID: String
    @Environment(ProjectStore.self) private var store
    @State private var open = false
    @State private var filter = 0
    @State private var stopping: UUID?
    @State private var expanded: UUID?
    @State private var resume: BotTaskBoard.Row?
    private let board = BotTaskBoard.shared

    private var rows: [BotTaskBoard.Row] {
        let current = store.projects.map(\.record)
        let uid = FirebaseAccount.shared.user?.uid ?? ""
        return board.rows.filter { $0.visible(uid: uid, bot: botID, records: current) }
    }

    var body: some View {
        let tasks = rows
        let active = tasks.filter(\.active).count
        Button { open = true } label: {
            Label("bot_tasks_title", systemImage: "checklist")
            if active > 0 { Text(verbatim: String(active)) }
        }
        .accessibilityIdentifier("bots.tasks")
        .sheet(isPresented: $open) {
            NavigationStack {
                List {
                    Picker("bot_tasks_title", selection: $filter) {
                        Text("bot_tasks_all").tag(0)
                        Text("bot_tasks_sent").tag(1)
                        Text("bot_tasks_received").tag(2)
                    }.pickerStyle(.segmented)
                    Text("bot_tasks_hint").font(.footnote).foregroundStyle(.secondary)
                    let shown = rows.filter { filter == 0 || ($0.request.source.id == botID) == (filter == 1) }
                    if shown.isEmpty { Text("bot_tasks_empty").foregroundStyle(.secondary) }
                    ForEach(shown) { row in
                        let sent = row.request.source.id == botID
                        Button {
                            expanded = expanded == row.id ? nil : row.id
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    if sent { Text("bot_tasks_sent") } else { Text("bot_tasks_received") }
                                    Text(verbatim: sent ? row.request.target.name : row.request.source.name).bold()
                                    Spacer()
                                    Image(systemName: expanded == row.id ? "chevron.up" : "chevron.down")
                                        .foregroundStyle(.secondary)
                                }
                                Text(row.phase.title).foregroundStyle(.secondary)
                                Text(verbatim: row.request.task).lineLimit(2)
                                HStack {
                                    Text(row.created, format: .dateTime)
                                    Text("bot_tasks_turns")
                                    Text(verbatim: String(row.request.history.count + 1))
                                }.font(.caption)
                                if row.active { ProgressView() }
                            }.contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("bots.tasks.entry")
                        if expanded == row.id {
                            Text(verbatim: row.request.task).textSelection(.enabled)
                            ForEach(row.files, id: \.path) { file in
                                Text(verbatim: file.path + " · " + String(file.size) + " B").font(.caption)
                            }
                            if let reply = row.reply { Text(verbatim: reply).textSelection(.enabled) }
                            if let result = row.privateSummary(botID) {
                                Text("local_bot_delegate_result").font(.headline)
                                Text(verbatim: result).textSelection(.enabled)
                            }
                            if row.active {
                                Button("local_bot_delegate_cancel", role: .destructive) { stopping = row.id }
                                    .buttonStyle(.borderless)
                                    .confirmationDialog("bot_tasks_stop", isPresented: Binding(get: { stopping == row.id },
                                        set: { if !$0 { stopping = nil } }), titleVisibility: .visible) {
                                        Button("local_bot_delegate_cancel", role: .destructive) { board.cancel(row.id) }
                                    }
                            } else {
                                if sent && row.reply != nil {
                                    Button("local_bot_archive_resume") { resume = row }
                                        .buttonStyle(.borderless).accessibilityIdentifier("bots.tasks.resume")
                                }
                                Button("common_delete", role: .destructive) { board.discard(row.id) }.buttonStyle(.borderless)
                            }
                        }
                    }
                }
                .navigationTitle("bot_tasks_title")
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("common_close") { open = false } } }
                .sheet(item: $resume) { row in
                    PersonalBotDelegationSheet(sourceID: botID, proposal: nil, restored: row)
                }
            }
        }
        .onChange(of: FirebaseAccount.shared.user?.uid) { _, _ in open = false; resume = nil }
    }
}
