import SwiftUI

#if canImport(harness_runtimeFFI)
func validDesktopTask(_ text: String) -> Bool {
    !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.utf16.count <= 1200 &&
        !text.unicodeScalars.contains { [.control, .format].contains($0.properties.generalCategory) }
}

/// Permission and pending confirmations belong to a single presentation of one Bot and computer.
@MainActor @Observable
final class BotDesktopSession {
    private let bot: String
    private let host: String
    private(set) var state: BotDesktopStateFfi?
    private(set) var pending = false
    private(set) var failed = false
    private(set) var ticket: UUID?
    @ObservationIgnored private var link: (any BotDesktopGrantProtocol)?
    @ObservationIgnored private let current: @MainActor () -> Bool

    init(bot: String, host: String, current: @escaping @MainActor () -> Bool) {
        self.bot = bot
        self.host = host
        self.current = current
    }

    func watch(_ connect: @MainActor () async throws -> any BotDesktopGrantProtocol) async {
        guard ticket == nil, current(), !Task.isCancelled else { return }
        let token = UUID()
        ticket = token
        pending = true
        failed = false
        state = nil
        defer {
            if ticket == token {
                pending = false
                link = nil
                ticket = nil
            }
        }
        do {
            let connection = try await connect()
            defer { connection.revoke() }
            guard ticket == token, current(), !Task.isCancelled else { return }
            link = connection
            var cursor: UInt64 = 0
            while !Task.isCancelled, ticket == token {
                let next = await connection.nextState(after: cursor)
                guard ticket == token, current(), !Task.isCancelled else { return }
                guard next.change > cursor else { failed = true; return }
                state = next
                pending = false
                cursor = next.change
                if next.revoked && next.phase != "stopping" { return }
            }
        } catch {
            if ticket == token && !Task.isCancelled { failed = true }
        }
    }

    func revoke() {
        if let link {
            pending = true
            link.revoke()
        } else {
            pending = false
            ticket = nil
        }
    }

    func start(_ request: BotDesktopReview) async -> Bool {
        guard let link, ticket == request.ticket, !pending, current(), state?.change == request.change,
              state?.canStart == true, validDesktopTask(request.task) else { return false }
        return await link.startTask(botId: bot, hostId: host, change: request.change,
                                    task: request.task, observeOnly: request.observe)
    }

    func stop(ticket: UUID, seq: UInt64) async -> Bool {
        guard let link, self.ticket == ticket, !pending, current(), state?.seq == seq, state?.canStop == true else { return false }
        return await link.stopTask(botId: bot, hostId: host, seq: seq)
    }
}

struct BotDesktopReview: Identifiable {
    let id = UUID()
    let ticket: UUID
    let change: UInt64
    let task: String
    let observe: Bool
    let executor: String
}

struct BotDesktopAction: View {
    @Environment(RemoteControlManager.self) private var manager
    @Environment(ProjectStore.self) private var store
    @Environment(\.scenePhase) private var phase
    let record: ProjectRecord
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            Label("bot_desktop_title", systemImage: "desktopcomputer")
        }
        .accessibilityIdentifier("bots.device.open")
        .sheet(isPresented: $showing) {
            NavigationStack {
                Group {
                    if let uid = FirebaseAccount.shared.user?.uid {
                        BotDesktopPanel(bot: record.id, name: record.name, current: { current(uid) }, list: {
                            guard current(uid) else { throw CancellationError() }
                            return try await manager.activeClient().listHosts()
                        }, grant: { host in
                            guard current(uid) else { throw CancellationError() }
                            return try await manager.activeClient().grantBotDesktop(botId: record.id, botName: record.name,
                                hostId: host.hostId, hostName: host.name)
                        })
                        .id(uid)
                    } else {
                        ContentUnavailableView("remote_signed_out_title", systemImage: "person.crop.circle",
                                               description: Text("remote_signed_out_body"))
                    }
                }
                .navigationTitle("bot_desktop_title")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("common_close") { showing = false } } }
            }
        }
        .onChange(of: phase) { _, phase in if phase != .active { showing = false } }
        .onChange(of: FirebaseAccount.shared.user?.uid) { _, _ in showing = false }
        .onChange(of: record.personalBot?.revision) { _, _ in showing = false }
        .onChange(of: record.createdAt) { _, _ in showing = false }
    }

    private func current(_ uid: String) -> Bool {
        guard phase == .active, showing, manager.uid == uid, FirebaseAccount.shared.user?.uid == uid,
              let latest = store.projects.first(where: { $0.id == record.id })?.record else { return false }
        return latest.createdAt == record.createdAt && latest.name == record.name && latest.personalBot == record.personalBot
    }
}

struct BotDesktopPanel: View {
    let bot: String
    let name: String
    let current: @MainActor () -> Bool
    let list: @MainActor () async throws -> [RemoteHostFfi]
    let grant: @MainActor (RemoteHostFfi) async throws -> any BotDesktopGrantProtocol
    @State private var hosts: [RemoteHostFfi]?
    @State private var failed = false
    @State private var loading = false
    @State private var generation = 0

    var body: some View {
        ScrollView {
            // Scrolling past a device must not terminate its supervised task.
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(verbatim: name).font(.title2.bold())
                    Spacer()
                    Button("remote_decision_refresh", systemImage: "arrow.clockwise") { generation += 1 }
                        .labelStyle(.iconOnly).disabled(loading)
                }
                Text("bot_desktop_hint").font(.subheadline)
                Text("bot_desktop_lifetime").font(.footnote).foregroundStyle(.secondary)
                if loading { ProgressView() }
                if failed { Text("remote_hosts_error").foregroundStyle(.red) }
                if hosts?.isEmpty == true { Text("remote_no_computers_help").foregroundStyle(.secondary) }
                ForEach(hosts ?? [], id: \.hostId) { host in
                    BotDesktopCard(bot: bot, name: name, host: host, current: current, grant: { try await grant(host) })
                        .id([bot, host.hostId, host.name, host.platform, String(host.online)])
                }
            }.padding()
        }
        .task(id: generation) {
            loading = true
            failed = false
            defer { loading = false }
            do {
                let rows = try await list()
                try Task.checkCancellation()
                guard current() else { return }
                hosts = rows.sorted { $0.online && !$1.online }
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private struct BotDesktopCard: View {
    @Environment(\.scenePhase) private var phase
    let name: String
    let host: RemoteHostFfi
    let grant: @MainActor () async throws -> any BotDesktopGrantProtocol
    @State private var session: BotDesktopSession
    @State private var consent = false
    @State private var review: BotDesktopReview?
    @State private var task = ""
    @State private var observe = true
    @State private var changed = false
    @State private var attempt: UUID?

    init(bot: String, name: String, host: RemoteHostFfi, current: @escaping @MainActor () -> Bool,
         grant: @escaping @MainActor () async throws -> any BotDesktopGrantProtocol) {
        self.name = name
        self.host = host
        self.grant = grant
        _session = State(initialValue: BotDesktopSession(bot: bot, host: host.hostId, current: current))
    }

    private var device: String { "\(host.name) · \(host.hostId.suffix(6))" }
    private var tag: String { "bots.device." + host.hostId }
    private var status: LocalizedStringKey {
        if host.platform != "darwin" { return "bot_desktop_device_unsupported" }
        if !host.online { return "remote_offline" }
        if session.failed { return "bot_desktop_interrupted" }
        guard let state = session.state else { return session.pending ? "bot_desktop_device_connecting" : "remote_online" }
        switch state.phase {
        case "ready": return state.occupied ? "bot_desktop_device_busy" : "bot_desktop_ready"
        case "connecting": return "bot_desktop_device_connecting"
        case "pairing": return "remote_pairing_title"
        case "confirm": return "bot_desktop_confirm"
        case "working": return "bot_desktop_working"
        case "observing": return "bot_desktop_observing"
        case "acting": return "bot_desktop_acting"
        case "approval": return "bot_desktop_approval"
        case "stopping": return "composer_stopping"
        case "unconfirmed": return "bot_desktop_unconfirmed"
        case "ended": return "bot_desktop_ended"
        case "stopped": return "remote_apps_phase_stopped"
        case "failed": return "bot_desktop_failed"
        case "revoked": return "bot_desktop_revoked"
        default: return "bot_desktop_interrupted"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(device, systemImage: "desktopcomputer").font(.headline)
            Text(status).foregroundStyle(.secondary).accessibilityIdentifier(tag + ".status")
            if session.failed || session.state?.phase == "interrupted" || session.state?.phase == "unconfirmed" {
                Text("bot_desktop_device_check").font(.footnote).foregroundStyle(.orange)
            }
            if changed { Text("bot_desktop_changed").foregroundStyle(.red) }
            if let state = session.state, let ticket = session.ticket, !state.revoked {
                controls(state, ticket: ticket)
            }
            if session.ticket != nil {
                Button("bot_access_revoke", role: .destructive) { session.revoke(); task = ""; review = nil }
                    .accessibilityIdentifier(tag + ".revoke")
            } else if host.online && host.platform == "darwin" {
                Button("bot_desktop_allow_device") { consent = true }
                    .buttonStyle(.borderedProminent).accessibilityIdentifier(tag + ".grant")
                    .confirmationDialog("bot_desktop_consent", isPresented: $consent, titleVisibility: .visible) {
                        Button("bot_desktop_allow_device") {
                            changed = false
                            observe = true
                            attempt = UUID()
                        }.accessibilityIdentifier(tag + ".allow")
                        Button("common_cancel", role: .cancel) {}
                    } message: {
                        Text(verbatim: "\(name) → \(device)\n\n" + String(localized: "bot_desktop_lifetime"))
                    }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding().background(.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
        .task(id: attempt) { if attempt != nil { await session.watch(grant) } }
        .onDisappear { close() }
        .onChange(of: phase) { _, phase in if phase != .active { close() } }
        .alert("common_start", isPresented: Binding(get: { review != nil }, set: { if !$0 { review = nil } }),
               presenting: review) { request in
            Button("common_start") {
                Task {
                    changed = !(await session.start(request))
                    if !changed {
                        task = ""
                        observe = true
                    }
                }
            }.accessibilityIdentifier(tag + ".send")
            Button("common_cancel", role: .cancel) {}
        } message: { request in
            let mode = request.observe ? String(localized: "bot_desktop_observe_only") : String(localized: "bot_desktop_confirm_actions")
            Text(verbatim: "\(name) → \(device) · \(request.executor)\n\(mode)\n\n\(request.task)\n\n" +
                 String(localized: "bot_desktop_warning"))
        }
    }

    private func close() {
        consent = false
        review = nil
        attempt = nil
        session.revoke()
    }

    @ViewBuilder private func controls(_ state: BotDesktopStateFfi, ticket: UUID) -> some View {
        if let code = state.code {
            Text(verbatim: code).font(.title.monospacedDigit()).accessibilityLabel(Text("remote_pairing_code"))
                .accessibilityValue(code).accessibilityIdentifier(tag + ".code")
            Text("bot_desktop_pair").font(.footnote)
        }
        if !state.executor.isEmpty { LabeledContent("bot_desktop_executor") { Text(verbatim: state.executor) } }
        if state.blocked > 0 { LabeledContent("bot_desktop_blocked") { Text(state.blocked, format: .number) } }
        if state.occupied && state.seq > 0 { Text("bot_desktop_device_busy") }
        if state.seq > 0 && !state.canStart {
            let runningMode: LocalizedStringKey = state.observeOnly ? "bot_desktop_observe_only" : "bot_desktop_confirm_actions"
            Text(runningMode).accessibilityIdentifier(tag + ".runningMode")
        }
        if state.canStart && !session.pending {
            TextField("local_bot_delegate_task", text: $task, axis: .vertical)
                .lineLimit(1...4).textFieldStyle(.roundedBorder).accessibilityIdentifier(tag + ".task")
            Text("bot_desktop_task_hint").font(.footnote).foregroundStyle(.secondary)
            Picker("bot_desktop_title", selection: $observe) {
                Text("bot_desktop_observe_only").tag(true)
                Text("bot_desktop_confirm_actions").tag(false)
            }.pickerStyle(.segmented).accessibilityIdentifier(tag + ".mode")
            let hint: LocalizedStringKey = observe ? "bot_desktop_observe_hint" : "bot_desktop_confirm_hint"
            Text(hint).font(.footnote)
            Button("common_start") {
                review = BotDesktopReview(ticket: ticket, change: state.change, task: task.trimmingCharacters(in: .whitespaces),
                                          observe: observe, executor: state.executor)
            }
            .buttonStyle(.borderedProminent).disabled(!validDesktopTask(task)).accessibilityIdentifier(tag + ".start")
        }
        if state.canStop && !session.pending {
            let stop: LocalizedStringKey = state.phase == "unconfirmed" ? "bot_desktop_retry_stop" : "composer_stop"
            Button(stop, role: .destructive) {
                Task { changed = !(await session.stop(ticket: ticket, seq: state.seq)) }
            }.buttonStyle(.bordered).accessibilityIdentifier(tag + ".stop")
        }
    }
}
#endif
