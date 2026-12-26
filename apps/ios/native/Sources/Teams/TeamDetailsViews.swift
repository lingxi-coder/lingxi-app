import SwiftUI

/// The details of one conversation (spec §6.3): who is in it, and for a Bot DM whose Bot it is and who can read
/// it. A sheet over the conversation, opened from the info button in its header.
struct TeamConversationDetailsSheet: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    @Environment(InboxStore.self) private var inbox
    @State private var leaving = false
    @State private var leaveGeneration: Int?
    @State private var leaveError: LocalizedStringKey?
    /// The Chat and auto-reply revision a change was sent from: the switches wait until the listener brings the next
    /// revision, since another toggle before then would send the old one and conflict.
    @State private var autoReplySent: String?
    /// The Bots the service said this person does not maintain after all: their log is not offered again.
    @State private var triageDenied: Set<String> = []
    let conversationID: String
    /// In the wide layout the details are a side pane: Close replaces Done and calls this instead of dismissing a sheet.
    var onClose: (() -> Void)?

    var body: some View {
        NavigationStack {
            Group {
                if let context = TeamConversationContext.make(workspace: workspace, conversationID: conversationID) {
                    details(context)
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationTitle("teams_conversation_details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(onClose == nil ? "common_done" : "common_close") { if let onClose { onClose() } else { dismiss() } }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("teams.conversation.details")
    }

    /// One participant: a person (with their team role) or a Bot (with its card, when it is known).
    private struct Participant: Identifiable {
        let id: String
        let identity: TeamIdentity
        let card: TeamBotCard?
        let role: String?
    }

    /// Everyone in the conversation in the order of `TeamsListLogic.conversationParticipants`: other people, Bots,
    /// then the viewer. A channel without a participant list is open to the whole team.
    private func participants(_ context: TeamConversationContext) -> [Participant] {
        let conversation = context.conversation
        let identities = TeamsListLogic.conversationParticipants(conversation, members: context.members, bots: context.bots, uid: context.uid, strings: context.strings)
        let role = { (uid: String) in context.members.first { $0.uid == uid }?.role }
        if identities.isEmpty && conversation.kind == "channel" {
            return context.members.map { member in
                let name = member.displayName.isEmpty ? context.strings.member : member.displayName
                return Participant(id: "user:" + member.uid, identity: TeamIdentity(kind: .user, id: member.uid, name: name, isSelf: member.uid == context.uid), card: nil, role: member.role)
            }
        }
        let sharedBotIds = conversation.participants.filter { $0.hasPrefix("shared_bot:") }
        var nextBot = 0
        var result: [Participant] = []
        for identity in identities {
            if identity.kind == .bot {
                let key = nextBot < sharedBotIds.count ? sharedBotIds[nextBot] : identity.id
                nextBot += 1
                result.append(Participant(id: key, identity: identity, card: context.card(forKey: identity.id), role: nil))
            } else {
                result.append(Participant(id: "user:" + identity.id, identity: identity, card: nil, role: role(identity.id)))
            }
        }
        return result
    }

    /// The switches wait until the listener brings the next revision, since another change before then would send the old one and conflict.
    private func autoReplyLocked(_ context: TeamConversationContext) -> Bool {
        context.model.offline || workspace.messageBusy || autoReplySent == "\(context.conversation.id)#\(context.conversation.autoReply?.revision ?? 0)"
    }

    /// One of the two settings that are not a Bot's switch changes: sent with the Bots as they stand, and only the setting that changed.
    private func changeAutoReply(_ context: TeamConversationContext, maxReplies: Int? = nil, humanMentions: String? = nil) {
        let conversation = context.conversation
        let auto = TeamAutoReply.bots(conversation, cards: context.bots, uid: context.uid)
        let targets = TeamAutoReply.targets(auto.bots, on: auto.on, kept: auto.kept)
        let revision = conversation.autoReply?.revision ?? 0
        autoReplySent = "\(conversation.id)#\(revision)"
        Task { if await !workspace.run({ try await context.model.setConversationAutoReply(conversation.id, channelGeneration: context.channelAdmission, expectedRevision: revision, targets: targets, maxReplies: maxReplies, humanMentions: humanMentions) }) { autoReplySent = nil } }
    }

    private func details(_ context: TeamConversationContext) -> some View {
        let conversation = context.conversation
        let model = context.model
        let people = participants(context)
        let unread = model.unread(of: conversation)
        let participantsForLead = TeamsListLogic.conversationParticipants(conversation, members: context.members, bots: context.bots, uid: context.uid, strings: context.strings)
        let auto = TeamAutoReply.bots(conversation, cards: context.bots, uid: context.uid)
        return List {
            Section {
                HStack(spacing: 14) {
                    ConversationLead(conversation: conversation, label: context.label, participants: participantsForLead, size: 56)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(context.label).font(.title3.weight(.semibold))
                        if let subtitle = context.subtitle { Text(subtitle).font(.subheadline).foregroundStyle(.secondary) }
                    }
                }
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
            }
            Section {
                NavigationLink("teams_data_permissions") {
                    TeamDataPermissions(model: model, conversation: conversation.id, person: context.userName,
                                        scope: context.team.name + " · " + context.label)
                }.accessibilityIdentifier("teams.details.data.permissions")
            }
            if conversation.kind == "channel", let team = workspace.team {
                let grant = NativeDuties.channelGrant(conversation, team: team, uid: context.uid)
                let maintainer = context.bots.contains { bot in
                    bot.maintainer.uid == context.uid && bot.maintainer.generation == team.generation
                        && conversation.participants.contains("shared_bot:" + bot.sharedBotId)
                }
                Section {
                    if !conversation.channelDescription.isEmpty { Text(conversation.channelDescription) }
                    let ref = InboxRef(kind: .team, sourceId: team.id, conversationId: conversation.id, generation: team.generation)
                    if let row = inbox.row(ref) { InboxChannelNotificationMenu(row: row) }
                    if grant?.duties.isEmpty == false || grant?.delegate == true || team.hasDuty("assignChannelDuties") || maintainer {
                        NavigationLink("teams_settings_manage_channel") {
                            ChannelManagementPage(team: team, conversation: conversation,
                                bots: context.bots.filter { conversation.participants.contains("shared_bot:" + $0.sharedBotId) })
                        }
                    }
                    if conversation.participants.contains("user:" + context.uid) {
                        Button("teams_settings_leave_channel", role: .destructive) {
                            leaveGeneration = conversation.channelGeneration(for: context.uid)
                            leaving = true
                        }
                            .confirmationDialog("teams_settings_leave_channel", isPresented: $leaving, titleVisibility: .visible) {
                                Button("teams_settings_leave_channel", role: .destructive) {
                                    guard let generation = leaveGeneration else { return }
                                    Task {
                                        do {
                                            let result = try await workspace.channel(team: team, op: "leave", fields: ["conversationId": conversation.id,
                                                "channelGeneration": generation])
                                            if result.blockedBy?.isEmpty == false { leaveError = "teams_settings_channel_bot_dependency" }
                                            else if let onClose { onClose() } else { dismiss() }
                                        } catch { leaveError = "teams_settings_channel_action_failed" }
                                    }
                                }
                            }
                    }
                    if let leaveError { Text(leaveError).foregroundStyle(.red) }
                }
            }
            if unread.isUnread {
                Section {
                    Button("teams_mark_read", systemImage: "checkmark.circle") {
                        Task { await workspace.markRead(conversation.id) }
                    }
                    .disabled(model.offline || workspace.messageBusy)
                    .accessibilityIdentifier("teams.conversation.details.markread")
                }
            }
            if conversation.kind == "bot_dm" {
                Section { TeamsNote(text: "teams_composer_note_bot_dm", systemImage: "eye") }
            } else if people.contains(where: { $0.identity.kind == .bot }) {
                Section { TeamsNote(text: "teams_new_bot_owner_note", systemImage: "eye") }
            }
            if !people.isEmpty {
                Section {
                    ForEach(people) { person in
                        row(person, context)
                    }
                } header: {
                    Text("teams_members")
                }
            }
            if !auto.bots.isEmpty {
                Section {
                    ForEach(auto.bots) { card in
                        let on = auto.on.contains(card.sharedBotId)
                        VStack(alignment: .leading, spacing: 4) {
                            Toggle(card.name, isOn: Binding(get: { on }, set: { enabled in
                                let targets = TeamAutoReply.targets(auto.bots, on: auto.on, kept: auto.kept, switching: card.sharedBotId, to: enabled)
                                let revision = conversation.autoReply?.revision ?? 0
                                autoReplySent = "\(conversation.id)#\(revision)"
                                Task { if await !workspace.run({ try await model.setConversationAutoReply(conversation.id, channelGeneration: context.channelAdmission, expectedRevision: revision, targets: targets) }) { autoReplySent = nil } }
                            }))
                            .disabled(autoReplyLocked(context) || !on && !TeamAutoReply.available(card))
                            .accessibilityIdentifier("teams.conversation.details.autoreply.\(card.sharedBotId)")
                            // Said before it is switched on: where this Chat's messages go.
                            Group {
                                if let limit = card.autoReply, TeamAutoReply.available(card) {
                                    Text("teams_auto_reply_disclosure \(context.userName(card.maintainer.uid)) \(card.name) \(limit.daily)")
                                } else {
                                    Text("teams_auto_reply_unavailable \(card.name)")
                                }
                            }
                            .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    // A group or channel also says how many of its Bots answer one message and whether a message to people alone is judged; a Bot DM has the one Bot, always the one asked.
                    if TeamAutoReply.hasRounds(conversation) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("teams_auto_reply_max_replies").font(.subheadline)
                            Picker("teams_auto_reply_max_replies", selection: Binding(get: { TeamAutoReply.maxReplies(conversation) }, set: { changeAutoReply(context, maxReplies: $0) })) {
                                ForEach(1...TeamExecutionContract.maxRepliesLimit, id: \.self) { Text(verbatim: "\($0)").tag($0) }
                            }
                            .pickerStyle(.segmented).labelsHidden()
                            .disabled(autoReplyLocked(context))
                            .accessibilityIdentifier("teams.conversation.details.maxreplies")
                            Text("teams_auto_reply_rank_note").font(.caption).foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Toggle("teams_auto_reply_human_mentions", isOn: Binding(get: { TeamAutoReply.judgesHumanMentions(conversation) }, set: { changeAutoReply(context, humanMentions: $0 ? "judge" : "quiet") }))
                                .disabled(autoReplyLocked(context))
                                .accessibilityIdentifier("teams.conversation.details.humanmentions")
                            Text("teams_auto_reply_human_mentions_hint").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                } header: {
                    Text("teams_auto_reply_title")
                } footer: {
                    Text("teams_auto_reply_note")
                }
            }
            // Next to the auto-reply control: what the Bots this person maintains decided about this Chat's messages, and why. A maintainer need not be in the Chat for it.
            let logBots = context.triageBots.filter { !triageDenied.contains($0.sharedBotId) }
            if !logBots.isEmpty {
                Section {
                    ForEach(logBots) { bot in
                        NavigationLink {
                            TeamTriageLogView(bot: bot, conversation: TeamTriageChat(id: conversation.id, title: context.label), model: model) { triageDenied.insert($0) }
                        } label: {
                            HStack(spacing: 8) {
                                Label("teams_triage_title", systemImage: "clock.arrow.circlepath")
                                if logBots.count > 1 { Spacer(minLength: 8); Text(verbatim: bot.name).foregroundStyle(.secondary).lineLimit(1) }
                            }
                        }
                        .accessibilityIdentifier("teams.conversation.details.triage.\(bot.sharedBotId)")
                    }
                }
            }
            // Next to the auto-reply control: what the Bots of this Chat may use of their maintainers' computers, here. Only for a Bot that shares something.
            if !context.limitableBots.isEmpty {
                Section {
                    NavigationLink {
                        TeamBotScopeEditor(conversationID: conversation.id)
                    } label: {
                        Label("teams_bot_scope_title", systemImage: "slider.horizontal.3")
                    }
                    .accessibilityIdentifier("teams.conversation.details.botscope")
                }
            }
        }
    }

    private func row(_ person: Participant, _ context: TeamConversationContext) -> some View {
        let identity = person.identity
        return HStack(spacing: 12) {
            IdentityAvatar(identity: identity, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(identity.name).font(.body.weight(.semibold)).lineLimit(1)
                    if identity.kind == .bot {
                        Text(context.strings.bot)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5).padding(.vertical, 1)
                            .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
                    }
                }
                if let card = person.card {
                    Text("teams_bot_owner \(context.userName(card.maintainer.uid))").font(.caption).foregroundStyle(.secondary)
                    Text(context.presenceText(card)).font(.caption).foregroundStyle(.secondary)
                    // What this Chat leaves of what the Bot's maintainer shared.
                    TeamBotScopeSummary(bot: card, in: context.conversation).font(.caption).foregroundStyle(.secondary)
                } else if let role = person.role {
                    Text(verbatim: TeamsStreamLogic.joinedLine([identity.isSelf ? context.strings.you : nil, TeamsText.roleName(role)]))
                        .font(.caption).foregroundStyle(.secondary)
                } else if identity.isSelf {
                    Text(context.strings.you).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("teams.participant.\(person.id)")
    }
}
