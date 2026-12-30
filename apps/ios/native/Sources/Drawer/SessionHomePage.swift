import SwiftUI
import UniformTypeIdentifiers

/// A nil title updates only the modification time after a manual reorder.
typealias SessionMetadataEdit = @MainActor (String?) async throws -> Void
typealias PrepareSessionMetadata = @MainActor (RecentSession) async throws -> SessionMetadataEdit

func normalizedSessionTitle(_ input: String) -> String? {
    let title = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1...200).contains(title.unicodeScalars.count),
          !title.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else { return nil }
    return title
}

/// Both home and project detail use the same account's composer state. Only
/// empty default rows need a draft lookup. An empty live edit wins over disk.
@MainActor
struct SessionListPresentation {
    let host: SessionHost
    let preferences: ProjectScopedPreferences
    let pinnedAt: [String: Date]

    func rows(live: [EngineSession], cached: [ProjectSessionSummary], scope: ConversationScope,
              mode: SessionMode, project: ProjectSnapshot? = nil) -> [WorkspaceSessionRow] {
        let rows = WorkspaceGroupBuilder.mergedSessionRows(live: live, cached: cached)
        if let project, !MobileUserStorage.localAppSourceDirectories(for: project).isEmpty {
            return rows.filter { $0.mode == mode }
        }
        return WorkspaceGroupBuilder.visibleRows(rows, mode: mode, keep: { id in
            if pinnedAt[id] != nil || host.status(sessionID: id) != .idle { return true }
            guard let entry = host.entry(sessionID: id, scope: scope, mode: mode) else { return false }
            let model = entry.source.model
            return !model.messages.isEmpty || entry.hasUnresolvedInput || entry.voice.hasOwnedAudio || entry.source.hasLiveSideChats ||
                !ConversationSourceReplacementPolicy.allowsReplacement(of: model,
                    hasActiveRealtimeAudio: entry.source.hasActiveRealtimeAudio, allowPendingSessionTransition: true)
        }, preview: { id in
            let entry = host.entry(sessionID: id, scope: scope, mode: mode)
            let draft = entry?.draft ?? preferences.draft(scope: scope, mode: mode, ownerSessionID: id)
            let text = firstSubmittedSessionTitle(draft)
            if !text.isEmpty { return text }
            if entry?.attachment != nil { return String(localized: "inbox_notice_attachment") }
            let handoff = entry.map { $0.handoffReference != nil }
                ?? (preferences.handoffReference(sessionID: id, scope: scope, mode: mode) != nil)
            return handoff ? String(localized: "conversation_handoff_ready") : nil
        })
    }
}

/// The root of the Chat and Code sections: one mode's sessions, with what is pinned on top.
///
/// Chat is a list by day; a session that belongs to a project names it and leads there. Code lists the projects, each
/// expanding in place to its latest sessions, then the sessions outside every project. A new conversation started here
/// takes the page's mode.
struct SessionHomePage: View {
    @Environment(\.theme) private var t
    @Environment(\.messageBodySize) private var bodySize
    let mode: SessionMode
    @Bindable var projectStore: ProjectStore
    let activeScope: ConversationScope
    let activeMode: SessionMode
    let activeSession: String
    let source: any ConversationSource
    /// The engine has started, so it can be asked for its sessions.
    let engineReady: Bool
    let presentation: SessionListPresentation
    let inbox: InboxStore
    let inboxProjection: InboxLocalSession.Projection
    let sessionOrders: [String: [String]]
    let onSetOrder: (String, [String]) -> Void
    let onMoved: (RecentSession) -> Void
    /// Pin time per workspace key (`project.<id>`).
    let workspacePinnedAt: [String: Date]
    let onNewSession: () -> Void
    let onPrepareRename: PrepareSessionMetadata?
    let onOpenSession: (ConversationScope, SessionMode, String, String?) -> Void
    let onOpenProject: (String) -> Void
    let onToggleSessionPinned: (String) -> Void
    let onToggleProjectPinned: (String) -> Void
    let onContinueInMode: (ConversationScope, String, SessionMode, SessionMode, String?) -> Void
    let onOpenTerminal: () -> Void
    let onOpenApps: () -> Void
    let onResumeBot: (BotMarketHandoff) -> Void

    @ObservedObject private var convo: ConversationModel
    @State private var query = ""
    @State private var expanded: Set<String> = []
    @State private var showAll: Set<String> = []
    @State private var orderTarget: SessionOrder?
    @State private var renameTarget: RecentSession?
    @State private var archiveTarget: RecentSession?
    @State private var createName = ""
    @State private var showCreateAlert = false
    @State private var showFolderPicker = false

    init(
        mode: SessionMode,
        projectStore: ProjectStore,
        activeScope: ConversationScope,
        activeMode: SessionMode,
        activeSession: String,
        source: any ConversationSource,
        engineReady: Bool,
        presentation: SessionListPresentation,
        inbox: InboxStore,
        inboxProjection: InboxLocalSession.Projection,
        sessionOrders: [String: [String]],
        onSetOrder: @escaping (String, [String]) -> Void,
        onMoved: @escaping (RecentSession) -> Void = { _ in },
        workspacePinnedAt: [String: Date],
        onNewSession: @escaping () -> Void,
        onPrepareRename: PrepareSessionMetadata? = nil,
        onOpenSession: @escaping (ConversationScope, SessionMode, String, String?) -> Void,
        onOpenProject: @escaping (String) -> Void,
        onToggleSessionPinned: @escaping (String) -> Void,
        onToggleProjectPinned: @escaping (String) -> Void,
        onContinueInMode: @escaping (ConversationScope, String, SessionMode, SessionMode, String?) -> Void,
        onOpenTerminal: @escaping () -> Void,
        onOpenApps: @escaping () -> Void,
        onResumeBot: @escaping (BotMarketHandoff) -> Void
    ) {
        self.mode = mode
        self.projectStore = projectStore
        self.activeScope = activeScope
        self.activeMode = activeMode
        self.activeSession = activeSession
        self.source = source
        self.engineReady = engineReady
        self.presentation = presentation
        self.inbox = inbox
        self.inboxProjection = inboxProjection
        self.sessionOrders = sessionOrders
        self.onSetOrder = onSetOrder
        self.onMoved = onMoved
        self.workspacePinnedAt = workspacePinnedAt
        self.onNewSession = onNewSession
        self.onPrepareRename = onPrepareRename
        self.onOpenSession = onOpenSession
        self.onOpenProject = onOpenProject
        self.onToggleSessionPinned = onToggleSessionPinned
        self.onToggleProjectPinned = onToggleProjectPinned
        self.onContinueInMode = onContinueInMode
        self.onOpenTerminal = onOpenTerminal
        self.onOpenApps = onOpenApps
        self.onResumeBot = onResumeBot
        convo = source.model
    }

    // MARK: Data

    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Code lists every project, including one that has only been used in Chat: no other page leads to a project
    /// without sessions.
    private var projects: [ProjectSnapshot] { projectStore.projects }

    /// Every workspace's sessions. Scheduled runs are not listed: their results are under Scheduled tasks. A Chat session
    /// may belong to a project that only Code lists, so every project contributes.
    private var groups: [RecentGroup] {
        guard let ownership = projectStore.sessionListingIndex() else { return [] }
        func seed(_ scope: ConversationScope, _ kind: WorkspaceGroupKind, _ title: String, _ cached: [ProjectSessionSummary],
                  project: ProjectSnapshot? = nil) -> WorkspaceGroupSeed {
            // The live catalog belongs to the live conversation's workspace and mode; everything else is the index.
            let live = activeScope == scope && activeMode == mode ? convo.engineSessions.filter { ownership.allows($0.id, in: scope) } : []
            return WorkspaceGroupSeed(
                scope: scope, kind: kind, title: title, subtitle: nil, updatedAt: nil,
                sessions: presentation.rows(live: live, cached: cached.filter { ownership.allows($0.sessionId, in: scope) },
                                            scope: scope, mode: mode, project: project))
        }
        let seeds = [seed(.global, .global, String(localized: "common_global"), projectStore.globalSessions)]
            + projectStore.projects.map { seed(.project($0.id), .project, $0.record.name, $0.sessions, project: $0) }
        return RecentSessionsBuilder.groups(seeds: seeds, mode: mode, query: "", pinnedAt: presentation.pinnedAt,
                                             statusFor: { presentation.host.status(sessionID: $0) })
    }

    // MARK: Body

    var body: some View {
        let groups = groups
        let selectedProject = mode == .code && needle.isEmpty ? groups.lazy.flatMap(\.sessions).first {
            $0.id == activeSession && $0.scope == activeScope && $0.pinnedAt == nil
        }?.scope.projectID : nil
        List {
            if !needle.isEmpty {
                searchResults(groups)
            } else if mode == .chat {
                chatHome(groups)
            } else {
                codeHome(RecentSessionsBuilder.codeHome(groups: groups, projects: projects, projectPinnedAt: workspacePinnedAt))
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(t.windowBg.ignoresSafeArea())
        .searchable(text: $query, prompt: Text(mode == .chat ? "drawer_search_chats_placeholder" : "home_search_code"))
        .autocorrectionDisabled()
        .navigationTitle(AppTab(mode: mode).title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        // This page is on screen before the engine may start. Asking for the sessions then would fail and leave the error
        // in the conversation; the start itself lists them.
        .onAppear { if engineReady { source.listSessions() } }
        .onChange(of: selectedProject, initial: true) { _, projectID in
            if let projectID { expanded.insert(projectID) }
        }
        .sheet(item: $orderTarget) { order in
            SessionOrderForm(order: order) { ids, moved in
                onSetOrder(order.id, ids)
                moved.forEach(onMoved)
                if needle.isEmpty, mode == .code, let projectID = order.rows.first?.scope.projectID,
                   order.rows.count > order.visible.count { showAll.insert(projectID) }
            }
        }
        .sheet(item: $renameTarget) { target in
            if let onPrepareRename {
                SessionTitleForm(target: target, prepare: onPrepareRename)
            }
        }
        .alert(archiveTarget?.title ?? "", isPresented: Binding(
            get: { archiveTarget != nil }, set: { if !$0 { archiveTarget = nil } }
        ), presenting: archiveTarget) { target in
            Button("settings_parity_archive") { archive(target) }
            Button("common_cancel", role: .cancel) {}
        } message: { _ in
            Text("home_archive_confirmation")
        }
        .alert(String(localized: "drawer_new_local_project"), isPresented: $showCreateAlert) {
            TextField("drawer_project_name_placeholder", text: $createName)
            Button("common_create") { createProject() }
                .disabled(createName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("common_cancel", role: .cancel) {}
        } message: {
            Text("drawer_workspace_saved_note")
        }
        .fileImporter(isPresented: $showFolderPicker, allowedContentTypes: [.folder], allowsMultipleSelection: false, onCompletion: importFolder)
        .accessibilityIdentifier("home.\(mode.rawValue)")
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            Button("chat_new_chat", systemImage: "square.and.pencil", action: onNewSession)
                .accessibilityIdentifier("home.new-session")
            Menu {
                if mode == .code { projectActions }
                Button("settings_linux_section_terminal", systemImage: "terminal", action: onOpenTerminal)
                    .accessibilityIdentifier("home.terminal")
                if DistributionFeatures.localApps {
                    Button("apps_title", systemImage: "square.grid.2x2", action: onOpenApps)
                        .accessibilityIdentifier("home.apps")
                } else {
                    if let url = LocalApps.market.botBrowseURL {
                        Link(destination: url) { Label("bot_market_title", systemImage: "sparkles") }
                            .accessibilityIdentifier("home.bot-market")
                    }
                    if let pending = BotMarketHandoff.pending() {
                        Button("bot_market_resume_download", systemImage: "arrow.down.circle") { onResumeBot(pending) }
                            .accessibilityIdentifier("home.bot-resume")
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
            }
            .accessibilityLabel(Text("composer_more"))
            .accessibilityIdentifier("home.more")
        }
    }

    // MARK: Chat

    @ViewBuilder private func chatHome(_ groups: [RecentGroup]) -> some View {
        if groups.isEmpty { emptyRow("drawer_no_sessions") }
        if let pinned = groups.first(where: { $0.bucket == .pinned }) {
            Section(pinned.bucket.title) {
                ForEach(pinned.sessions) { sessionRow($0) }
            }
        }
        let dated = groups.filter { $0.bucket != .pinned }
        let rows = RecentSessionsBuilder.orderedInScopes(dated.flatMap(\.sessions), orders: sessionOrders)
        let orders = RecentSessionsBuilder.ordersForRows(rows, visible: rows)
        // Date headings are misleading once a manual order spans days.
        if rows.contains(where: { sessionOrders[$0.orderKey] != nil }) {
            Section("home_sessions") {
                ForEach(rows) { row in sessionRow(row, order: orders[row.orderKey]) }
            }
        } else {
            ForEach(dated) { group in
                Section(group.bucket.title) {
                    ForEach(group.sessions) { row in sessionRow(row, order: orders[row.orderKey]) }
                }
            }
        }
    }

    // MARK: Code

    @ViewBuilder private func codeHome(_ home: CodeHome) -> some View {
        let byID = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
        if !home.pins.isEmpty {
            Section("drawer_recents_pinned") {
                ForEach(home.pins) { pin in
                    switch pin {
                    case let .project(id): if let project = byID[id] { projectRows(project, sessions: home.sessions[id] ?? [], pinned: true) }
                    case let .session(row): sessionRow(row)
                    }
                }
            }
        }
        Section("drawer_entry_projects") {
            if projects.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    Text("drawer_no_projects_detail").font(.subheadline).foregroundStyle(t.text2)
                        .accessibilityIdentifier("projects.empty")
                    Menu("drawer_new_or_import_project") { projectActions }
                        .buttonStyle(.bordered)
                }
                .padding(.vertical, 8)
                .listRowBackground(Color.clear)
            }
            ForEach(home.projects, id: \.self) { id in
                if let project = byID[id] { projectRows(project, sessions: home.sessions[id] ?? [], pinned: false) }
            }
        }
        if !home.loose.isEmpty {
            Section("home_no_project") {
                let rows = RecentSessionsBuilder.ordered(home.loose, by: sessionOrders["code:global"])
                orderedRows(rows: rows, visible: rows)
            }
        }
    }

    /// A project and, once expanded, its latest sessions. The name opens the project; the chevron expands it.
    @ViewBuilder private func projectRows(_ project: ProjectSnapshot, sessions incoming: [RecentSession], pinned: Bool) -> some View {
        let open = expanded.contains(project.id)
        HStack(spacing: 12) {
            Button { onOpenProject(project.id) } label: {
                HStack(spacing: 12) {
                    Image(systemName: "folder").foregroundStyle(t.text3).frame(width: 24).accessibilityHidden(true)
                    Text(project.record.name).font(.system(size: bodySize, weight: .medium)).foregroundStyle(t.text).lineLimit(1)
                    if pinned { pinMark }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("projects.row.\(project.id)")
            Button {
                if open { expanded.remove(project.id) } else { expanded.insert(project.id) }
            } label: {
                Image(systemName: open ? "chevron.down" : "chevron.forward")
                    .font(.footnote.weight(.semibold)).foregroundStyle(t.text3)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(Text(project.record.name))
            .accessibilityValue(open ? Text("teams_section_expanded") : Text("teams_section_collapsed"))
            .accessibilityIdentifier("projects.expand.\(project.id)")
        }
        .buttonStyle(.borderless)
        .listRowBackground(Color.clear)
        .contextMenu {
            Button(pinned ? "drawer_session_unpin" : "drawer_session_pin", systemImage: pinned ? "pin.slash" : "pin") { onToggleProjectPinned(project.id) }
        }
        if open {
            let key = "code:" + ConversationScope.project(project.id).workspaceKey
            let sessions = RecentSessionsBuilder.ordered(incoming, by: sessionOrders[key])
            let preview = RecentSessionsBuilder.projectSessionPreview(sessions, activeSession: activeSession) {
                inboxRow($0)?.isUnread == true
            }
            let showingAll = showAll.contains(project.id)
            orderedRows(rows: sessions, visible: showingAll ? sessions : preview, nested: true)
            if preview.count < sessions.count {
                Button {
                    if showingAll { showAll.remove(project.id) } else { showAll.insert(project.id) }
                } label: {
                    Group {
                        if showingAll { Text("chat_tool_show_less") }
                        else { Text("mobile_bots_show_more \(sessions.count - preview.count)") }
                    }
                    .font(.subheadline).foregroundStyle(t.accent)
                    .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                    .padding(.leading, 36)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("projects.more.\(project.id)")
            }
            Button { onOpenProject(project.id) } label: {
                Text("home_all_sessions").font(.subheadline).foregroundStyle(t.accent)
                    .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                    .padding(.leading, 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowBackground(Color.clear)
            .accessibilityIdentifier("projects.all.\(project.id)")
        }
    }

    @ViewBuilder private var projectActions: some View {
        Button("drawer_new_local_project", systemImage: "folder.badge.plus") {
            createName = ""
            showCreateAlert = true
        }
        .accessibilityIdentifier("projects.create")
        Button("drawer_import_folder", systemImage: "square.and.arrow.down") { showFolderPicker = true }
    }

    // MARK: Search

    @ViewBuilder private func searchResults(_ groups: [RecentGroup]) -> some View {
        let found = mode == .code
            ? RecentSessionsBuilder.sortedProjects(projects, pinnedAt: workspacePinnedAt).filter { $0.record.name.localizedStandardContains(needle) } : []
        let pins = groups.filter { $0.bucket == .pinned }.flatMap(\.sessions).filter { $0.matchesSearch(needle) }
        let rows = RecentSessionsBuilder.orderedInScopes(groups.filter { $0.bucket != .pinned }.flatMap(\.sessions),
                                                         orders: sessionOrders)
        let sessions = rows.filter { $0.matchesSearch(needle) }
        if found.isEmpty && sessions.isEmpty && pins.isEmpty { emptyRow("drawer_no_match") }
        if !found.isEmpty {
            Section("drawer_entry_projects") {
                ForEach(found) { project in
                    Button { onOpenProject(project.id) } label: {
                        Label(project.record.name, systemImage: "folder").foregroundStyle(t.text)
                            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Color.clear)
                    .accessibilityIdentifier("projects.row.\(project.id)")
                }
            }
        }
        if !sessions.isEmpty || !pins.isEmpty {
            Section("home_sessions") {
                ForEach(pins) { sessionRow($0) }
                orderedRows(rows: rows, visible: sessions)
            }
        }
    }

    // MARK: Rows

    private func emptyRow(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.subheadline).foregroundStyle(t.text3)
            .frame(maxWidth: .infinity).padding(.vertical, 32)
            .listRowSeparator(.hidden).listRowBackground(Color.clear)
    }

    private var pinMark: some View {
        Image(systemName: "pin.fill").font(.caption).foregroundStyle(t.text3).accessibilityLabel(Text("drawer_recents_pinned"))
    }

    private func orderedRows(rows: [RecentSession], visible: [RecentSession], nested: Bool = false) -> some View {
        let orders = RecentSessionsBuilder.ordersForRows(rows, visible: visible)
        return ForEach(visible) { row in sessionRow(row, nested: nested, order: orders[row.orderKey]) }
    }

    private func sessionRow(_ row: RecentSession, nested: Bool = false, order: SessionOrder? = nil) -> some View {
        func move(_ from: Int, _ to: Int) {
            guard let order, let ids = RecentSessionsBuilder.reorderedSessionIDs(order.rows, visible: order.visible,
                                                                                from: from, to: to) else { return }
            onSetOrder(order.id, ids)
            onMoved(row)
            if nested, let id = row.scope.projectID, order.rows.count > order.visible.count { showAll.insert(id) }
        }
        let active = row.scope == activeScope && row.id == activeSession
        let read = inboxRow(row)
        let other: SessionMode = row.mode == .chat ? .code : .chat
        let projectID = nested ? nil : row.scope.projectID
        return VStack(alignment: .leading, spacing: 0) {
            Button { onOpenSession(row.scope, row.mode, row.id, row.transcriptPath) } label: {
                HStack(spacing: 8) {
                    if read?.isUnread == true {
                        Circle().fill(t.accent).frame(width: 7, height: 7).accessibilityHidden(true)
                    }
                    if row.draftPreview != nil { Image(systemName: "square.and.pencil").foregroundStyle(t.text3) }
                    Text(row.displayTitle)
                        .font(.system(size: nested ? max(12, bodySize - 2) : bodySize,
                                      weight: read?.isUnread == true ? .semibold : (active ? .medium : .regular)))
                        .foregroundStyle(t.text).lineLimit(1)
                    if row.pinnedAt != nil { pinMark }
                    Spacer(minLength: 4)
                    trailing(row)
                }
                .frame(minHeight: projectID == nil ? 40 : 30)
                .contentShape(Rectangle())
            }
            .accessibilityAddTraits(active ? .isSelected : [])
            .accessibilityValue(Text("inbox_unread"), isEnabled: read?.isUnread == true)
            .accessibilityIdentifier("home.session.\(row.id)")
            if let projectID {
                Button { onOpenProject(projectID) } label: {
                    Text(row.workspaceName).font(.footnote).foregroundStyle(t.accent).lineLimit(1)
                        .frame(minWidth: 44, minHeight: 28, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .accessibilityIdentifier("home.session-project.\(row.id)")
            }
        }
        .buttonStyle(.borderless)
        .padding(.leading, nested ? 36 : 0)
        .listRowBackground(active ? t.selection : Color.clear)
        .contextMenu {
            Button(row.pinnedAt == nil ? "drawer_session_pin" : "drawer_session_unpin", systemImage: row.pinnedAt == nil ? "pin" : "pin.slash") {
                onToggleSessionPinned(row.id)
            }
            if let read {
                Button(read.isUnread ? "inbox_mark_read" : "inbox_mark_unread",
                       systemImage: read.isUnread ? "envelope.open" : "envelope.badge") {
                    guard inboxRow(row) == read else { return }
                    if read.isUnread { inbox.markRead([read]) } else { inbox.markUnread([read]) }
                }
            }
            if let order, order.visible.count > 1, let index = order.visible.firstIndex(of: row) {
                Button("home_session_reorder", systemImage: "line.3.horizontal") { orderTarget = order }
                if index > 0 { Button("home_session_move_up", systemImage: "arrow.up") { move(index, index - 1) } }
                if index + 1 < order.visible.count {
                    Button("home_session_move_down", systemImage: "arrow.down") { move(index, index + 1) }
                }
            }
            Button(other == .chat ? "drawer_session_continue_chat" : "drawer_session_continue_code", systemImage: "arrow.triangle.branch") {
                onContinueInMode(row.scope, row.id, row.mode, other, row.transcriptPath)
            }
            if row.transcriptPath?.isEmpty == false {
                if onPrepareRename != nil {
                    Button("home_session_rename", systemImage: "pencil") { renameTarget = row }
                        .accessibilityIdentifier("home.rename.\(row.id)")
                }
                Button("settings_parity_archive", systemImage: "archivebox") { archiveTarget = row }
                    .accessibilityIdentifier("home.archive.\(row.id)")
            }
        }
    }

    private func inboxRow(_ session: RecentSession) -> InboxRow? {
        guard inboxProjection.account == inbox.uid, let source = inboxProjection.sourceID else { return nil }
        let ref = InboxRef(kind: .assistant, sourceId: source, conversationId: canonicalSessionID(session.id), generation: 1)
        guard let entry = inboxProjection.sessions[ref.key], let row = inbox.row(inbox.localAssistantRef(ref)),
              session.matchesInboxEntry(entry, row: row) else { return nil }
        return row
    }

    private func archive(_ session: RecentSession) {
        guard let path = session.transcriptPath, !path.isEmpty else { return }
        let expected = SessionOwnerEvidence(scope: session.scope, mode: session.mode, transcriptPath: path)
        Task { @MainActor in
            do {
                try await projectStore.setSessionArchived(projectId: session.scope.projectID, sessionId: session.id,
                                                          archived: true, expected: expected)
            } catch {
                projectStore.errorMessage = error.localizedDescription
            }
        }
    }

    @ViewBuilder private func trailing(_ row: RecentSession) -> some View {
        switch row.status {
        case .idle: Text(row.relativeTime).font(.caption).foregroundStyle(t.text3)
        case .running: Text("chat_status_running").font(.caption.weight(.medium)).foregroundStyle(t.accent)
        case .awaitingConfirmation: Text("drawer_status_awaiting").font(.caption.weight(.semibold)).foregroundStyle(t.statusTesting)
        }
    }

    // MARK: New projects

    private func createProject() {
        let name = createName
        Task { @MainActor in
            do { onOpenProject(try await projectStore.createInternal(name: name, mode: mode).id) }
            catch { projectStore.errorMessage = error.localizedDescription }
        }
    }

    private func importFolder(_ result: Result<[URL], Error>) {
        switch result {
        case let .success(urls):
            guard let url = urls.first else { return }
            Task { @MainActor in
                do { onOpenProject(try await projectStore.importExternal(name: url.lastPathComponent, directoryURL: url, mode: mode).id) }
                catch { projectStore.errorMessage = error.localizedDescription }
            }
        case let .failure(error):
            projectStore.errorMessage = error.localizedDescription
        }
    }
}

private struct SessionTitleForm: View {
    @Environment(\.dismiss) private var dismiss
    let target: RecentSession
    let prepare: PrepareSessionMetadata
    @State private var draft: String
    @State private var edit: SessionMetadataEdit?
    @State private var saving = false
    @State private var failed = false

    init(target: RecentSession, prepare: @escaping PrepareSessionMetadata) {
        self.target = target
        self.prepare = prepare
        _draft = State(initialValue: target.title)
    }

    var body: some View {
        let title = normalizedSessionTitle(draft)
        NavigationStack {
            Form {
                TextField("home_session_rename", text: $draft)
                    .disabled(saving)
                    .accessibilityIdentifier("home.rename.input")
                if failed {
                    Text("home_session_rename_failed").foregroundStyle(.red)
                } else if title == nil {
                    Text("home_session_title_invalid").foregroundStyle(.red)
                }
            }
            .navigationTitle("home_session_rename")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_cancel") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("common_save") {
                        guard !saving, let edit, let title else { return }
                        saving = true
                        Task { @MainActor in
                            defer { saving = false }
                            do {
                                try await edit(title)
                                dismiss()
                            } catch {
                                failed = true
                            }
                        }
                    }
                    .disabled(saving || edit == nil || title == nil || title == target.title)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(saving)
        .task {
            do { edit = try await prepare(target) }
            catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private struct SessionOrderForm: View {
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [RecentSession]
    @State private var moved: [RecentSession] = []
    let order: SessionOrder
    let save: ([String], [RecentSession]) -> Void

    init(order: SessionOrder, save: @escaping ([String], [RecentSession]) -> Void) {
        self.order = order
        self.save = save
        _rows = State(initialValue: order.visible)
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(rows) { row in
                    Text(row.displayTitle).lineLimit(1)
                        .accessibilityIdentifier("home.order.\(row.id)")
                }
                .onMove { offsets, destination in
                    guard offsets.count == 1, let index = offsets.first, rows.indices.contains(index),
                          (0...rows.count).contains(destination) else { return }
                    let to = destination > index ? destination - 1 : destination
                    guard to != index else { return }
                    let row = rows.remove(at: index)
                    rows.insert(row, at: to)
                    moved.removeAll { $0.id == row.id }
                    moved.append(row)
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("home_session_reorder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("common_save") {
                        guard let ids = order.reorderedIDs(rows) else { return }
                        save(ids, moved)
                        dismiss()
                    }.disabled(rows == order.visible)
                }
            }
        }
    }
}
