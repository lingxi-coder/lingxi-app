import SwiftUI
import UniformTypeIdentifiers

/// The root of the Teams tab (spec §6.1): the conversations of the selected team in three collapsible
/// groups, with the unread state, a message preview and the time of each. The data is the selected team's
/// `TeamMessagingModel`; the rules (grouping, order, labels, previews, search) are `TeamsListLogic`.
struct TeamsListView: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let uid: String
    let team: TeamSummary
    /// The conversation open beside the list (wide layout); highlighted. Empty on phones.
    var selectedConversation = ""
    /// Increases when the tab is tapped again at its root.
    var scrollToTop = 0
    var teamSwitcherBelowTitle = false
    let onOpen: (String) -> Void
    let onSwitchTeam: () -> Void
    /// Opens the details of the team (members, invites, Bots): from the team menu of the toolbar, as from the switcher.
    let onDetails: () -> Void
    let onNew: (TeamsSheet) -> Void

    @State private var query = ""
    private static let topID = "teams.list.top"

    @MainActor
    private struct Context {
        let model: TeamMessagingModel?
        let strings: TeamsListStrings
        let roster: TeamsListLogic.Roster
        let labels: [String: String]
        let online: Bool
        func unread(_ conversation: TeamMessageConversation) -> InboxUnread { model?.unread(of: conversation) ?? InboxUnread() }
    }

    private func open(_ bot: TeamBotCard, example: String? = nil) {
        Task {
            if let id = await workspace.openBotDM(bot, example: example) { onOpen(id) }
        }
    }

    var body: some View {
        let model = workspace.messaging
        let strings = TeamsListStrings.current
        let members = workspace.directory
        let bots = model?.bots ?? []
        let memberBots = TeamBotMemberRules.directory(bots)
        let all = model?.listedConversations ?? []
        let roster = TeamsListLogic.Roster(members: members, bots: bots)
        let labels = TeamsListLogic.conversationLabels(all, roster: roster, uid: uid, strings: strings)
        let context = Context(model: model, strings: strings, roster: roster, labels: labels, online: model.map { !$0.offline } ?? false)
        let visible = all.filter { TeamsListLogic.conversationMatches(label: labels[$0.id] ?? "", query: query) }
        let groups = TeamsListLogic.groupConversations(visible, uid: uid)
        let ready = model?.directoryReady ?? false
        return ScrollViewReader { proxy in
            List {
                Color.clear.frame(height: 1)
                    .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
                    .id(Self.topID)
                    .accessibilityHidden(true)
                // The team's shared Bots (U1: "Bots", never "Assistants"). A paused Bot stays in the directory, so its state can be read; it opens
                // the chat the viewer already has with it, if any. The Bot's own lines (state, what it can do, the quota, example requests) are
                // `TeamBotMemberInfo`, the member-safe projection.
                if !memberBots.isEmpty {
                    Section("remote_bots") {
                        ForEach(memberBots) { bot in
                            VStack(alignment: .leading, spacing: 8) {
                                let history = TeamsListLogic.findBotDm(all, uid: uid, sharedBotId: bot.sharedBotId, bots: bots)
                                Button {
                                    // Opens the DM the viewer already has with the Bot, and creates one only when there is none.
                                    if bot.selectable { open(bot) } else if let history { onOpen(history.id) }
                                } label: {
                                    HStack(spacing: 12) {
                                        AgentAvatar(agentID: bot.avatarId, size: 40)
                                        Text(bot.name).font(.body.weight(.semibold))
                                    }
                                    .padding(.vertical, 4)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.borderless)
                                .disabled(workspace.messageBusy || (!bot.selectable && history == nil))
                                .accessibilityIdentifier("teams.assistant.\(bot.sharedBotId)")
                                TeamBotMemberInfo(bot: bot, cards: bots, unverified: model?.botsUnverified == true)
                                TeamBotExamplesHint(bot: bot)
                                ForEach(bot.memberExamples, id: \.self) { example in
                                    Button { open(bot, example: example) } label: {
                                        Label(example, systemImage: "text.bubble").font(.subheadline).minimumHitTarget(minWidth: 0, alignment: .leading)
                                    }
                                    .buttonStyle(.borderless)
                                    .disabled(workspace.messageBusy || !bot.selectable)
                                    .accessibilityIdentifier("teams.assistant.example.\(bot.sharedBotId)")
                                }
                            }
                        }
                    }
                }
                if let model, query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, ready, !model.revoked {
                    Section("teams_recent_tasks") {
                        TeamTaskReportExport(model: model, team: team, viewer: uid)
                            .id("\(uid):\(team.id):\(team.generation)")
                        ForEach(model.tasks) { task in
                            let bot = roster.bot(task.sharedBotId)
                            VStack(alignment: .leading, spacing: 4) {
                                TeamTaskCard(task: task, botName: bot?.name ?? strings.bot, viewer: TeamMemberRef(uid: uid, generation: team.generation),
                                             maintainer: bot?.maintainer,
                                             cards: bots, tasks: model.tasks,
                                             recipientName: task.wait.flatMap { wait in roster.memberName(wait.recipient.uid) } ?? strings.member)
                                if labels[task.conversationId] != nil, task.conversationId != selectedConversation {
                                    Button("inbox_open_conversation") { onOpen(task.conversationId) }
                                        .buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                }
                ForEach((model?.cache?.commands ?? []).filter { $0.error != nil }) { command in
                    VStack(alignment: .leading, spacing: 0) {
                        Text(LocalizedStringKey(TeamsErrors.key(command.error ?? "INVALID_INPUT"))).font(.caption).foregroundStyle(.secondary)
                        Button {
                            Task { await workspace.run { try await model?.discardCommand(command.id) } }
                        } label: {
                            Text("teams_message_discard").font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
                        }
                        .buttonStyle(.borderless)
                    }
                }
                if let creation = model?.cache?.creation { creationRow(creation) }
                if !ready && all.isEmpty && (model?.error.isEmpty ?? true) {
                    ProgressView("teams_loading")
                        .frame(maxWidth: .infinity).padding(.vertical, 16)
                        .listRowSeparator(.hidden)
                } else if all.isEmpty && model?.cache?.creation == nil {
                    emptyState.listRowSeparator(.hidden).listRowBackground(Color.clear)
                } else if visible.isEmpty {
                    TeamsStateView(systemImage: "magnifyingglass", title: "teams_no_matches")
                        .listRowSeparator(.hidden).listRowBackground(Color.clear)
                } else {
                    section(.channels, "teams_group_channels", groups.channels, context)
                    section(.direct, "teams_group_direct", groups.direct, context)
                    section(.bots, "teams_group_bot_chats", groups.botDirect, context)
                }
                if let model, model.hasMoreConversations {
                    Button("teams_live_load_more") { model.loadMoreConversations() }
                        .disabled(model.loadingMoreConversations)
                        .accessibilityIdentifier("teams.conversations.more")
                }
            }
            .listStyle(.plain)
            .searchable(text: $query, prompt: Text("teams_search_placeholder"))
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    if teamSwitcherBelowTitle {
                        teamChip
                            .buttonStyle(.plain)
                            .padding(.horizontal, 16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(.background)
                    }
                    banners
                }
            }
            .refreshable {
                await workspace.refresh()
                workspace.messaging?.refresh()
            }
            .onChange(of: scrollToTop) { _, _ in
                withAnimation(.lxMotion(reduceMotion)) { proxy.scrollTo(Self.topID, anchor: .top) }
            }
        }
        .sheet(item: Binding(get: { workspace.messaging?.artifact }, set: { if $0 == nil { workspace.messaging?.closeArtifact() } })) { artifact in
            TeamArtifactViewer(artifact: artifact, model: workspace.messaging, members: workspace.directory) { workspace.messaging?.closeArtifact() }
        }
        .toolbar {
            if !teamSwitcherBelowTitle {
                ToolbarItem(placement: .topBarLeading) { teamChip }
            }
            ToolbarItem(placement: .topBarTrailing) {
                let model = workspace.messaging
                let error = model?.error ?? ""
                let offline = model?.directoryReady == true && model?.fromCache == true
                Menu {
                    if !error.isEmpty || offline {
                        Text(error.isEmpty ? "teams_messages_offline" : LocalizedStringKey(TeamsErrors.key(error)))
                        Button("teams_reconnect", systemImage: "arrow.clockwise") { workspace.reconnect() }
                    }
                    Button { onDetails() } label: { Label("teams_team_details", systemImage: "person.2") }
                } label: {
                    Image(systemName: !error.isEmpty ? "exclamationmark.circle" : offline ? "wifi.slash" : "ellipsis.circle")
                }
                .accessibilityLabel(Text(!error.isEmpty ? LocalizedStringKey(TeamsErrors.key(error)) : offline ? "teams_offline_title" : "teams_team_menu"))
                .accessibilityIdentifier("teams.menu")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    NewConversationItems(onNew: onNew)
                } label: {
                    Image(systemName: "square.and.pencil")
                }
                .disabled(workspace.messaging == nil)
                .accessibilityLabel(Text("teams_conversation_new"))
                .accessibilityIdentifier("teams.compose")
            }
        }
        .accessibilityIdentifier("teams.list")
    }

    /// The selected team and the way to another (spec §6.2): its name, a chevron, and the unread count of
    /// the other teams.
    private var teamChip: some View {
        let others = workspace.unreadByTeam.reduce(InboxUnread()) { $1.key == team.id ? $0 : $0 + $1.value }
        return Button(action: onSwitchTeam) {
            HStack(spacing: 6) {
                TeamAvatar(teamID: team.id, name: team.name, size: 20)
                Text(team.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                TeamsUnreadBadge(count: others.count, manual: others.manual)
            }
            .minimumHitTarget(alignment: .leading)
        }
        .accessibilityLabel(Text(verbatim: team.name))
        .accessibilityValue(others.isUnread ? Text("teams_other_unread") : Text(verbatim: ""))
        .accessibilityHint(Text("teams_switch_team"))
        .accessibilityIdentifier("teams.chip")
    }

    // MARK: Banners and states

    @ViewBuilder
    private var banners: some View {
        VStack(spacing: 0) {
            if let model = workspace.messaging {
                if !workspace.actionError.isEmpty, workspace.actionError != model.error {
                    TeamsBanner(kind: .error, title: LocalizedStringKey(TeamsErrors.key(workspace.actionError)), actionTitle: "common_close") { workspace.clearActionError() }
                }
            }
        }
    }

    private var emptyState: some View {
        TeamsStateView(systemImage: "bubble.left.and.bubble.right", title: "teams_no_conversations", message: "teams_no_conversations_hint") {
            Menu {
                NewConversationItems(onNew: onNew)
            } label: {
                Text("teams_conversation_new")
            }
            .buttonStyle(.borderedProminent)
            .disabled(workspace.messaging?.offline ?? true)
        }
    }

    /// A conversation that was created on this device and is not confirmed yet.
    private func creationRow(_ creation: TeamMessageCreation) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(creation.title).font(.body.weight(.semibold)).lineLimit(1)
            Text(LocalizedStringKey(creation.error.map(TeamsErrors.key) ?? (creation.attempted == true ? "teams_message_confirming" : "teams_message_pending")))
                .font(.caption).foregroundStyle(.secondary)
            Button(role: .destructive) {
                Task { await workspace.run { try await workspace.messaging?.discardCreation() } }
            } label: {
                Text("teams_message_discard").font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
            }
            .buttonStyle(.borderless)
            .disabled((creation.attempted == true && creation.error == nil) || (creation.leaseUntil ?? 0) > Date().timeIntervalSince1970 * 1000)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
    }

    // MARK: Sections and rows

    @ViewBuilder
    private func section(_ kind: TeamsSection, _ title: LocalizedStringKey, _ rows: [TeamMessageConversation], _ context: Context) -> some View {
        if !rows.isEmpty {
            let collapsed = workspace.collapsed.contains(kind)
            Section {
                if !collapsed {
                    ForEach(rows) { conversation in
                        row(conversation, context)
                    }
                }
            } header: {
                Button {
                    withAnimation(.lxMotion(reduceMotion, .easeInOut(duration: 0.2))) { workspace.toggleSection(kind) }
                } label: {
                    HStack(spacing: 8) {
                        Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).textCase(nil)
                        Spacer()
                        if collapsed {
                            let unread = rows.reduce(InboxUnread()) { $0 + context.unread($1) }
                            TeamsUnreadBadge(count: unread.count, manual: unread.manual)
                        }
                        Image(systemName: "chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .rotationEffect(.degrees(collapsed ? -90 : 0))
                            .accessibilityHidden(true)
                    }
                    .minimumHitTarget(minWidth: 0)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(.isHeader)
                .accessibilityValue(Text(collapsed ? "teams_section_collapsed" : "teams_section_expanded"))
                .accessibilityHint(Text(collapsed ? "teams_section_expand" : "teams_section_collapse"))
                .accessibilityIdentifier("teams.section.\(kind.rawValue)")
            }
        }
    }

    private func row(_ conversation: TeamMessageConversation, _ context: Context) -> some View {
        let label = context.labels[conversation.id] ?? ""
        let unread = context.unread(conversation)
        let strings = context.strings
        let preview = TeamsListLogic.conversationPreviewParts(conversation, uid: uid, strings: strings) { last in
            if last.authorKind == "task", let name = last.authorTaskName { return name }
            if last.authorKind == "shared_bot" {
                let name = context.roster.bot(last.authorSharedBotId)?.name ?? ""
                return name.isEmpty ? strings.bot : name
            }
            let name = context.roster.memberName(last.authorUid) ?? ""
            return name.isEmpty ? strings.member : name
        }
        return Button {
            onOpen(conversation.id)
        } label: {
            ConversationListRow(title: label, preview: preview,
                                time: TeamsTimeText.listTime(atMs: conversation.lastMessage?.atMs, locale: locale), unread: unread.isUnread) {
                if conversation.kind == "channel" || conversation.kind == "group" {
                    PersonAvatar(id: conversation.id, name: label, size: 56)
                } else {
                    let participants = TeamsListLogic.conversationParticipants(conversation, roster: context.roster, uid: uid, strings: strings)
                    ConversationLead(conversation: conversation, label: label, participants: participants, size: 56)
                }
            } badges: {
                TeamsUnreadBadge(count: unread.count, manual: unread.manual, color: .conversationUnread)
            }
        }
        .buttonStyle(ConversationRowButtonStyle())
        .listRowBackground(conversation.id == selectedConversation ? Color.accentColor.opacity(0.12) : Color.clear)
        .accessibilityAddTraits(conversation.id == selectedConversation ? .isSelected : [])
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if unread.isUnread && context.online {
                Button("teams_mark_read", systemImage: "checkmark.circle") {
                    Task { await workspace.markRead(conversation.id) }
                }
                .tint(.accentColor)
            }
        }
        .accessibilityIdentifier("teams.row.\(conversation.id)")
    }
}

private struct TaskReportFile: FileDocument {
    static var readableContentTypes: [UTType] { [.json, .commaSeparatedText] }
    let bytes: Data
    init(bytes: Data) { self.bytes = bytes }
    init(configuration: ReadConfiguration) throws { bytes = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: bytes) }
}

private struct TeamTaskReportExport: View {
    let model: TeamMessagingModel
    let team: TeamSummary
    let viewer: String
    @State private var generating: Task<Void, Never>?
    @State private var document: TaskReportFile?
    @State private var contentType: UTType = .json
    @State private var exporting = false
    @State private var errorKey: String?

    var body: some View {
        DisclosureGroup("teams_report_export") {
            Text("teams_report_intro").font(.caption).foregroundStyle(.secondary)
            if generating != nil { ProgressView("teams_report_generating") }
            if let errorKey { Text(LocalizedStringKey(errorKey)).font(.caption).foregroundStyle(.red) }
            HStack {
                Button("JSON") { export(csv: false) }
                Button("CSV") { export(csv: true) }
            }
            .buttonStyle(.borderless)
            .disabled(generating != nil || exporting || model.offline || model.revoked)
        }
        .fileExporter(isPresented: $exporting, document: document, contentType: contentType, defaultFilename: "my-task-summaries") { result in
            if case .failure = result { errorKey = "teams_error_sync_failed" }
            document = nil
        }
        .onDisappear { generating?.cancel(); generating = nil }
    }

    private func export(csv: Bool) {
        guard generating == nil, !exporting, !model.offline, !model.revoked else { return }
        errorKey = nil
        generating = Task { @MainActor in
            do {
                let data = try await model.taskReport(team: team, viewer: viewer, csv: csv)
                try Task.checkCancellation()
                contentType = csv ? .commaSeparatedText : .json
                document = TaskReportFile(bytes: data)
                exporting = true
            } catch {
                guard !Task.isCancelled else { return }
                let code = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                errorKey = code == "TASK_REPORT_CURSOR_LOOP" ? "teams_report_cursor_loop" : TeamsErrors.key(code)
            }
            generating = nil
        }
    }
}
