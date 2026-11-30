import SwiftUI

/// The root of the Teams tab (spec §6.1): the conversations of the selected team in three collapsible
/// groups, with the unread state, a one-line preview and the time of each. The data is the selected team's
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
        let members: [TeamMember]
        let bots: [TeamBotCard]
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
        let labels = Dictionary(all.map { ($0.id, TeamsListLogic.conversationLabel($0, members: members, uid: uid, bots: bots, strings: strings)) }, uniquingKeysWith: { first, _ in first })
        let context = Context(model: model, strings: strings, members: members, bots: bots, labels: labels, online: model.map { !$0.offline } ?? false)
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
                if let model, !model.tasks.isEmpty {
                    Section("teams_recent_tasks") {
                        ForEach(model.tasks) { task in
                            TeamTaskCard(task: task, botName: bots.first { $0.sharedBotId == task.sharedBotId }?.name ?? strings.bot, viewer: TeamMemberRef(uid: uid, generation: team.generation),
                                         maintainer: bots.first { $0.sharedBotId == task.sharedBotId }?.maintainer,
                                         cards: bots, tasks: model.tasks,
                                         recipientName: task.wait.flatMap { wait in members.first { $0.uid == wait.recipient.uid }?.displayName } ?? strings.member)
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
                    HStack { Spacer(); ProgressView(); Spacer() }
                        .listRowSeparator(.hidden)
                        .accessibilityLabel(Text("teams_loading"))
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
            }
            .listStyle(.plain)
            .searchable(text: $query, prompt: Text("teams_search_placeholder"))
            .safeAreaInset(edge: .top, spacing: 0) { banners }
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
        .navigationTitle("teams_title")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { teamChip }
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
        let preview = TeamsListLogic.conversationPreview(conversation, uid: uid, strings: strings) { last in
            if last.authorKind == "task", let name = last.authorTaskName { return name }
            if last.authorKind == "shared_bot" {
                let name = context.bots.first { $0.sharedBotId == last.authorSharedBotId }?.name ?? ""
                return name.isEmpty ? strings.bot : name
            }
            let name = context.members.first { $0.uid == last.authorUid }?.displayName ?? ""
            return name.isEmpty ? strings.member : name
        }
        let participants = TeamsListLogic.conversationParticipants(conversation, members: context.members, bots: context.bots, uid: uid, strings: strings)
        return Button {
            onOpen(conversation.id)
        } label: {
            TeamConversationRow(
                conversation: conversation, label: label, preview: preview, unread: unread, participants: participants,
                time: TeamsTimeText.listTime(atMs: conversation.lastMessage?.atMs, locale: locale))
        }
        .buttonStyle(.plain)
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

/// One conversation in the list: the lead, the label and time, the preview and the unread badge. Unread
/// rows have a bold label and preview.
struct TeamConversationRow: View {
    let conversation: TeamMessageConversation
    let label: String
    let preview: String
    let unread: InboxUnread
    let participants: [TeamIdentity]
    let time: String

    var body: some View {
        HStack(spacing: 12) {
            ConversationLead(conversation: conversation, label: label, participants: participants, size: 40)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(label)
                        .font(.body.weight(unread.isUnread ? .bold : .regular))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(time).font(.caption).foregroundStyle(unread.isUnread ? Color.primary : Color.secondary)
                }
                HStack(alignment: .center, spacing: 8) {
                    Text(preview)
                        .font(.subheadline.weight(unread.isUnread ? .semibold : .regular))
                        .foregroundStyle(unread.isUnread ? Color.primary : Color.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    TeamsUnreadBadge(count: unread.count, manual: unread.manual)
                }
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
