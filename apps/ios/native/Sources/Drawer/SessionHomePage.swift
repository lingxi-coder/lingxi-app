import SwiftUI
import UniformTypeIdentifiers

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
    let sessionPinnedAt: [String: Date]
    /// Pin time per workspace key (`project.<id>`).
    let workspacePinnedAt: [String: Date]
    let statusForSession: (String) -> RecentStatus
    let onNewSession: () -> Void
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
    @State private var createName = ""
    @State private var showCreateAlert = false
    @State private var showFolderPicker = false

    /// Sessions shown under an expanded project; the rest are on its page.
    static let expandedRows = 3

    init(
        mode: SessionMode,
        projectStore: ProjectStore,
        activeScope: ConversationScope,
        activeMode: SessionMode,
        activeSession: String,
        source: any ConversationSource,
        engineReady: Bool,
        sessionPinnedAt: [String: Date],
        workspacePinnedAt: [String: Date],
        statusForSession: @escaping (String) -> RecentStatus,
        onNewSession: @escaping () -> Void,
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
        self.sessionPinnedAt = sessionPinnedAt
        self.workspacePinnedAt = workspacePinnedAt
        self.statusForSession = statusForSession
        self.onNewSession = onNewSession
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
        func seed(_ scope: ConversationScope, _ kind: WorkspaceGroupKind, _ title: String, _ cached: [ProjectSessionSummary]) -> WorkspaceGroupSeed {
            // The live catalog belongs to the live conversation's workspace and mode; everything else is the index.
            let live = activeScope == scope && activeMode == mode ? convo.engineSessions.filter { ownership.allows($0.id, in: scope) } : []
            return WorkspaceGroupSeed(
                scope: scope, kind: kind, title: title, subtitle: nil, updatedAt: nil,
                sessions: WorkspaceGroupBuilder.mergedSessionRows(live: live, cached: cached.filter { ownership.allows($0.sessionId, in: scope) }))
        }
        let seeds = [seed(.global, .global, String(localized: "common_global"), projectStore.globalSessions)]
            + projectStore.projects.map { seed(.project($0.id), .project, $0.record.name, $0.sessions) }
        return RecentSessionsBuilder.groups(seeds: seeds, mode: mode, query: query, pinnedAt: sessionPinnedAt, statusFor: statusForSession)
    }

    // MARK: Body

    var body: some View {
        let groups = groups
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
        ForEach(groups) { group in
            Section(group.bucket.title) {
                ForEach(group.sessions) { sessionRow($0) }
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
                ForEach(home.loose) { sessionRow($0) }
            }
        }
    }

    /// A project and, once expanded, its latest sessions. The name opens the project; the chevron expands it.
    @ViewBuilder private func projectRows(_ project: ProjectSnapshot, sessions: [RecentSession], pinned: Bool) -> some View {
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
            ForEach(sessions.prefix(Self.expandedRows)) { sessionRow($0, nested: true) }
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
            ? RecentSessionsBuilder.sortedProjects(projects, pinnedAt: [:]).filter { $0.record.name.localizedStandardContains(needle) } : []
        let sessions = groups.flatMap(\.sessions)
        if found.isEmpty && sessions.isEmpty { emptyRow("drawer_no_match") }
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
        if !sessions.isEmpty {
            Section("home_sessions") { ForEach(sessions) { sessionRow($0) } }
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

    private func sessionRow(_ row: RecentSession, nested: Bool = false) -> some View {
        let active = row.scope == activeScope && row.id == activeSession
        let other: SessionMode = row.mode == .chat ? .code : .chat
        let projectID = nested ? nil : row.scope.projectID
        return VStack(alignment: .leading, spacing: 0) {
            Button { onOpenSession(row.scope, row.mode, row.id, row.transcriptPath) } label: {
                HStack(spacing: 8) {
                    Text(row.title)
                        .font(.system(size: nested ? max(12, bodySize - 2) : bodySize,
                                      weight: active ? .medium : .regular))
                        .foregroundStyle(t.text).lineLimit(1)
                    if row.pinnedAt != nil { pinMark }
                    Spacer(minLength: 4)
                    trailing(row)
                }
                .frame(minHeight: projectID == nil ? 40 : 30)
                .contentShape(Rectangle())
            }
            .accessibilityAddTraits(active ? .isSelected : [])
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
            Button(other == .chat ? "drawer_session_continue_chat" : "drawer_session_continue_code", systemImage: "arrow.triangle.branch") {
                onContinueInMode(row.scope, row.id, row.mode, other, row.transcriptPath)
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
