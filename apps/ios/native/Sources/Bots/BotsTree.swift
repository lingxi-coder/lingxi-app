import SwiftUI

#if canImport(harness_runtimeFFI)
@MainActor
struct BotsHostSection: View {
    let manager: RemoteControlManager
    let host: RemoteHostFfi
    let query: String
    let openComputer: () -> Void
    let openChat: (String, String) -> Void
    let canNavigate: () -> Bool
    @State private var connectionError = false

    private var store: BotsSnapshotStore { manager.snapshots }
    private var connected: Bool { manager.connectedHostID == host.hostId }
    private var live: BotsLogic.Live {
        switch manager.botDirectory.bots(host: host.hostId) {
        case .unknown: .unknown
        case .unavailable: .unavailable
        case .bots(let bots): .bots(bots.count)
        }
    }
    private var snapshot: BotsSnapshot? { store.snapshots[host.hostId] }
    private var facts: BotsLogic.HostBody {
        BotsLogic.hostBody(connected: connected, online: host.online, paired: host.paired, live: live,
                           snapshotBots: snapshot?.bots.count)
    }
    private var bots: [BotsItem] {
        if facts.source == .live, case let .bots(bots) = manager.botDirectory.bots(host: host.hostId) {
            return BotsLogic.sortBots(bots.map { summary in
                var bot = BotsItem(summary)
                if store.expandedBots.contains(host.hostId + "/" + bot.id) {
                    let listing = manager.botDirectory.chats(host: host.hostId, bot: bot.id)
                    if !RemoteBotScreen.isUnreachable(listing.error) {
                        bot.chats = listing.threads?.map(BotsChat.init)
                        if bot.chats == nil, listing.error == nil, host.paired {
                            bot.chats = snapshot?.bots.first { $0.id == bot.id }?.chats
                        }
                    }
                }
                return bot
            })
        }
        return facts.source == .cached ? BotsLogic.sortBots(snapshot?.bots ?? []) : []
    }

    var body: some View {
        Section {
            if !store.collapsedHosts.contains(host.hostId) {
                content
                if manager.connection?.hostId == host.hostId, manager.connection?.phase != .ready {
                    RemoteConnectionSection(state: manager.connection, retry: { Task { await manager.retry() } },
                                            repair: { Task { try? await manager.repair(host.hostId) } })
                }
                if connectionError { Text("remote_fail_network").foregroundStyle(.red) }
            }
        } header: {
            HStack {
                let collapsed = store.collapsedHosts.contains(host.hostId)
                Button { store.toggleHost(host.hostId) } label: {
                    HStack {
                        Image(systemName: collapsed ? "chevron.forward" : "chevron.down").accessibilityHidden(true)
                        Image(systemName: "desktopcomputer").accessibilityHidden(true)
                        VStack(alignment: .leading) {
                            Text(host.name).font(.headline).foregroundStyle(.primary)
                            Text(connected ? "mobile_bots_connected" : !host.paired ? "remote_not_paired" : host.online ? "remote_online" : "remote_offline")
                                .font(.caption)
                            if !connected, host.lastSeenMs > 0 {
                                Text("mobile_bots_last_seen \(relative(host.lastSeenMs))").font(.caption)
                            }
                        }
                    }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("bots.host.\(host.hostId)")
                .accessibilityValue(Text(collapsed ? "teams_section_collapsed" : "teams_section_expanded"))
                .accessibilityHint(Text(collapsed ? "teams_section_expand" : "teams_section_collapse"))
                Button(action: openComputer) { Image(systemName: "info.circle").frame(minWidth: 44, minHeight: 44) }
                    .accessibilityLabel("mobile_bots_computer_details")
                    .accessibilityIdentifier("bots.computer.\(host.hostId)")
            }.textCase(nil)
        }
        .onChange(of: bots, initial: true) { _, bots in
            if connected, let first = bots.first { store.expandDefault(host.hostId + "/" + first.id) }
        }
    }

    @ViewBuilder private var content: some View {
        if facts.notes.contains(.savedNote), let snapshot {
            Text("mobile_bots_saved_note \(relative(snapshot.savedAtMs))").font(.caption).foregroundStyle(.secondary)
        }
        if facts.notes.contains(.offlineChatsNote) {
            Text("mobile_bots_offline_chats_note").font(.caption).foregroundStyle(.secondary)
        }
        switch facts.kind {
        case .loading: ProgressView("remote_loading")
        case .unavailable: Text("mobile_bots_unavailable").foregroundStyle(.secondary)
        case .noBots:
            // What is empty, why, and what to do (U9): looking again is connecting again, which asks the computer for its Bots.
            TeamsStateView(systemImage: "cpu", title: "mobile_bots_none_title", message: "mobile_bots_none_hint") {
                Button(action: connect) { Text("mobile_bots_none_check_again").minimumHitTarget(minWidth: 0) }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("bots.check-again.\(host.hostId)")
            }
            .listRowSeparator(.hidden)
        case .offlineNoSnapshot:
            Text("remote_offline")
            Text("remote_offline_help").font(.caption).foregroundStyle(.secondary)
        case .notPaired, .connectToLoad:
            Text(facts.kind == .notPaired ? "remote_not_paired" : "mobile_bots_connect_to_load")
            Button(action: connect) { Text("remote_connect").minimumHitTarget(minWidth: 0, alignment: .leading) }
                .accessibilityIdentifier("bots.connect.\(host.hostId)")
        case .bots:
            let shown = BotsLogic.searched(bots, query: query, untitled: String(localized: "remote_untitled")) {
                store.expandedBots.contains(host.hostId + "/" + $0)
            }
            if shown.isEmpty { Text("mobile_bots_no_matches").foregroundStyle(.secondary) }
            ForEach(shown) { bot in
                BotsTreeBot(manager: manager, host: host, bot: bot, dimmed: facts.dimmed, searching: !query.isEmpty,
                            connect: connect, openChat: openChat, canNavigate: canNavigate)
            }
        }
    }
    private func connect() {
        connectionError = false
        Task {
            do { try await manager.connect(host.hostId) }
            catch is CancellationError { }
            catch { connectionError = true }
        }
    }
    private func relative(_ milliseconds: UInt64) -> String {
        Date(timeIntervalSince1970: Double(milliseconds) / 1000).formatted(.relative(presentation: .named))
    }
}

@MainActor
private struct BotsTreeBot: View {
    let manager: RemoteControlManager
    let host: RemoteHostFfi
    let bot: BotsItem
    let dimmed: Bool
    let searching: Bool
    let connect: () -> Void
    let openChat: (String, String) -> Void
    let canNavigate: () -> Bool
    @State private var showAll = false
    @State private var activationFailed = false
    @State private var creating = false
    @State private var folders: BotFolderTarget?
    @State private var failure: String?
    @State private var visible = false
    private var key: RemoteBotKey { RemoteBotKey(hostID: host.hostId, botID: bot.id) }
    private var expansionKey: String { host.hostId + "/" + bot.id }
    private var expanded: Bool { manager.snapshots.expandedBots.contains(expansionKey) }
    private var ready: Bool { manager.connection?.hostId == host.hostId && manager.connection?.phase == .ready }
    private var subscribed: Bool { visible && expanded && ready }
    private var listing: RemoteBotThreadsStateFfi { manager.botDirectory.chats(host: host.hostId, bot: bot.id) }
    private var gone: Bool { ready && RemoteBotScreen.isUnreachable(listing.error) }
    private var chats: [BotsChat]? { bot.chats }
    private var folderRequests: UInt32? {
        guard case let .bots(bots) = manager.botDirectory.bots(host: host.hostId) else { return nil }
        return bots.first { $0.botId == bot.id }?.pendingWorkspaceRequests
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: toggle) {
                HStack(spacing: 10) {
                    AgentAvatar(agentID: bot.id, size: 40).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(bot.name).foregroundStyle(.primary)
                        if !bot.description.isEmpty { Text(bot.description).font(.caption).lineLimit(1).foregroundStyle(.secondary) }
                        if bot.status == .running { Label("remote_status_running", systemImage: "circle.dotted").font(.caption) }
                        if bot.status == .requiresAction { Text("remote_status_requires_action").font(.caption).foregroundStyle(.orange) }
                    }
                    Spacer(minLength: 4)
                    VStack(alignment: .trailing) {
                        if let at = bot.lastActivityAtMs {
                            Text(Date(timeIntervalSince1970: Double(at) / 1000), style: .relative).font(.caption2)
                        }
                        if bot.waitingThreads > 0 {
                            Text(TabLogic.tabBadgeText(bot.waitingThreads) ?? "").font(.caption.bold())
                                .foregroundStyle(.orange).accessibilityLabel(Text("remote_bot_waiting \(bot.waitingThreads)"))
                        }
                    }
                    Image(systemName: expanded ? "chevron.down" : "chevron.forward").font(.caption).accessibilityHidden(true)
                }.frame(minHeight: 44).contentShape(Rectangle()).opacity(dimmed ? 0.55 : 1)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("bots.bot.\(host.hostId).\(bot.id)")
            .accessibilityValue(Text(expanded ? "teams_section_expanded" : "teams_section_collapsed"))
            .accessibilityHint(Text(expanded ? "teams_section_collapse" : "teams_section_expand"))
            if expanded { chatRows.padding(.leading, 24) }
        }
        .onAppear { visible = true }
        .task(id: subscribed) {
            if subscribed {
                activationFailed = false
                do { try await manager.showBot(key) }
                catch is CancellationError { }
                catch { activationFailed = true }
            } else { manager.hideBot(key) }
        }
        .onDisappear { visible = false; folders = nil; manager.hideBot(key) }
        .onChange(of: ready) { _, value in if !value { folders = nil } }
        .onChange(of: manager.uid) { _, _ in folders = nil }
        .onChange(of: gone) { _, value in if value { folders = nil } }
        .sheet(item: $folders) { target in
            BotFoldersSheet(manager: manager, target: target, name: bot.name) { session in
                guard folders?.id == target.id, ready, canNavigate() else { return }
                folders = nil
                openChat(session, String(localized: "remote_untitled"))
            }
        }
    }

    @ViewBuilder private var chatRows: some View {
        if gone { Text("remote_bot_gone").font(.caption).foregroundStyle(.secondary) }
        else {
            Button {
                Task { await createChat() }
            } label: {
                HStack { Label("remote_bot_new_chat", systemImage: "plus"); if creating { ProgressView() } }
                    .minimumHitTarget(minWidth: 0, alignment: .leading)
            }
            .disabled(creating || !(ready || host.online && host.paired))
            .accessibilityIdentifier("bots.new-chat.\(host.hostId).\(bot.id)")
            if ready, let requests = folderRequests, let uid = manager.uid, let ticket = manager.connectionTicket(hostID: host.hostId, uid: uid) {
                Button {
                    folders = BotFolderTarget(key: key, uid: uid, ticket: ticket)
                } label: {
                    HStack {
                        Label("remote_bot_folders", systemImage: "folder")
                        if requests > 0 { Text(String(localized: "remote_bot_folder_requests") + " (\(requests))").font(.caption) }
                    }.minimumHitTarget(minWidth: 0, alignment: .leading)
                }
                .disabled(creating)
                .accessibilityIdentifier("bots.folders.\(host.hostId).\(bot.id)")
            }
            if ready && chats == nil && listing.error == nil && !activationFailed {
                ProgressView("mobile_bots_chats_loading")
            }
            if ready && (listing.error != nil || activationFailed) {
                Text("mobile_bots_chats_failed").font(.caption)
                Button {
                    Task {
                        do { try await manager.reloadBot(key); activationFailed = false }
                        catch { activationFailed = true }
                    }
                } label: {
                    Text("common_retry").minimumHitTarget(minWidth: 0, alignment: .leading)
                }
            }
            if let chats {
                if chats.isEmpty { Text("remote_bot_no_chats").font(.caption).foregroundStyle(.secondary) }
                let window = BotsLogic.chatWindow(total: chats.count, expanded: showAll,
                                                  first: searching ? chats.count : BotsLogic.firstChats)
                ForEach(Array(chats.prefix(window.shown))) { chat in
                    Button { open(chat) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(chat.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? String(localized: "remote_untitled") : chat.title)
                            if let pending = chat.pendingAction {
                                Text(pending == .permission ? "remote_needs_permission" : pending == .question ? "remote_needs_question" : "remote_needs_computer_access")
                                    .font(.caption).foregroundStyle(.orange)
                            } else if chat.status == .running { Text("remote_status_running").font(.caption) }
                        }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle()).opacity(dimmed || listing.threads == nil ? 0.55 : 1)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("remote.session.\(chat.id)")
                }
                if window.showMore {
                    Button { showAll = true } label: { Text("mobile_bots_show_more \(window.hidden)").minimumHitTarget(minWidth: 0, alignment: .leading) }
                }
                if window.showLess {
                    Button { showAll = false } label: { Text("chat_tool_show_less").minimumHitTarget(minWidth: 0, alignment: .leading) }
                }
            }
            if let failure { Text(failure).font(.caption).foregroundStyle(.red) }
        }
    }
    private func toggle() {
        manager.snapshots.toggleBot(expansionKey)
        if expanded {
            if !ready && host.online && host.paired { connect() }
        } else { showAll = false; manager.hideBot(key) }
    }
    private func open(_ chat: BotsChat) {
        guard ready || host.online else { failure = String(localized: "remote_fail_no_answer"); return }
        if !host.paired && !ready { connect(); return }
        openChat(chat.id, chat.title.isEmpty ? String(localized: "remote_untitled") : chat.title)
    }
    private func createChat() async {
        guard !creating else { return }
        creating = true; failure = nil
        defer { creating = false }
        do {
            if !ready { try await manager.connect(host.hostId); try await manager.waitForReady(host.hostId) }
            // connect returns only after its ready/pairing attempt; pairing cannot send the command.
            guard manager.connection?.hostId == host.hostId, manager.connection?.phase == .ready else { return }
            guard canNavigate() else { return }
            let session = try await manager.createBotChat(key)
            guard !Task.isCancelled, canNavigate() else { return }
            openChat(session, String(localized: "remote_untitled"))
        } catch is CancellationError { }
        catch { failure = RemoteBotCreateFailure(error).message }
    }
}

/// Host paths and outstanding folder requests live only in this sheet.
@MainActor
private struct BotFoldersSheet: View {
    let manager: RemoteControlManager
    let target: BotFolderTarget
    let name: String
    let openChat: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var snapshot: RemoteBotWorkspacesFfi?
    @State private var routines: [RemoteBotRoutineFfi]?
    @State private var routineError = false
    @State private var operation: Task<Void, Never>?
    @State private var failed = false
    @State private var removing: RemoteBotWorkspaceFfi?
    @State private var adding: String?
    @State private var mode = RemoteBotWorkspaceModeFfi.read

    var body: some View {
        NavigationStack {
            List {
                if operation != nil { ProgressView() }
                if failed { Text("remote_bot_folder_error").foregroundStyle(.red) }
                if let snapshot {
                    if !snapshot.requests.isEmpty {
                        Section("remote_bot_folder_requests") {
                            ForEach(snapshot.requests, id: \.requestId) { request in
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(request.path)
                                    Text(request.mode == .read ? "settings_linux_read_only" : "settings_linux_read_write").font(.caption)
                                    if !request.reason.isEmpty { Text(request.reason).foregroundStyle(.secondary) }
                                    HStack {
                                        Button("permission_allow") { submit(.decide(request.requestId, .approve)) }
                                        Button("permission_deny", role: .destructive) { submit(.decide(request.requestId, .deny)) }
                                    }
                                }
                            }
                        }
                    }
                    Section("remote_bot_folders") {
                        if snapshot.workspaces.isEmpty { Text("remote_bot_folder_empty").foregroundStyle(.secondary) }
                        ForEach(snapshot.workspaces, id: \.workspaceId) { folder in
                            VStack(alignment: .leading, spacing: 8) {
                                Text(folder.label).font(.headline)
                                Text(folder.path).font(.caption).foregroundStyle(.secondary)
                                modes(Binding(get: { folder.mode }, set: { submit(.change(folder.workspaceId, $0)) }))
                                HStack {
                                    Button("remote_bot_new_chat") {
                                        perform {
                                            let session = try await manager.createBotThreadInFolder(target, current: snapshot, workspaceID: folder.workspaceId)
                                            openChat(session)
                                        }
                                    }
                                    Spacer()
                                    Button("settings_parity_remove", role: .destructive) { removing = folder }
                                }
                            }
                        }
                    }
                    routineFolders(snapshot)
                    if !snapshot.projects.isEmpty {
                        Section("remote_bot_folder_add") {
                            ForEach(snapshot.projects, id: \.path) { project in
                                VStack(alignment: .leading, spacing: 8) {
                                    Button(project.label) {
                                        adding = adding == project.path ? nil : project.path
                                        mode = .read
                                    }
                                    Text(project.path).font(.caption).foregroundStyle(.secondary)
                                    if adding == project.path {
                                        modes($mode)
                                        Button("workspace_confirm_add") { submit(.add(project.path, mode)) }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .buttonStyle(.borderless)
            .disabled(operation != nil || failed)
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("common_done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("settings_linux_refresh_button") { submit(.load) }.disabled(operation != nil)
                }
            }
            .alert(removing?.label ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                   presenting: removing) { folder in
                Button("settings_parity_remove", role: .destructive) { submit(.remove(folder.workspaceId)) }
                Button("common_cancel", role: .cancel) {}
            } message: { folder in
                Text(folder.path + "\n" + String(localized: "remote_bot_folder_remove_note"))
            }
        }
        .onAppear { submit(.load) }
        .onDisappear { operation?.cancel() }
    }

    private func routineFolders(_ folders: RemoteBotWorkspacesFfi) -> some View {
        Section {
            Button("bot_routine_folders") {
                requestRoutines { try await manager.botRoutines(target) }
            }
            if routineError { Text("bot_routine_unavailable").foregroundStyle(.red) }
            if let routines {
                if routines.isEmpty { Text("bot_routine_none").foregroundStyle(.secondary) }
                ForEach(routines, id: \.routineId) { task in
                    let name = task.name.isEmpty ? task.routineId : task.name
                    Picker(name + " · " + task.cron, selection: Binding(
                        get: { task.workspaceId ?? "" },
                        set: { selected in
                            requestRoutines {
                                try await manager.setBotRoutineWorkspace(target, current: folders, routine: task,
                                    workspaceID: selected.isEmpty ? nil : selected)
                            }
                        }
                    )) {
                        Text("bot_routine_default_folder").tag("")
                        if let id = task.workspaceId, !folders.workspaces.contains(where: { $0.workspaceId == id }) {
                            Text("bot_routine_removed_folder").tag(id).disabled(true)
                        }
                        ForEach(folders.workspaces, id: \.workspaceId) { folder in
                            Text(folder.label + " · " + folder.path).tag(folder.workspaceId)
                        }
                    }
                }
            }
        }
    }

    // Routine access is independent of the Bot’s other folder grants.
    private func requestRoutines(_ action: @escaping @MainActor () async throws -> [RemoteBotRoutineFfi]) {
        perform {
            routineError = false
            do { routines = try await action() }
            catch is CancellationError { throw CancellationError() }
            catch { routines = nil; routineError = true }
        }
    }

    private func modes(_ value: Binding<RemoteBotWorkspaceModeFfi>) -> some View {
        Picker("remote_bot_folders", selection: value) {
            Text("settings_linux_read_only").tag(RemoteBotWorkspaceModeFfi.read)
            Text("settings_linux_read_write").tag(RemoteBotWorkspaceModeFfi.write)
        }.pickerStyle(.segmented)
    }

    private func submit(_ action: BotFolderAction) {
        perform {
            routines = nil
            routineError = false
            snapshot = try await manager.botWorkspaces(target, current: snapshot, action: action)
            adding = nil
            mode = .read
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard operation == nil else { return }
        failed = false
        operation = Task {
            defer { operation = nil }
            do { try await action() }
            catch is CancellationError { dismiss() }
            catch { failed = true }
        }
    }
}
#endif
