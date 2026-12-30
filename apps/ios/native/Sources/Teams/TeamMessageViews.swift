import SwiftUI
import UIKit

/// What the pieces of an open conversation need to know about it, gathered once per update by
/// `TeamConversationView`: who the viewer is, the team, the model, the people and Bots of the team (for names
/// and faces) and the words for labels.
struct TeamConversationContext {
    let uid: String
    let team: TeamSummary
    let model: TeamMessagingModel
    let conversation: TeamMessageConversation
    let label: String
    private let directory: TeamDirectoryIndex
    let strings: TeamsListStrings
    /// Set in a friend chat (docs/FRIENDS-CLIENTS.md D9): the friend stands in for the conversation's name. Only for the friend
    /// chat itself: a Bot DM on the same pair workspace is an ordinary Bot DM (D22), headed by the Bot.
    let pair: PairTeam?
    /// The replies of this Chat's Bots that wait for the viewer, kept by the open Chat. `nil` where nothing is read for them (the details of the Chat).
    var held: TeamHeldKeeper? = nil

    var members: [TeamMember] { directory.members }
    var bots: [TeamBotCard] { directory.bots }

    /// The signed-in member as commands and tasks name them.
    var viewer: TeamMemberRef { TeamMemberRef(uid: uid, generation: team.generation) }
    /// The wait a reply to `message` would answer: `message` is a Bot's question whose task still waits for the viewer.
    @MainActor
    func answerableWait(of message: TeamMessage) -> String? {
        guard let waitId = message.waitId, let taskId = message.taskId, message.author.kind != "user" else { return nil }
        let index = model.taskIndex()
        return TeamTaskActions.answerableWait(index.tasksByID[taskId], viewer: viewer, pendingWaitIds: index.pendingWaits) == waitId ? waitId : nil
    }
    /// Where the Bot's request under `message` stands for the viewer, and the name of the member who decides or decided it.
    @MainActor
    func approval(of message: TeamMessage) -> (state: TeamApprovalState, decider: String) {
        let waitID = message.waitId ?? ""
        let task = message.taskId.flatMap { model.taskIndex().tasksByID[$0] }
        let candidates = model.transcriptIndex(conversation.id).messagesByWait[waitID] ?? []
        let state = TeamTaskActions.approvalState(waitId: waitID, task: task, viewer: viewer, messages: candidates)
        switch state {
        case .waiting(let uid), .approved(let uid), .declined(let uid): return (state, userName(uid))
        case .decide, .closed: return (state, "")
        }
    }
    /// What a message says. The service writes an approval request and the reply to it in English; they are shown in the viewer's language.
    func text(of message: TeamMessage) -> String {
        if let request = message.approvalRequest { return String(localized: "teams_approval_request \(request.title)") }
        if message.author.kind == "user", message.waitId != nil, let approved = message.decision?.approved {
            return String(localized: approved ? "teams_approval_reply_approved" : "teams_approval_reply_declined")
        }
        return message.text
    }
    /// The viewer may send here (a Bot's owner reading someone else's Bot DM only observes).
    var participant: Bool { conversation.participants.isEmpty || conversation.participants.contains { $0.utf8.elementsEqual("user:\(uid)".utf8) } }

    func userName(_ id: String) -> String {
        if let name = directory.memberNames[Data(id.utf8)], !name.isEmpty { return name }
        return id.utf8.elementsEqual(uid.utf8) ? strings.you : strings.member
    }

    func card(forKey key: String?) -> TeamBotCard? {
        key.flatMap { directory.botsByID[$0] }
    }

    /// The id a Bot's face is drawn from: its `botId`, else the last segment of its key.
    func avatarID(forSharedBotId key: String) -> String {
        card(forKey: key)?.avatarId ?? key
    }

    /// Who wrote a message, as an avatar identity.
    func identity(of message: TeamMessage) -> TeamIdentity {
        if message.author.kind == "user" {
            return TeamIdentity(kind: .user, id: message.author.uid, name: userName(message.author.uid), isSelf: message.author.isUser(uid))
        }
        if message.author.kind == "task", let id = message.author.taskId, let name = message.author.displayName {
            return TeamIdentity(kind: .task, id: id, name: name, isSelf: false)
        }
        let card = card(forKey: message.author.sharedBotId)
        let name = message.author.displayName ?? card?.name ?? ""
        return TeamIdentity(kind: .bot, id: card?.sharedBotId ?? message.author.sharedBotId ?? message.author.uid, name: name.isEmpty ? strings.bot : name, isSelf: false)
    }

    func isMine(_ message: TeamMessage) -> Bool { message.author.isUser(uid) }

    /// Who wrote a message, as its author line reads: "You" on the viewer's own messages (docs/TEAMS-UI-POLISH.md U3), else the
    /// name of the person or the Bot.
    func authorName(of message: TeamMessage) -> String {
        isMine(message) ? TeamsText.you : identity(of: message).name
    }

    /// The same member-safe, freshness-aware status shown by the Bot directory.
    @MainActor
    func presenceText(_ card: TeamBotCard) -> String {
        TeamsText.localized(TeamBotMemberText.availabilityKey(model.botsUnverified ? .unverified : card.memberAvailability))
    }

    /// The second line of the header (Desktop `conversationSubtitle`): a Bot DM says whether the Bot is reachable
    /// and whose it is, a dm says what it is, a group or channel how many are in it; a friend's chat names their `@username`.
    /// `nil` when there is nothing to say.
    @MainActor
    var subtitle: String? {
        if let pair { return pair.handle.map { "@" + $0 } }
        switch conversation.kind {
        case "bot_dm":
            guard let card = card(forKey: conversation.effectiveSharedBotId) else { return nil }
            return TeamsStreamLogic.joinedLine([presenceText(card), String(localized: "teams_bot_owner \(userName(card.maintainer.uid))")])
        case "dm":
            return strings.directMessage
        default:
            let members = conversation.participants.filter { $0.hasPrefix("user:") }.count
            let bots = conversation.participants.filter { $0.hasPrefix("shared_bot:") }.count
            let line = TeamsStreamLogic.joinedLine([members > 0 ? TeamsText.membersCount(members) : nil, bots > 0 ? TeamsText.botsCount(bots) : nil])
            return line.isEmpty ? nil : line
        }
    }

    var channelAdmission: Int? {
        conversation.kind == "channel" ? conversation.channelGeneration(for: uid) : nil
    }

    /// The context of an open conversation, or `nil` while the viewer, the team, the model or the conversation is
    /// not there (yet).
    @MainActor
    static func make(workspace: TeamsWorkspace, conversationID: String, held: TeamHeldKeeper? = nil) -> TeamConversationContext? {
        guard let model = workspace.messaging, let uid = workspace.uid, let team = workspace.team,
              let conversation = model.listedConversations.first(where: { $0.id == conversationID }) else { return nil }
        let strings = TeamsListStrings.current
        let directory = model.directoryIndex(members: workspace.directory)
        let pair = conversationID == FriendsLogic.chatConversationID ? workspace.pair : nil
        return TeamConversationContext(
            uid: uid, team: team, model: model, conversation: conversation,
            label: pair?.team.name ?? TeamsListLogic.conversationLabel(conversation, members: directory.members, uid: uid, bots: directory.bots, strings: strings),
            directory: directory, strings: strings, pair: pair, held: held)
    }
}

/// The message a reply answers, as a line: its author and a one-line snippet.
struct TeamMessageQuote: Equatable {
    let author: String
    let text: String
}

// MARK: - Separators

struct StreamDateSeparator: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 12).padding(.vertical, 4)
            .background(Color(uiColor: .secondarySystemBackground), in: Capsule())
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The "New messages" divider before the first unread message written by someone else.
struct StreamUnreadDivider: View {
    @Environment(\.theme) private var theme
    var body: some View {
        HStack(spacing: 8) {
            line
            Text("teams_new_messages_divider").font(.footnote.weight(.semibold)).foregroundStyle(theme.accent)
            line
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("teams.unread.divider")
    }

    private var line: some View { Rectangle().fill(theme.accent.opacity(0.5)).frame(height: 1) }
}

// MARK: - Message

/// Both standalone and embedded runs use the same permissions and maintainer-only approval card.
struct TeamConversationTaskCard: View {
    let task: TeamTask
    let context: TeamConversationContext
    var onReply: (() -> Void)? = nil

    var body: some View {
        let bot = context.card(forKey: task.sharedBotId)
        if task.state == "awaiting_approval", let held = context.held, let row = held.list.row(task.taskId) {
            TeamHeldCard(row: row, now: held.list.now, botName: bot?.name ?? context.strings.bot, keeper: held)
        } else {
            TeamTaskCard(task: task, botName: bot?.name ?? context.strings.bot, viewer: context.viewer, maintainer: bot?.maintainer,
                         cards: context.bots, tasks: context.model.tasks,
                         recipientName: task.wait.map { context.userName($0.recipient.uid) } ?? "",
                         onReply: onReply, reason: context.model.triageReasons[task.taskId])
        }
    }
}

/// One message of the stream: the avatar and name on the first message of a run, the time, the reply quote,
/// the text (or the recall notice), the edit mark, and the Bot cards that belong to it. Long-press opens the
/// message actions (reply, edit and recall for the viewer's own text, copy); nothing on a recalled message.
///
/// For VoiceOver the author, time, quote and text are one element with the message actions.
struct TeamMessageCell: View {
    @Environment(\.theme) private var theme
    @Environment(\.messageBodySize) private var bodySize
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .body) private var percent: CGFloat = 100
    @State private var openedDataset = false
    @State private var reportSubject: SafetyReportSubject?
    let message: TeamMessage
    let grouped: Bool
    let context: TeamConversationContext
    let quote: TeamMessageQuote?
    let taskIDs: [String]
    let onReply: ((TeamMessage) -> Void)?
    let onEdit: ((TeamMessage) -> Void)?
    let onRecall: ((TeamMessage) -> Void)?
    var showsReadReceipt = false
    var onOpenSchedule: ((String) -> Void)? = nil

    private var recalled: Bool { message.recalled == true }

    var body: some View {
        let identity = context.identity(of: message)
        let name = context.authorName(of: message)
        let own = context.isMine(message)
        let bot = identity.kind == .bot
        HStack(alignment: .top, spacing: 8) {
            if own {
                Spacer(minLength: 40)
            } else if grouped {
                Color.clear.frame(width: AvatarScale.side(32, percent: percent), height: 1)
                    .accessibilityHidden(true)
            } else {
                IdentityAvatar(identity: identity, size: 32)
            }
            VStack(alignment: own ? .trailing : .leading, spacing: 4) {
                if bot {
                    content(identity, name: name)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    content(identity, name: name)
                        .modifier(TeamBubbleSurface(own: own, grouped: grouped))
                }
                cards
                if showsReadReceipt {
                    Text("inbox_read_receipt").font(.caption2).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: bot ? 700 : 520, alignment: own ? .trailing : .leading)
            .layoutPriority(1)
            if !own { Spacer(minLength: bot ? 0 : 12) }
        }
        .padding(.horizontal, 12)
        .padding(.top, grouped ? 1 : 8)
        .padding(.bottom, 1)
        .sheet(item: $reportSubject) { SafetyReportPage(subject: $0) }
        .sheet(isPresented: $openedDataset) {
            if DistributionFeatures.datasetManagement, !recalled, let reference = message.resourceRef, let grant = message.resourceGrant {
                TeamDatasetSheet(reference: reference, grant: grant, conversation: context.conversation.id, model: context.model)
            }
        }
        .onChange(of: recalled) { _, recalled in if recalled { openedDataset = false } }
        .inboxReadCovered(openedDataset)
        .frame(maxWidth: 832)
        .frame(maxWidth: .infinity)
        .contextMenu {
            if !recalled {
                if !own {
                    Button(SafetyText.value("report.message"), systemImage: "flag") {
                        let reference = [context.team.id, context.conversation.id, message.id].joined(separator: " / ")
                        reportSubject = SafetyReportSubject(kind: .message, reference: reference)
                    }
                    if message.author.kind == "user" {
                        Button(SafetyText.value("report.user"), systemImage: "person.crop.circle.badge.exclamationmark") {
                            reportSubject = SafetyReportSubject(kind: .user, reference: message.author.uid)
                        }
                    } else if let botID = message.author.sharedBotId {
                        Button(SafetyText.value("report.bot"), systemImage: "flag") {
                            reportSubject = SafetyReportSubject(kind: .bot, reference: botID)
                        }
                    }
                }
                if let onReply { Button("teams_message_reply", systemImage: "arrowshape.turn.up.left") { onReply(message) } }
                if let onEdit { Button("teams_message_edit", systemImage: "pencil") { onEdit(message) } }
                if !message.text.isEmpty { Button("chat_message_copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text } }
                if let onRecall { Button("teams_message_recall", systemImage: "trash", role: .destructive) { onRecall(message) } }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("teams.message.\(message.id)")
    }

    private var edited: Bool { message.editedAt != nil && !recalled }

    /// What the message carries. The author line, the quote, the text and the edit mark are one element for VoiceOver, with the message
    /// actions. The files are buttons (open, take back) and what the Bot read is a line of its own, so they stay elements of their own
    /// beside it, like the Bot cards.
    private func content(_ identity: TeamIdentity, name: String) -> some View {
        let clock = TeamsStreamLogic.formatClock(atMs: message.createdAtMs, locale: locale)
        return Grid(alignment: .leading, verticalSpacing: 3) {
            GridRow { words(identity, name: name, clock: clock) }
            if !recalled, message.author.kind == "shared_bot", let task = message.taskId, let voice = message.visibleVoice,
               voice.state == "pending" || voice.state == "failed" {
                GridRow {
                    TeamReplyVoiceStatus(voice: voice, sharedBotID: message.author.sharedBotId, taskId: task, changeId: message.changeId, context: context,
                        authorized: context.card(forKey: message.author.sharedBotId)?.maintainer == context.viewer
                            || context.model.taskIndex().tasksByID[task]?.requester == context.viewer)
                        .id(message.changeId)
                }
            }
            if !message.files.isEmpty {
                GridRow { TeamMessageFilesView(message: message, context: context) }
            }
            if !recalled, message.kind == "visualization", let visualization = message.visualization,
               let page = visualization.page, page.id == message.id {
                GridRow {
                    TeamVisualizationView(reference: visualization, conversation: context.conversation.id, model: context.model,
                                          cacheKey: .init(uid: context.uid, teamID: context.team.id, generation: context.team.generation,
                                                          channelGeneration: context.channelAdmission, conversation: context.conversation.id,
                                                          message: page.id, version: page.version),
                                          destinations: context.model.visualizationDestinations(), person: context.userName)
                }
            }
            if DistributionFeatures.datasetManagement, !recalled, case let .pageVersion(page, version)? = message.resourceRef {
                GridRow {
                    if let url = DatasetResourceRef.pageURL(origin: LocalAppDatasetAccess.origin, page: page, version: version) {
                        Link("teams_dataset_open_page", destination: url)
                            .accessibilityIdentifier("teams.message.page." + message.id)
                    } else {
                        Text("teams_data_unavailable").foregroundStyle(.secondary)
                    }
                }
            }
            if DistributionFeatures.datasetManagement, !recalled, let reference = message.resourceRef, message.resourceGrant != nil {
                switch reference {
                case .pageVersion, .provider:
                    // A page opens in the browser; a provider is not something a message opens, and mobile never reads one.
                    EmptyView()
                case .dataset:
                    GridRow { datasetButton("teams_dataset_open_live") }
                case .record, .snapshot, .reportRelease:
                    GridRow { datasetButton("teams_dataset_open_fixed") }
                }
            }
            if !recalled, let read = message.readFiles, !read.isEmpty {
                GridRow {
                    Label { Text("teams_files_read \(read.map(\.name).joined(separator: ", "))") } icon: { Image(systemName: "paperclip") }
                        .font(.caption2).foregroundStyle(.secondary)
                        .accessibilityIdentifier("teams.message.read.\(message.id)")
                }
            }
            if !recalled, message.author.kind != "user", let id = message.chatScheduleId, !id.isEmpty, let onOpenSchedule {
                GridRow {
                    Button("teams_chat_schedule_open", systemImage: "calendar") { onOpenSchedule(id) }
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier("teams.message.schedule.\(message.id)")
                }
            }
            if edited || !clock.isEmpty {
                GridRow {
                    HStack(spacing: 5) {
                        if edited { Text("teams_message_edited") }
                        if !clock.isEmpty { Text(verbatim: clock).monospacedDigit() }
                    }
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                    .gridCellAnchor(identity.kind == .bot ? .leading : .trailing)
                }
            }
        }
    }

    private func datasetButton(_ title: LocalizedStringKey) -> some View {
        Button(title) { openedDataset = true }
            .accessibilityIdentifier("teams.message.dataset." + message.id)
    }

    private func words(_ identity: TeamIdentity, name: String, clock: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if !grouped { header(identity, name: name) }
            if let quote { quoteLine(quote) }
            if recalled {
                Text("teams_message_recalled").italic().foregroundStyle(.secondary)
            } else if message.text.isEmpty && !message.files.isEmpty {
                // A message of files alone has no text line.
                EmptyView()
            } else if TeamsBotText.rendersMarkdown(authorKind: message.author.kind, recalled: recalled) {
                // A shared Bot writes Markdown: the chat's renderer, web links only. Images stay inert.
                AIText(markdown: context.text(of: message))
                    .teamBotLinkPolicy()
            } else {
                let body = context.text(of: message)
                Group {
                    if message.mentionEntities?.isEmpty == false || message.formats?.isEmpty == false {
                        Text(styledTeamMessage(body, size: bodySize, entities: message.mentionEntities ?? [], formats: message.formats ?? []))
                    } else {
                        Text(body)
                    }
                }
                .messageTypography(size: bodySize)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: spokenLabel(identity, name: name, clock: clock)))
        .accessibilityIdentifier("teams.message.body.\(message.id)")
        .modifier(MessageActionsAccessibility(message: message, recalled: recalled, onReply: onReply, onEdit: onEdit, onRecall: onRecall))
    }

    /// "Ann, Bot, 10:32, Sam, Hello there, Sure, Edited": author, Bot tag, time, the quote, the text, the edit mark.
    private func spokenLabel(_ identity: TeamIdentity, name: String, clock: String) -> String {
        let said = context.text(of: message)
        let text = recalled ? TeamsText.localized("teams_message_recalled")
            : TeamsBotText.rendersMarkdown(authorKind: message.author.kind, recalled: recalled) ? TeamsBotText.plainText(said) : said
        return TeamsStreamLogic.spokenLine([
            name,
            identity.kind == .bot ? context.strings.bot : nil,
            clock,
            quote.map { TeamsStreamLogic.spokenLine([$0.author, $0.text]) },
            text,
            edited ? TeamsText.localized("teams_message_edited") : nil,
        ])
    }

    private func header(_ identity: TeamIdentity, name: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(verbatim: name).font(.subheadline.weight(.semibold)).lineLimit(1)
            if identity.kind == .bot {
                Text(context.strings.bot)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 5).padding(.vertical, 1)
                    .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
                if let card = context.card(forKey: message.author.sharedBotId) { Text("teams_bot_owner \(context.userName(card.maintainer.uid))").font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
            }
        }
    }

    private func quoteLine(_ quote: TeamMessageQuote) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Rectangle().fill(theme.accent).frame(width: 2)
            Text(quoteText(quote))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(theme.accent.opacity(0.06), in: RoundedRectangle(cornerRadius: 4))
    }

    private func quoteText(_ quote: TeamMessageQuote) -> AttributedString {
        var result = AttributedString(quote.author.isEmpty ? "" : quote.author + " ")
        result.inlinePresentationIntent = .stronglyEmphasized
        result.append(AttributedString(quote.text))
        return result
    }

    @ViewBuilder
    private var cards: some View {
        if let request = message.approvalRequest, let waitId = message.waitId, let taskId = message.taskId {
            let standing = context.approval(of: message)
            TeamApprovalCard(approval: request, waitId: waitId, taskId: taskId, state: standing.state, deciderName: standing.decider,
                             conversationId: context.conversation.id, channelGeneration: context.channelAdmission)
                .padding(.top, 4)
        }
        ForEach(taskIDs, id: \.self) { taskId in
            if let task = context.model.taskIndex().tasksByID[taskId] {
                let answerable = message.taskId == taskId && context.answerableWait(of: message) != nil
                TeamConversationTaskCard(task: task, context: context,
                                         onReply: answerable ? onReply.map { reply in { reply(message) } } : nil)
                    .padding(.top, 4)
            } else {
                Button {
                    Task { try? await context.model.refreshTask(taskId) }
                } label: {
                    Text("teams_task_view").minimumHitTarget(minWidth: 0, alignment: .leading)
                }
            }
        }
        if let artifactId = message.artifactId, !taskIDs.contains(where: { context.model.taskIndex().tasksByID[$0]?.artifactId == artifactId }) {
            Button {
                Task { try? await context.model.openArtifact(artifactId) }
            } label: {
                Text("teams_artifact_open").minimumHitTarget(minWidth: 0, alignment: .leading)
            }
        }
    }

}

/// The message actions for VoiceOver and Switch Control (the context menu is gesture-only): reply, edit and recall where they apply,
/// and Copy. A recalled message has none of them.
private struct MessageActionsAccessibility: ViewModifier {
    let message: TeamMessage
    let recalled: Bool
    let onReply: ((TeamMessage) -> Void)?
    let onEdit: ((TeamMessage) -> Void)?
    let onRecall: ((TeamMessage) -> Void)?

    func body(content: Content) -> some View {
        if recalled {
            content
        } else {
            content
                .accessibilityHint(Text("teams_message_actions"))
                .accessibilityActions {
                    if let onReply { Button("teams_message_reply") { onReply(message) } }
                    if let onEdit { Button("teams_message_edit") { onEdit(message) } }
                    if !message.text.isEmpty { Button("chat_message_copy") { UIPasteboard.general.string = message.text } }
                    if let onRecall { Button("teams_message_recall") { onRecall(message) } }
                }
        }
    }
}

private struct TeamBubbleSurface: ViewModifier {
    @Environment(\.theme) private var theme
    let own: Bool
    let grouped: Bool

    func body(content: Content) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: grouped && !own ? 6 : 16,
            bottomLeadingRadius: 16,
            bottomTrailingRadius: 16,
            topTrailingRadius: grouped && own ? 6 : 16
        )
        content
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background {
                shape.fill(Color(uiColor: .secondarySystemGroupedBackground))
                    .overlay { if own { shape.fill(theme.accent.opacity(0.06)) } }
            }
            .contentShape(shape)
    }
}

private func styledTeamMessage(_ text: String, size: CGFloat, entities: [TeamMentionEntity], formats: [TeamMessageFormat]) -> AttributedString {
    let units = Array(text.utf16)
    let mentions = TeamMentionEntity.valid(entities, in: units)
    let runs = TeamMessageFormat.isValid(formats, in: text) ? formats : []
    let endpoints = runs.flatMap { [$0.offset, $0.end] } + mentions.flatMap { [$0.offset, $0.offset + $0.length] }
    let boundaries = Set([0, units.count] + endpoints).sorted()
    var result = AttributedString()
    for (start, end) in zip(boundaries, boundaries.dropFirst()) {
        let style = TeamMessageFormat.style(at: end, in: runs)
        let mentioned = mentions.contains { start >= $0.offset && end <= $0.offset + $0.length }
        var part = AttributedString(String(decoding: units[start..<end], as: UTF16.self))
        if style & 1 != 0 || mentioned || style & 2 != 0 {
            var font = Font.system(size: size)
            if style & 1 != 0 { font = font.bold() } else if mentioned { font = font.weight(.semibold) }
            part.font = style & 2 != 0 ? font.italic() : font
        }
        if style & 4 != 0 { part.underlineStyle = .single }
        if style & 8 != 0 { part.strikethroughStyle = .single }
        result += part
    }
    return result
}

// MARK: - Unsent commands

/// A queued command or a sent message awaiting its transcript row.
struct TeamOutboxCell: View {
    @Environment(\.messageBodySize) private var bodySize
    let intent: TeamMessageIntent
    var acknowledged = false
    var onConfirmMode: (() -> Void)?
    var onRecover: (() -> Void)?
    let onDiscard: () -> Void

    var body: some View {
        let code = intent.error ?? intent.retryableError
        let status = code.map(TeamsErrors.key) ?? (intent.attempted == true ? "teams_message_confirming" : "teams_message_pending")
        let inFlight = (intent.attempted == true && intent.error == nil) || (intent.leaseUntil ?? 0) > Date().timeIntervalSince1970 * 1000
        HStack {
            Spacer(minLength: 40)
            VStack(alignment: acknowledged ? .trailing : .leading, spacing: 3) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: TeamsText.you).font(.subheadline.weight(.semibold))
                    if !acknowledged {
                        Text(LocalizedStringKey(status)).font(.caption).foregroundStyle(code == nil ? Color.secondary : Color.orange)
                    }
                    switch intent.operation {
                    case "recall": Text("teams_message_recall").foregroundStyle(.secondary)
                    case "edit":
                        let prefix = AttributedString(String(localized: "teams_message_edit") + ": ")
                        Text(prefix + styledTeamMessage(intent.text, size: bodySize, entities: intent.mentionEntities ?? [], formats: intent.formats ?? []))
                            .messageTypography(size: bodySize)
                            .foregroundStyle(.secondary)
                    default:
                        if !intent.text.isEmpty {
                            Text(styledTeamMessage(intent.text, size: bodySize, entities: intent.mentionEntities ?? [], formats: intent.formats ?? []))
                                .messageTypography(size: bodySize)
                                .foregroundStyle(.secondary)
                        }
                        if let names = intent.attachmentNames, !names.isEmpty {
                            Label(names.joined(separator: ", "), systemImage: "paperclip").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
                .accessibilityElement(children: .combine)
                if intent.error == "MENTION_TARGET_REQUIRED", !intent.text.isEmpty {
                    Button("chat_message_copy") { UIPasteboard.general.string = intent.text }
                        .font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
                }
                if acknowledged {
                    Image(systemName: "checkmark").font(.caption).foregroundStyle(.secondary)
                        .accessibilityLabel(Text("teams_message_sent"))
                } else {
                    if let onConfirmMode {
                        Button("composer_send", action: onConfirmMode)
                            .font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
                            .accessibilityHint(Text("teams_settings_channel_mode_changed"))
                    }
                    if let onRecover {
                        Button("teams_message_edit", systemImage: "pencil", action: onRecover)
                            .font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
                    }
                    Button(role: .destructive, action: onDiscard) {
                        Text("teams_message_discard").font(.footnote).minimumHitTarget(minWidth: 0, alignment: .leading)
                    }
                    .disabled(inFlight)
                }
            }
            .modifier(TeamBubbleSurface(own: true, grouped: false))
            .frame(maxWidth: 520, alignment: .trailing)
            .layoutPriority(1)
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 1)
        .frame(maxWidth: 832)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("teams.outbox.\(intent.id)")
    }
}

private struct TeamReplyVoiceStatus: View {
    let voice: TeamMessage.VoiceReply
    let sharedBotID: String?
    let taskId: String
    let changeId: String
    let context: TeamConversationContext
    let authorized: Bool
    @State private var now = Int64(Date().timeIntervalSince1970 * 1000)
    @State private var busy = false
    @State private var retryFailed = false

    var body: some View {
        let pending = voice.state == "pending" && (voice.expiresAt ?? 0) > now
        let deadline = (pending ? voice.expiresAt : voice.retryUntil) ?? 0
        VStack(alignment: .leading) {
            if pending { Text("teams_bot_voice_pending") }
            else if retryFailed { Text("teams_bot_voice_retry_failed") }
            else { Text("teams_bot_voice_failed") }
            if !pending && authorized && deadline > now {
                Button("teams_bot_voice_retry") {
                    busy = true
                    Task {
                        do { try await context.model.retryReplyVoice(taskId: taskId, changeId: changeId, conversationId: context.conversation.id, sharedBotID: sharedBotID) }
                        catch { busy = false; retryFailed = true }
                    }
                }.disabled(context.model.offline || busy)
            }
        }
        .font(.caption)
        .task(id: deadline) {
            guard deadline > now else { return }
            do {
                try await Task.sleep(for: .milliseconds(deadline - now))
                now = Int64(Date().timeIntervalSince1970 * 1000)
            } catch { return }
        }
    }
}
