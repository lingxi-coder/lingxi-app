import SwiftUI

/// One entry per open view. The arrays share storage with their source until an edit or a new page arrives.
final class TeamDiscussionCache {
    struct Key: Equatable {
        let draftKey: String
        let channelAdmission: Int?
        let windowFirst: Int?
        let postID: String?
        let source: [TeamMessage]
        let root: TeamMessage?
        let replies: [TeamMessage]
    }

    final class Entry {
        let key: Key
        let transcript: TeamTranscriptIndex
        let replyRoots: [String: String]
        let earlierPosts: [String]
        private var stream: StreamWindow?

        /// Each entry owns an immutable transcript. Keep only its most recent visible window.
        final class StreamWindow {
            let start: Int
            let rows: [StreamRow]
            fileprivate let inputs: (String?, Int, String, TimeZone, Int)
            private var placement: (conversation: String, tasks: [TeamTask], older: Bool, standalone: Bool, value: TeamTaskPlacement)?

            func taskPlacement(conversation: String, messages: [TeamMessage], tasks: [TeamTask],
                               older: Bool, standalone: Bool) -> TeamTaskPlacement {
                if let placement, placement.conversation == conversation, placement.tasks == tasks,
                   placement.older == older, placement.standalone == standalone { return placement.value }
                let value = TeamTaskPlacement(conversationID: conversation, visible: messages[start...], tasks: tasks,
                                              olderHidden: start > 0 || older, includeStandalone: standalone)
                placement = (conversation, tasks, older, standalone, value)
                return value
            }

            fileprivate init(_ messages: [StreamMessage], startId: String?, windowed: Bool, anchor: Int,
                             uid: String, nowMs: Int64, zone: TimeZone, day: Int) {
                inputs = (startId, anchor, uid, zone, day)
                let offset = windowed ? TeamsStreamLogic.visibleStart(messages, startId: startId, lastReadSeq: anchor, uid: uid) : 0
                start = offset
                rows = TeamsStreamLogic.buildStreamRows(Array(messages[offset...]), lastReadSeq: anchor, uid: uid, nowMs: nowMs, zone: zone)
            }
        }

        func streamWindow(startId: String?, anchor: Int, uid: String, nowMs: Int64, zone: TimeZone) -> StreamWindow {
            let day = TeamsStreamLogic.localDay(nowMs, zone)
            if let stream, stream.inputs == (startId, anchor, uid, zone, day) { return stream }
            let result = StreamWindow(transcript.streamMessages, startId: startId, windowed: key.postID == nil && key.windowFirst == nil,
                                      anchor: anchor, uid: uid, nowMs: nowMs, zone: zone, day: day)
            stream = result
            return result
        }

        init(_ key: Key, original: TeamTranscriptIndex) {
            self.key = key
            guard key.channelAdmission != nil else {
                transcript = key.windowFirst == nil ? original : TeamTranscriptIndex(key.source)
                replyRoots = [:]
                earlierPosts = []
                return
            }
            var roots: [String: String] = [:]
            for message in key.source { roots[message.id] = message.discussionRoot }
            for message in key.replies { roots[message.id] = message.discussionRoot }
            if let root = key.root { roots[root.id] = root.discussionRoot }
            replyRoots = roots
            if let id = key.postID {
                let fetched = key.replies + (key.root.map { [$0] } ?? [])
                transcript = TeamTranscriptIndex(TeamMessage.mergeVersions(fetched + key.source.filter { $0.discussionRoot == id }))
                earlierPosts = []
            } else {
                let posts = Set(key.source.compactMap(\.postId))
                let timeline = posts.isEmpty ? key.source : key.source.filter { $0.postId == nil }
                transcript = posts.isEmpty && key.windowFirst == nil ? original : TeamTranscriptIndex(timeline)
                let known = Set(timeline.lazy.filter { $0.channelPost == true }.map(\.id))
                earlierPosts = posts.subtracting(known).sorted()
            }
        }
    }

    private var current: Entry?

    func resolve(_ key: Key, original: TeamTranscriptIndex) -> Entry {
        if let current, current.key == key { return current }
        let result = Entry(key, original: original)
        current = result
        return result
    }

    func clear() { current = nil }
}

/// An open conversation (spec §6.3): header, banners, the message stream, the composer. A pushed screen on
/// phones (the tab bar leaves with it) and the detail pane on wide layouts. The rules are
/// `TeamsStreamLogic` (rows, grouping, the window), `TeamsComposeLogic` (composer) and `TeamsReadLogic`
/// (when the app marks the conversation read by itself, decision D12).
///
/// Over a workspace pinned to a friendship (`workspace.pair`, docs/FRIENDS-CLIENTS.md D9) it is a friend's chat: the
/// header is the friend, and the details button and the platform notice are left out. Everything else is the same.
struct TeamConversationView: View {
    @Environment(\.theme) private var theme
    @Environment(\.mainSectionIsActive) private var sectionActive
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(InboxStore.self) private var inbox
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @Environment(\.timeZone) private var timeZone
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(AppNavigationModel.self) private var navigation
    let conversationID: String
    /// Called when the conversation is gone (the viewer is not in it any more). By default the screen pops itself;
    /// the wide layout's pane clears its selection instead.
    var onGone: (() -> Void)?
    var onBack: (() -> Void)?
    /// The wide layout opens the conversation details as a side pane; by default they are a sheet.
    var onShowDetails: (() -> Void)?
    var onShowProfile: (() -> Void)?
    var sourceCovered = false
    var verifiedMessageID: String?
    var notificationRequest: UUID?

    /// `lastReadSeq` as it was when the conversation opened: the "new messages" divider stays where it was
    /// even though reading moves the mark. `Int.max` = no divider (the mark never arrived).
    @State private var anchorSeq: Int?
    @State private var visibleMessageIDs: Set<String> = []
    @State private var viewedNotificationMessages: Set<String> = []
    @State private var seenMessages = InboxReadVisibility()
    @State private var seenRef: InboxRef?
    @State private var sourceCoverage = InboxSourceCoverage()
    @State private var peerRead: Int?
    /// The oldest message the reader asked for with "show earlier messages".
    @State private var startID: String?
    @State private var atBottom = true
    /// The newest `seq` seen while at the bottom; later messages by others count for the pill.
    @State private var seenSeq = 0
    @State private var placed = false
    @State private var seekOnOpen = true
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var showDetails = false
    @State private var showDataset = false
    @State private var showVisualization = false
    @State private var schedulePresentation: TeamChatSchedulePresentation?
    @State private var canPublishVisualization = false
    @State private var showNotice = false
    @State private var recalling: TeamMessage?
    @State private var editing: TeamMessage?
    @State private var savedDraft: TeamComposerDraft?
    @State private var discardAnswer = false
    @State private var draft = TeamComposerDraft()
    @State private var draftLoaded = false
    @State private var ownedDraftKey = ""
    /// The app's voice input, made the first time the microphone is used here. What it hears goes into the box.
    @State private var voice: VoiceInteractionController?
    @State private var composerFocused = false
    @State private var discussionCache = TeamDiscussionCache()
    @State private var openPostID: String?
    @State private var postRoot: TeamMessage?
    @State private var postReplies: [TeamMessage] = []
    @State private var nextPostReply: Int?
    @State private var loadingPost = false
    @State private var postError = false
    @State private var postRequest: UUID?
    @State private var focusMessageID: String?
    @State private var notificationWindow: TeamNotificationWindow?
    @State private var windowFirst: Int?
    @State private var notificationFailed = false
    @State private var resolvedNotification: UUID?
    /// The replies of this Chat's Bots that wait for the viewer, when they maintain one of them (Bot v3 B6).
    @State private var held = TeamHeldKeeper()

    var body: some View {
        Group {
            if let context = TeamConversationContext.make(workspace: workspace, conversationID: conversationID, held: held) {
                loaded(context)
            } else {
                let title = workspace.messaging?.cache?.creation.flatMap { $0.conversationId == conversationID ? $0.title : nil }
                    ?? workspace.team?.name ?? ""
                missing
                    .navigationTitle(title)
                    .toolbar {
                        if let model = workspace.messaging,
                           !model.error.isEmpty || (model.directoryReady && model.offline) {
                            ToolbarItem(placement: .topBarTrailing) {
                                let status = model.error.isEmpty ? LocalizedStringKey("teams_offline_title") : LocalizedStringKey(TeamsErrors.key(model.error))
                                Menu {
                                    Text(model.error.isEmpty ? LocalizedStringKey("teams_messages_offline") : status)
                                    Button("teams_reconnect", systemImage: "arrow.clockwise") { workspace.reconnect() }
                                } label: { Image(systemName: model.error.isEmpty ? "wifi.slash" : "exclamationmark.circle") }
                                .accessibilityLabel(Text(status))
                            }
                        }
                    }
            }
        }
        .environment(\.inboxSourceCoverage, sourceCoverage)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onBack {
                ToolbarItem(placement: .topBarLeading) {
                    Button("remote_back", systemImage: "chevron.backward", action: onBack)
                        .labelStyle(.iconOnly)
                        .accessibilityIdentifier("teams.conversation.back")
                }
            }
        }

        // The model is replaced when the team or its membership generation changes; the new one must open this thread.
        .task(id: ThreadVisibility(model: workspace.messaging.map(ObjectIdentifier.init), visible: selectedTabIsVisible)) {
            if selectedTabIsVisible { workspace.openConversation(conversationID) }
            else if workspace.messaging?.selected == conversationID { workspace.openConversation("") }
        }
        .confirmationDialog("teams_doc_unsaved", isPresented: $discardAnswer) {
            Button("teams_message_discard", role: .destructive) { draft.cancelReply() }
            Button("common_cancel", role: .cancel) {}
        }
        .onMainSectionHidden {
            voice?.close()
            composerFocused = false
        }
        .onAppear {
            if !draftLoaded || ownedDraftKey != workspace.draftKey(conversationID) { loadDraft() }
            showNotice = workspace.pair == nil && !workspace.platformNoticeShown
            workspace.markPlatformNoticeShown()
        }
        .onChange(of: draft) { _, value in
            if draftLoaded, editing == nil, ownedDraftKey == workspace.draftKey(conversationID) { workspace.setDraft(value, for: conversationID) }
        }
        .onChange(of: activeInboxRef, initial: true) { old, next in
            if let next { inbox.setCurrent(next) }
            else if let old { inbox.setCurrent(nil, replacing: old) }
            seenMessages = InboxReadVisibility()
            seenRef = next
        }
        .onChange(of: inboxRef) { _, _ in viewedNotificationMessages.removeAll() }
        .onChange(of: workspace.messaging?.mayDisplayConversation(conversationID)) { _, allowed in
            guard allowed != true else { return }
            discussionCache.clear()
            resolvedNotification = nil
            showPost(nil)
            showDetails = false; showDataset = false; showVisualization = false
            schedulePresentation = nil
            recalling = nil; editing = nil
            voice?.close()
        }
        .onDisappear {
            discussionCache.clear()
            if let ref = inboxRef { inbox.setCurrent(nil, replacing: ref) }
            if draftLoaded, editing == nil, ownedDraftKey == workspace.draftKey(conversationID) { workspace.setDraft(draft, for: conversationID) }
            voice?.close()
        }
        // Another account, another team, or the viewer's membership changed: what was being said is dropped, not moved.
        .onChange(of: workspace.draftKey(conversationID)) { _, _ in
            discussionCache.clear()
            voice?.close()
            editing = nil; savedDraft = nil; discardAnswer = false
            resolvedNotification = nil
            showPost(nil)
            schedulePresentation = nil
            loadDraft()
        }
        .onChange(of: workspace.draft(for: conversationID)) { _, value in
            if ownedDraftKey == workspace.draftKey(conversationID), editing == nil, draft != value { draft = value }
        }
        // Without `.contain` the identifier is copied onto every child (composer input, send, rows).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("teams.conversation.\(conversationID)")
    }

    private var inboxRef: InboxRef? {
        guard workspace.uid == inbox.uid, let team = workspace.messagingTeam else { return nil }
        let ref = InboxRef(kind: .team, sourceId: team.id, conversationId: conversationID, generation: team.generation)
        return ref.valid ? ref : nil
    }

    private struct ThreadVisibility: Equatable {
        let model: ObjectIdentifier?
        let visible: Bool
    }

    private var selectedTabIsVisible: Bool {
        let selected = navigation.tabs.selected
        return sectionActive && (workspace.pair == nil ? selected == .teams : selected.usesFriendsWorkspace)
    }

    private var activeInboxRef: InboxRef? {
        guard selectedTabIsVisible, !sourceCovered, !sourceCoverage.isCovered,
              !showDetails, !showDataset, !showVisualization, schedulePresentation == nil, recalling == nil,
              workspace.messaging?.artifact == nil, workspace.messaging?.revoked == false,
              scenePhase == .active, workspace.messaging?.selected == conversationID else { return nil }
        return inboxRef
    }

    private func openDetails() {
        if let onShowDetails { onShowDetails() } else { showDetails = true }
    }

    private func showsSchedules(_ context: TeamConversationContext) -> Bool {
        TeamChatSchedule.supports(kind: context.conversation.kind) && context.conversation.participants.contains("user:\(context.uid)")
            && context.channelAdmission != 0
    }

    private func loadDraft() {
        ownedDraftKey = workspace.draftKey(conversationID)
        draft = workspace.draft(for: conversationID)
        draftLoaded = true
    }

    // MARK: Not there (yet)

    @ViewBuilder
    private var missing: some View {
        let model = workspace.messaging
        if let creation = model?.cache?.creation, creation.conversationId == conversationID {
            VStack(spacing: 12) {
                Text(creation.title).font(.headline)
                Text(LocalizedStringKey(creation.error.map(TeamsErrors.key) ?? (creation.attempted == true ? "teams_message_confirming" : "teams_message_pending")))
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                Button(role: .destructive) {
                    Task { if await workspace.run({ try await model?.discardCreation() }) { dismiss() } }
                } label: {
                    Text("teams_message_discard").minimumHitTarget()
                }
                .disabled((creation.attempted == true && creation.error == nil) || (creation.leaseUntil ?? 0) > Date().timeIntervalSince1970 * 1000)
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if model?.mayDisplayConversation(conversationID) == false {
            // Gone (the viewer was removed from it, or it was never theirs): back to the list.
            TeamsStateView(systemImage: "bubble.left.and.bubble.right", title: "teams_no_conversations")
                .task { if let onGone { onGone() } else { dismiss() } }
        } else {
            VStack(spacing: 12) {
                ProgressView()
                Text("teams_loading_messages").font(.footnote).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: Loaded

    private func discussionIndex(_ context: TeamConversationContext, window: Int? = nil) -> TeamDiscussionCache.Entry {
        let original = context.model.transcriptIndex(context.conversation.id)
        let source = window == nil ? original.messages : notificationWindow?.messages ?? []
        return discussionCache.resolve(.init(draftKey: workspace.draftKey(conversationID),
            channelAdmission: context.channelAdmission, windowFirst: window, postID: openPostID,
            source: source, root: postRoot, replies: postReplies), original: original)
    }

    private func loaded(_ context: TeamConversationContext) -> some View {
        let model = context.model
        let conversation = context.conversation
        let unread = model.unread(of: conversation)
        let discussion = discussionIndex(context, window: windowFirst)
        let messages = discussion.transcript.messages
        let selectedReadReady = model.selected == conversation.id && model.readsReady
        let sourceRow = model.inboxRow(for: conversation)
        let preferenceRow = inboxRef.flatMap { inbox.row($0) }
        let observationRef = activeInboxRef.flatMap { ref in
            placed && authorizesExposure(ref, context: context) && inbox.canObserveSource(ref) ? ref : nil
        }
        let readRef = selectedReadReady && !model.offline ? observationRef : nil
        let readRow = readRef == nil ? nil : sourceRow
        let readBaseline = max(conversation.lastReadSeq, readRow?.readThrough ?? 0)
        let participants = TeamsListLogic.conversationParticipants(conversation, members: context.members, bots: context.bots, uid: context.uid, strings: context.strings)
        let carrying = carriesFiles(context)
        let channelCanCompose = canCompose(context, messages: messages)
        let canShareResources = channelCanCompose && openPostID == nil && !model.offline && editing == nil
        let connectionError = !model.error.isEmpty
        let connectionOffline = model.directoryReady && model.offline
        let canShowSchedules = showsSchedules(context)
        let reasonBot = TeamTriageRules.reasonBot(conversation, cards: context.bots, viewer: context.viewer)
        let silent = reasonBot.map { TeamTriageRules.silentTasks(model.tasks, of: $0.sharedBotId) } ?? []
        let heldBots = context.heldBots.map(\.sharedBotId)
        // What moves the replies of this Chat: the service says a Bot changed, a message came, or a task of the Chat started to wait for approval. They are read again then, no oftener.
        let heldWatch = "\(model.botSignals)|\(conversation.lastSeq)|" + model.tasks.filter { $0.state == "awaiting_approval" }.map(\.taskId).joined(separator: ",")
        return VStack(spacing: 0) {
            banners(context)
            if conversation.kind == "bot_dm" || conversation.kind == "channel" {
                TeamDataPrompt(context: context, watch: heldWatch)
                    .id("\(context.uid):\(context.team.id):\(context.team.generation):\(conversation.id)")
            }
            if let notice = inbox.inlineNotice, notice.ref == activeInboxRef {
                Label("inbox_notice", systemImage: "bell").font(.caption).padding(5)
            }
            if conversation.kind == "bot_dm", let bot = context.bots.first(where: { conversation.participants.contains("shared_bot:\($0.sharedBotId)") }) {
                TeamBotMemberInfo(bot: bot, cards: context.bots, conversation: conversation, unverified: model.botsUnverified).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal).padding(.vertical, 6)
            }
            if openPostID != nil {
                HStack {
                    Button("teams_settings_channel_posts", systemImage: "chevron.backward") { showPost(nil) }
                    Spacer()
                    if loadingPost { ProgressView() }
                    if postError {
                        Button("common_retry") { Task { await loadPost(context) } }
                    }
                }.padding(.horizontal)
            }
            stream(context, discussion: discussion, readRef: readRef, observationRef: observationRef)
            voicePanel
            if channelCanCompose || editing != nil || conversation.kind != "channel" {
                TeamComposerView(
                context: context, draft: $draft, editing: editing, answeringWait: draft.answer != nil, replying: replying(context, messages: messages), busy: workspace.messageBusy,
                postsMode: conversation.kind == "channel" && conversation.channelPosting.mode == "posts",
                postReply: openPostID != nil,
                files: carrying ? workspace.files(for: conversationID) : [], refusals: carrying ? workspace.refusals(for: conversationID) : [],
                onChooseFiles: carrying ? { files in
                    if selectedTabIsVisible { workspace.addFiles(files, to: conversationID) }
                } : nil,
                onRemoveFile: { workspace.removeFile($0, from: conversationID) },
                onRetryFile: { workspace.retryFile($0, in: conversationID) }, onDismissRefusals: { workspace.dismissRefusals(for: conversationID) },
                onAddData: DistributionFeatures.datasetManagement && canShareResources ? { showDataset = true } : nil,
                onAddVisualization: canShareResources && canPublishVisualization ? { showVisualization = true } : nil,
                listening: voice?.capturePhase == .listening, onVoice: toggleVoice,
                focused: $composerFocused, onSend: { Task { await send(context) } },
                onCancelEdit: endEdit, onCancelReply: cancelReply)
            } else if context.participant {
                VStack(spacing: 4) {
                    Text("teams_settings_channel_posting_denied").font(.footnote).foregroundStyle(.secondary)
                    if openPostID == nil, draft.replyToID != nil {
                        Button("common_cancel", action: cancelReply)
                    }
                }.padding()
            }
        }
        .frame(maxWidth: 832)
        .frame(maxWidth: .infinity)
        .background(Color(uiColor: .systemGroupedBackground))
        .task(id: "\(openPostID ?? ""):\(conversation.lastChangeSeq):\(model.offline)") {
            if openPostID != nil, !model.offline { await loadPost(context) }
        }
        .task(id: "\(verifiedMessageID ?? ""):\(notificationRequest?.uuidString ?? ""):\(model.selected):\(model.directoryFromServer)") {
            guard let verifiedMessageID, model.directoryFromServer, model.selected == conversationID,
                  notificationRequest == nil || resolvedNotification != notificationRequest else { return }
            seekOnOpen = false
            await showNotifiedMessage(verifiedMessageID, context: context)
            if !Task.isCancelled && !notificationFailed { resolvedNotification = notificationRequest }
        }
        .task(id: "\(windowFirst ?? 0):\(model.selected):\(model.offline)") {
            guard let first = windowFirst, !model.offline, model.selected == conversationID else { return }
            do {
                try await model.observeNotificationWindow(in: conversationID, first: first) { page in
                    guard windowFirst == first else { return }
                    let previous = notificationWindow?.first
                    notificationWindow = page
                    notificationFailed = false
                    if previous == nil, focusMessageID == nil, context.conversation.kind == "bot_dm" {
                        focusMessageID = page.messages.first?.id
                    } else if let previous, previous != first {
                        let visible = context.conversation.kind == "channel" ? page.messages.filter { $0.postId == nil } : page.messages
                        focusMessageID = first > previous ? visible.first?.id : visible.last?.id
                    } else if previous == nil, let target = focusMessageID,
                              !page.messages.contains(where: { $0.id == target && $0.recalled != true }) {
                        focusMessageID = nil
                        notificationFailed = true
                    }
                }
            } catch is CancellationError {} catch { if windowFirst == first { notificationFailed = true } }
        }
        .sheet(isPresented: $showDataset) { if DistributionFeatures.datasetManagement { TeamDatasetShareSheet(context: context) } }
        .task(id: "\(conversation.id):\(model.directoryReady):\(model.offline):\(context.participant)") {
            canPublishVisualization = false
            guard ["channel", "dm", "bot_dm"].contains(conversation.kind), context.participant, !model.offline else { return }
            let audience = try? await model.visualization(conversationId: conversation.id, body: ["action": "audience"])
            if !Task.isCancelled { canPublishVisualization = audience != nil }
        }
        .sheet(isPresented: $showVisualization) {
            TeamVisualizationComposer(conversation: conversation.id, model: context.model, person: context.userName)
        }
        .sheet(item: $schedulePresentation) { presentation in
            TeamChatSchedulesSheet(conversation: conversation.id, channelGeneration: context.channelAdmission,
                                   model: model, presentation: presentation, creatorName: context.userName,
                                   botName: { context.card(forKey: $0)?.name })
        }
        .onChange(of: context.channelAdmission) { _, _ in
            discussionCache.clear()
            showPost(nil)
            schedulePresentation = nil
        }
        .onChange(of: canShowSchedules) { _, allowed in if !allowed { schedulePresentation = nil } }
        .toolbar {
            ToolbarItem(placement: .principal) {
                let action: (() -> Void)? = context.pair == nil ? openDetails : onShowProfile
                let identity = HStack(spacing: 8) {
                    ConversationLead(conversation: conversation, label: context.label, participants: participants, size: 32)
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 4) {
                            Text(context.label).font(.headline).foregroundStyle(.primary).lineLimit(1)
                            if action != nil {
                                Image(systemName: "chevron.down")
                                    .font(.caption2.weight(.semibold)).foregroundStyle(.secondary).accessibilityHidden(true)
                            }
                        }
                        if let subtitle = context.subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                    }
                }
                Group {
                    if let action {
                        Button(action: action) { identity.padding(.horizontal, 5).minimumHitTarget(minWidth: 0) }
                            .buttonStyle(ConversationRowButtonStyle())
                            .clipShape(.rect(cornerRadius: 12))
                            .accessibilityHint(Text(LocalizedStringKey(context.pair == nil ? "teams_conversation_details" : "friends_menu_view_profile")))
                    } else {
                        identity
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("teams.conversation.header")
            }
            if context.pair == nil, let link = TeamShareLinks.link(teamID: context.team.id, conversation: conversation) {
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: link, subject: Text(verbatim: context.label)) {
                        Image(systemName: "square.and.arrow.up")
                    }
                    .accessibilityLabel(Text("teams_share_link"))
                    .accessibilityIdentifier("teams.conversation.share")
                }
            }
            // A friendship's chats read themselves, but connection recovery still belongs in the top bar.
            let canMarkRead = unread.isUnread && context.pair == nil
            if canShowSchedules || canMarkRead || connectionError || connectionOffline || (conversation.kind == "channel" && preferenceRow != nil) {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if canShowSchedules {
                            Button("teams_chat_schedules", systemImage: "calendar") { schedulePresentation = .list }
                                .accessibilityIdentifier("teams.conversation.schedules")
                        }
                        if conversation.kind == "channel", let preferenceRow {
                            InboxChannelNotificationMenu(row: preferenceRow)
                        }
                        if connectionError || connectionOffline {
                            Text(connectionError ? LocalizedStringKey(TeamsErrors.key(model.error)) : "teams_messages_offline")
                            Button("teams_reconnect", systemImage: "arrow.clockwise") { workspace.reconnect() }
                        }
                        if canMarkRead {
                            Button("teams_mark_read", systemImage: "checkmark.circle") { Task { await workspace.markRead(conversation.id) } }
                                .disabled(model.offline || workspace.messageBusy)
                        }
                    } label: {
                        Image(systemName: connectionError ? "exclamationmark.circle" : connectionOffline ? "wifi.slash" : "ellipsis.circle")
                    }
                    .accessibilityLabel(Text(connectionError ? LocalizedStringKey(TeamsErrors.key(model.error)) : connectionOffline ? "teams_offline_title" : "teams_conversation_menu"))
                    .accessibilityIdentifier("teams.conversation.more")
                }
            }
        }
        .sheet(isPresented: $showDetails) {
            TeamConversationDetailsSheet(conversationID: conversation.id)
        }
        .confirmationDialog(Text("teams_recall_confirm"), isPresented: Binding(get: { recalling != nil }, set: { if !$0 { recalling = nil } }), titleVisibility: .visible, presenting: recalling) { message in
            Button("teams_message_recall", role: .destructive) {
                Task { await workspace.run { try await model.queue(operation: "recall", text: "", messageId: message.id,
                    expectedChannelGeneration: context.channelAdmission) } }
            }
            Button("common_cancel", role: .cancel) {}
        } message: { _ in
            Text("teams_recall_confirm_detail")
        }
        // Why the Bot of a Bot DM stayed silent, for the person who maintains it: read from the Bot's log for this Chat, once, as soon as a task of the Bot has,
        // and only while there is a connection to read it over (it is read again when the connection returns).
        .task(id: TriageWanted(bot: reasonBot?.sharedBotId, conversationId: conversation.id, taskIds: silent, offline: model.offline)) {
            if let bot = reasonBot?.sharedBotId, !silent.isEmpty, !model.offline { await model.loadTriageReasons(sharedBotId: bot, conversationId: conversation.id, taskIds: silent) }
        }
        // The replies that wait for the viewer, who maintains a Bot of this Chat: read when the Chat opens, whenever `heldWatch` moves and when the connection returns, and only then.
        // The time left is kept while the Chat is on screen.
        .task(id: TeamHeldWanted(model: ObjectIdentifier(model), bots: heldBots, conversationId: conversation.id, online: !model.offline, watch: heldWatch)) {
            held.sync(model: model, bots: heldBots, conversationId: conversation.id, online: !model.offline, watch: heldWatch)
            await held.keepTime()
        }
        // The divider's anchor: the read mark as it was on opening, once the marks are known.
        .task(id: selectedReadReady) {
            if selectedReadReady, anchorSeq == nil || anchorSeq == Int.max {
                anchorSeq = max(conversation.lastReadSeq, model.inboxRow(for: conversation)?.readThrough ?? 0)
            } else if anchorSeq == nil {
                // Without a read mark there is no divider; never wait for it forever.
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
                if anchorSeq == nil { anchorSeq = Int.max }
            }
        }
        .onChange(of: ReadProgress(ref: readRef, sourceCursor: readRow?.sourceCursor, baseline: readBaseline,
                                   recalled: conversation.kind == "bot_dm" ? messages.filter { $0.recalled == true }.map(\.seq) : [])) { _, progress in
            guard progress.ref != nil else { return }
            // A delayed inbox response or a receipt from another device can close a gap
            // after the visible cells have already qualified.
            observeVisible([], context: context)
        }
    }

    /// The Bot of a Bot DM whose silences this person is told the reasons of, and the tasks of it that stayed silent.
    private struct TriageWanted: Equatable {
        let bot: String?
        let conversationId: String
        let taskIds: [String]
        let offline: Bool
    }

    private struct ReadProgress: Equatable {
        let ref: InboxRef?
        let sourceCursor: Int?
        let baseline: Int
        let recalled: [Int]
    }

    private struct PeerReceiptKey: Equatable {
        let uid: String
        let ref: InboxRef?
        let enabled: Bool
        let outgoingID: String?
    }

    private func authorizesExposure(_ ref: InboxRef, context: TeamConversationContext) -> Bool {
        let model = context.model
        if model.offline { return inbox.row(ref) != nil }
        return model.inboxRow(for: context.conversation)?.ref == ref
    }

    private func observeVisible(_ sequences: [Int], context: TeamConversationContext) {
        guard let ref = activeInboxRef else { return }
        if seenRef != ref {
            seenRef = ref
            seenMessages = InboxReadVisibility()
            viewedNotificationMessages.removeAll()
        }
        let row = context.model.inboxRow(for: context.conversation)
        let baseline = max(row?.readThrough ?? 0, context.conversation.lastReadSeq)
        let bridges: Set<Int> = context.conversation.kind == "bot_dm" ? Set(discussionIndex(context, window: windowFirst).transcript.messages.compactMap { message in
            InboxReadPolicy.bridge(recalled: message.recalled == true, authorKind: message.author.kind,
                                   authorUID: message.author.uid, viewer: context.uid) ? message.seq : nil
        }) : []
        let through = seenMessages.observe(sequences, after: baseline, bridges: bridges)
        if let row, through > baseline { inbox.sawContent(row, through: through) }
    }

    private func banners(_ context: TeamConversationContext) -> some View {
        let model = context.model
        return VStack(spacing: 0) {
            if !workspace.actionError.isEmpty, workspace.actionError != model.error {
                TeamsBanner(kind: .error, title: LocalizedStringKey(TeamsErrors.key(workspace.actionError)), actionTitle: "common_close") { workspace.clearActionError() }
            }
            // The replies that wait could not be read: the cards would show no draft and no buttons, so say why, unless the Chat is already saying the same.
            if !model.offline, held.list.status == .failed, let error = held.list.error, error != model.error {
                TeamsBanner(kind: .error, title: LocalizedStringKey(TeamHeldRules.errorKey(error)), actionTitle: "common_retry") { held.reload() }
                    .accessibilityIdentifier("teams.held.read.error")
            }
        }
    }

    // MARK: Stream

    private struct ScrollMetrics: Equatable {
        let nearBottom: Bool
        let container: CGFloat
    }

    private func stream(_ context: TeamConversationContext, discussion: TeamDiscussionCache.Entry,
                        readRef: InboxRef?, observationRef: InboxRef?) -> some View {
        let transcript = discussion.transcript
        let conversation = context.conversation
        let messages = transcript.messages
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let anchor = anchorSeq ?? Int.max
        let window = discussion.streamWindow(startId: startID, anchor: anchor, uid: context.uid, nowMs: nowMs, zone: timeZone)
        let start = window.start, rows = window.rows
        let byID = transcript.messagesByID
        let thread = context.model.cache?.threads[conversation.id]
        let newest = messages.last?.seq ?? 0
        // Re-evaluate when a real watermark replaces the timeout or the server catches up.
        let openingTarget = messages.first.flatMap { first in
            InboxReadPolicy.unreadStart(kind: conversation.kind, through: max(anchor, conversation.lastReadSeq,
                context.model.inboxRow(for: conversation)?.readThrough ?? 0),
                first: first.seq, last: newest, latest: conversation.lastSeq,
                online: !context.model.offline, unread: context.model.unread(of: conversation).count,
                automatic: seekOnOpen && verifiedMessageID == nil && windowFirst == nil)
        }
        let canShowReceipt = (conversation.kind == "dm" || conversation.kind == "friend_chat") && !context.model.offline
        let receiptRef = canShowReceipt ? activeInboxRef : nil
        let outgoing: TeamMessage? = receiptRef != nil && inbox.dmReceipts
            ? messages[start...].last(where: context.isMine).flatMap { $0.recalled == true ? nil : $0 }
            : nil
        let receiptID = peerRead.flatMap { through in
            outgoing.flatMap { $0.seq <= through ? $0.id : nil }
        }
        let unseen = messages.filter { $0.seq > seenSeq && !context.isMine($0) }.count
        let locked = TeamsComposeLogic.composerLock(
            uid: context.uid, kind: conversation.kind, participants: conversation.participants, readers: conversation.readers,
            bots: context.bots, botsLoaded: context.model.botsLoaded, botsUnverified: context.model.botsUnverified) != .none
        let replyRoots = discussion.replyRoots
        let outbox = context.model.visibleOutbox(conversation.id).filter { row in
            if row.intent.recoverableChannelFailure && openPostID == nil { return true }
            return row.intent.replyTo.flatMap { replyRoots[$0] } == openPostID
        }
        let earlierPosts = discussion.earlierPosts
        // A reply nobody asked for has no task in the Chat: it is a row of its own at the end, as the stream is.
        let heldList = held.list
        let heldRows = openPostID == nil ? TeamHeldRules.place(heldList.rows, listed: Set(context.model.tasks.map(\.taskId))).orphans : []
        let taskNotices = Set(context.model.tasks.compactMap { task in
            task.conversationId == conversation.id ? task.noticeMessageID(viewer: context.viewer) : nil
        })
        let placement = window.taskPlacement(conversation: conversation.id, messages: messages, tasks: context.model.tasks,
                                             older: context.model.hasOlderMessages,
                                             standalone: openPostID == nil && windowFirst == nil && !context.model.hasLaterMessages)
        let showPlaceholder = messages.isEmpty && outbox.isEmpty && windowFirst == nil &&
            heldRows.isEmpty && placement.head.isEmpty && placement.tail.isEmpty
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if notificationFailed {
                    Text("inbox_notice_unavailable").foregroundStyle(.secondary)
                }
                if let first = windowFirst {
                    if notificationWindow == nil, !notificationFailed { ProgressView("teams_loading_messages") }
                    if first > 1 {
                        Button("teams_messages_earlier") { windowFirst = max(1, first - TeamNotificationWindow.width) }
                    }
                    Button("teams_jump_latest") {
                        windowFirst = nil; notificationWindow = nil; startID = nil
                        Task { await Task.yield(); position.scrollTo(edge: .bottom) }
                    }
                }
                if showNotice {
                    TeamsNote(text: "teams_disclosure", systemImage: "lock.shield")
                        .padding(.horizontal, 16).padding(.vertical, 10)
                }
                if openPostID != nil, let cursor = nextPostReply {
                    Button("teams_messages_earlier") { Task { await loadPost(context, before: cursor) } }
                        .disabled(loadingPost)
                }
                if windowFirst == nil, openPostID == nil, start > 0 || context.model.hasOlderMessages {
                    Button {
                        seekOnOpen = false
                        if start > 0 {
                            showEarlier(messages: messages, start: start, rows: rows)
                        } else {
                            Task {
                                if let previous = await context.model.loadOlder() {
                                    startID = context.model.cache?.threads[conversationID]?.messages.first?.id
                                    await Task.yield()
                                    position.scrollTo(id: "message:" + previous, anchor: .top)
                                }
                            }
                        }
                    } label: {
                        Text("teams_messages_earlier").font(.subheadline.weight(.semibold)).frame(maxWidth: .infinity).minimumHitTarget(minWidth: 0)
                    }
                }
                ForEach(earlierPosts, id: \.self) { id in
                    Button("teams_settings_channel_open_thread") { showPost(id) }
                }
                if showPlaceholder {
                    if thread == nil && conversation.lastSeq > 0 {
                        ProgressView("teams_loading_messages")
                            .font(.footnote).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity).padding(.vertical, 24)
                    } else {
                        // Nothing here yet: the composer below is the action (U9).
                        TeamsStateView(systemImage: "bubble.left.and.bubble.right", title: "teams_preview_none", message: "teams_empty_thread_hint")
                            .frame(maxWidth: .infinity).padding(.vertical, 24)
                    }
                }
                taskRows(placement.head, context: context)
                ForEach(rows, id: \.key) { row in
                    switch row {
                    case let .date(_, atMs, kind):
                        StreamDateSeparator(text: TeamsTimeText.dayLabel(kind, atMs: atMs, locale: locale)).id(row.key)
                    case .unread:
                        StreamUnreadDivider().id(row.key)
                    case let .message(item, grouped):
                        if let message = byID[item.id] {
                            let exposed = visibleMessageIDs.contains(row.key)
                            let reading = exposed ? readRef : nil
                            let noticeID = message.notificationObservationID(viewer: context.uid, teamTaskNotices: taskNotices)
                            let observing = exposed && noticeID != nil ? observationRef : nil
                            TeamMessageCell(
                                message: message, grouped: grouped, context: context, quote: quote(of: message, byID: byID, context: context),
                                taskIDs: placement.inlineIDs[message.id] ?? [],
                                onReply: locked || !canReply(to: message, context: context) ? nil : { startReply($0, context: context) },
                                onEdit: context.isMine(message) && context.participant && message.decision == nil && message.kind != "visualization" && !(message.waitId != nil && message.artifactId != nil) ? { beginEdit($0) } : nil,
                                onRecall: context.isMine(message) && context.participant && message.decision == nil ? { recalling = $0 } : nil,
                                showsReadReceipt: message.id == receiptID,
                                onOpenSchedule: showsSchedules(context) ? { schedulePresentation = .receipt($0) } : nil)
                            .onInboxExposure { exposed in
                                if exposed { visibleMessageIDs.insert(row.key) }
                                else { visibleMessageIDs.remove(row.key) }
                            }
                            .onDisappear { visibleMessageIDs.remove(row.key) }
                            .task(id: reading) {
                                guard let reading else { return }
                                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                                guard !Task.isCancelled, reading == activeInboxRef, visibleMessageIDs.contains(row.key),
                                      !context.model.offline, inbox.canObserveSource(reading) else { return }
                                observeVisible([message.seq], context: context)
                            }
                            .task(id: observing) {
                                guard let observing, let messageID = noticeID,
                                      !viewedNotificationMessages.contains(messageID) else { return }
                                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                                guard !Task.isCancelled, observing == activeInboxRef, visibleMessageIDs.contains(row.key),
                                      authorizesExposure(observing, context: context) else { return }
                                if await inbox.observeSourceNotification(observing, messageID: messageID), observing == inboxRef {
                                    viewedNotificationMessages.insert(messageID)
                                }
                            }
                            .id(row.key)
                            if openPostID == nil, message.channelPost == true {
                                Button {
                                    showPost(message.id)
                                } label: {
                                    Label("teams_settings_channel_open_thread", systemImage: "text.bubble")
                                    if let stats = message.postStats { Text(stats.replies.formatted()).foregroundStyle(.secondary) }
                                }
                                .buttonStyle(.borderless)
                                .padding(.horizontal, 16)
                            }
                            taskRows(placement.after[message.id] ?? [], context: context)
                        }
                    }
                }
                taskRows(placement.tail, context: context)
                if windowFirst == nil, openPostID == nil, context.model.hasLaterMessages {
                    HStack {
                        Button("teams_live_load_more") {
                            Task {
                                if let previous = await context.model.loadLater() {
                                    startID = context.model.cache?.threads[conversationID]?.messages.first?.id
                                    await Task.yield()
                                    position.scrollTo(id: "message:" + previous, anchor: .bottom)
                                }
                            }
                        }
                        Button("teams_jump_latest") {
                            seekOnOpen = false
                            context.model.jumpToLatest()
                            startID = nil
                            Task { await Task.yield(); position.scrollTo(edge: .bottom) }
                        }
                    }
                    .disabled(context.model.loadingOlder)
                }
                if let first = windowFirst, first + TeamNotificationWindow.width <= conversation.lastSeq {
                    Button("teams_live_load_more") { windowFirst = first + TeamNotificationWindow.width }
                }
                ForEach(heldRows) { row in
                    TeamHeldCell(row: row, now: heldList.now, context: context, keeper: held)
                }
                ForEach(outbox) { row in
                    outboxCell(row, context: context, messages: messages)
                }
            }
            .padding(.vertical, 8)
            .scrollTargetLayout()
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .defaultScrollAnchor(showPlaceholder && heldRows.isEmpty ? .center : .bottom, for: .alignment)
        .scrollPosition($position)
        .onScrollPhaseChange { _, phase in
            if phase == .interacting { seekOnOpen = false }
        }
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: ScrollMetrics.self) { geometry in
            ScrollMetrics(nearBottom: geometry.contentSize.height - geometry.visibleRect.maxY < 48, container: geometry.containerSize.height)
        } action: { old, new in
            // The keyboard or a taller composer shrinks the viewport: keep the newest message in view if it was.
            if placed, old.nearBottom, old.container != new.container {
                position.scrollTo(edge: .bottom)
            } else if atBottom != new.nearBottom {
                atBottom = new.nearBottom
            }
        }
        .onChange(of: atBottom) { _, now in
            if now { seenSeq = newest }
        }
        .onChange(of: messages.last?.id) { _, _ in
            guard placed else { return }
            if windowFirst == nil, focusMessageID == nil, atBottom || (messages.last.map(context.isMine) ?? false) {
                position.scrollTo(edge: .bottom)
                seenSeq = newest
            }
        }
        .task(id: focusMessageID.flatMap { byID[$0]?.id }) {
            guard let target = focusMessageID, byID[target] != nil,
                  context.model.mayDisplayConversation(conversationID) else { return }
            await Task.yield()
            guard !Task.isCancelled else { return }
            placed = true
            position.scrollTo(id: "message:" + target, anchor: .center)
            focusMessageID = nil
        }
        .onChange(of: outbox.count) { old, new in
            if placed, new > old { position.scrollTo(edge: .bottom) }
        }
        .onChange(of: heldRows.count) { old, new in
            if placed, new > old, atBottom { position.scrollTo(edge: .bottom) }
        }
        .task(id: PeerReceiptKey(uid: context.uid, ref: receiptRef, enabled: inbox.dmReceipts, outgoingID: outgoing?.id)) {
            peerRead = nil
            guard outgoing != nil, let ref = receiptRef else { return }
            while inbox.dmReceipts, !Task.isCancelled {
                let value = await inbox.peerReceipt(ref)
                guard !Task.isCancelled, workspace.uid == context.uid, activeInboxRef == ref,
                      !context.model.offline, inbox.dmReceipts else { return }
                peerRead = value
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }
        // Opens at the first unread message (with a little context above it), else at the newest.
        .task(id: PlaceKey(anchored: anchorSeq != nil, loaded: thread != nil, target: openingTarget)) {
            guard anchorSeq != nil, thread != nil else { return }
            await Task.yield()
            guard !Task.isCancelled, focusMessageID == nil else { return }
            if let target = openingTarget, seekOnOpen {
                seekOnOpen = false
                windowFirst = target
                seenSeq = newest
                placed = true
                return
            }
            guard !placed else { return }
            if let divider = rows.firstIndex(of: .unread) {
                var index = divider, seen = 0
                while index > 0, seen < TeamsStreamLogic.unreadContext {
                    index -= 1
                    if case .message = rows[index] { seen += 1 }
                }
                // `atBottom` follows the scroll geometry: a thread that fits on screen does not move and stays at the
                // bottom (forcing it false here would never be undone, and the conversation would never be read).
                position.scrollTo(id: rows[index].key, anchor: .top)
            } else {
                position.scrollTo(edge: .bottom)
            }
            // The history on screen is what the reader has seen: the pill counts what arrives from here on.
            seenSeq = newest
            placed = true
        }
        .overlay(alignment: .bottomTrailing) {
            if placed && !atBottom {
                Button {
                    withAnimation(.lxMotion(reduceMotion, .spring(response: 0.3, dampingFraction: 1))) { position.scrollTo(edge: .bottom) }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.down").font(.body.weight(.semibold))
                        if unseen > 0 { Text("teams_new_messages_pill \(unseen)").font(.footnote.weight(.semibold)) }
                    }
                    .padding(.horizontal, 12)
                    .minimumHitTarget()
                    .background {
                        if unseen > 0 {
                            Capsule().fill(theme.accent.opacity(0.16)).background(.background, in: Capsule())
                        } else if reduceTransparency {
                            Capsule().fill(Color(uiColor: .secondarySystemGroupedBackground))
                        } else {
                            Capsule().fill(.regularMaterial)
                        }
                    }
                    .shadow(color: .black.opacity(0.14), radius: 7, y: 3)
                }
                .buttonStyle(ComposerActionButtonStyle())
                .padding(12)
                .accessibilityLabel(Text(LocalizedStringKey(unseen > 0 ? "teams_new_messages_pill \(unseen)" : "teams_jump_latest")))
                .accessibilityIdentifier("teams.stream.jump")
            }
        }
        .accessibilityIdentifier("teams.stream")
    }

    private struct PlaceKey: Equatable {
        let anchored: Bool
        let loaded: Bool
        let target: Int?
    }

    private func taskRows(_ tasks: [TeamTask], context: TeamConversationContext) -> some View {
        ForEach(tasks) { task in
            TeamConversationTaskCard(task: task, context: context)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
        }
    }

    /// Shows the 100 messages before the oldest one on screen, and keeps the reader where they were.
    private func showEarlier(messages: [TeamMessage], start: Int, rows: [StreamRow]) {
        let keep = rows.first { if case .message = $0 { true } else { false } }?.key
        let newStart = max(0, start - TeamsStreamLogic.windowSize)
        startID = messages[newStart].id
        workspace.messaging?.refreshTasks()
        if let keep {
            Task {
                await Task.yield()
                position.scrollTo(id: keep, anchor: .top)
            }
        }
    }

    private func quote(of message: TeamMessage, byID: [String: TeamMessage], context: TeamConversationContext) -> TeamMessageQuote? {
        guard let replyID = message.replyTo else { return nil }
        // A reply to a message that is not loaded says only that it is a reply (as Android does); the spec's snippet is 90 characters.
        guard let target = byID[replyID] else { return TeamMessageQuote(author: "", text: String(localized: "teams_message_reply")) }
        return TeamMessageQuote(
            author: context.identity(of: target).name,
            text: target.recalled == true ? String(localized: "teams_message_recalled") : said(target))
    }

    // MARK: Composer actions

    private func showPost(_ id: String?) {
        openPostID = id; postRoot = nil; postReplies = []; nextPostReply = nil; postError = false; loadingPost = false
        postRequest = nil; focusMessageID = nil; windowFirst = nil; notificationWindow = nil; notificationFailed = false
        if draft.answer == nil { draft.replyToID = nil }
        startID = nil
    }

    private func showNotifiedMessage(_ target: String, context: TeamConversationContext) async {
        showPost(nil)
        do {
            guard let message = try await context.model.verifiedMessages([target], in: conversationID).first,
                  let destination = TeamNotificationDestination(message: message, kind: context.conversation.kind,
                      alreadyLoaded: context.model.transcriptIndex(conversationID).messagesByID[target] != nil) else {
                if !Task.isCancelled { notificationFailed = true }
                return
            }
            try Task.checkCancellation()
            switch destination {
            case let .post(root):
                showPost(root)
                if message.postId != nil { postReplies = [message] }
            case let .timeline(first):
                windowFirst = first
                startID = target
            }
            focusMessageID = target
        } catch is CancellationError {} catch { if !Task.isCancelled { notificationFailed = true } }
    }

    private func loadPost(_ context: TeamConversationContext, before: Int? = nil) async {
        guard let id = openPostID, before == nil || !loadingPost else { return }
        let request = UUID()
        postRequest = request
        loadingPost = true
        defer { if postRequest == request { loadingPost = false; postRequest = nil } }
        do {
            let page = try await context.model.postHistory(id, before: before)
            let loaded = before == nil ? try await context.model.verifiedMessages(postReplies.map(\.id), in: conversationID) : postReplies
            try Task.checkCancellation()
            guard openPostID == id, postRequest == request, context.model.mayDisplayConversation(conversationID) else { return }
            let previousIDs = postRoot == nil ? Set<String>() : Set(postReplies.map(\.id))
            nextPostReply = page.continuation(previousIDs: previousIDs, previousNext: nextPostReply, loadingOlder: before != nil)
            postRoot = postRoot?.newerVersion(page.root) ?? page.root
            postReplies = TeamMessage.mergeVersions(loaded + page.replies)
            postError = false
        } catch is CancellationError {
        } catch { if openPostID == id && postRequest == request { postError = true } }
    }

    private func canReply(to message: TeamMessage, context: TeamConversationContext) -> Bool {
        guard message.recalled != true, draft.answer == nil, savedDraft?.answer == nil else { return false }
        if message.author.kind == "shared_bot", message.waitId != nil, message.approval == nil,
           context.answerableWait(of: message) == nil { return false }
        let conversation = context.conversation
        guard conversation.kind == "channel" else { return true }
        if conversation.channelPosting.mode == "posts" {
            return openPostID != nil && postRoot?.recalled != true && message.discussionRoot == openPostID &&
                conversation.channelPosting.allows(principal: "user:\(context.uid)", replying: true)
        }
        return message.discussionRoot == nil && conversation.channelPosting.allows(principal: "user:\(context.uid)", replying: false)
    }

    private func canCompose(_ context: TeamConversationContext, messages: [TeamMessage]) -> Bool {
        guard context.participant else { return false }
        guard context.conversation.kind == "channel" else { return true }
        let posting = context.conversation.channelPosting
        if let openPostID {
            guard posting.mode == "posts", messages.contains(where: { $0.id == openPostID && $0.recalled != true }) else { return false }
        } else if posting.mode == "posts", draft.replyToID != nil {
            return false
        }
        return posting.allows(principal: "user:\(context.uid)", replying: openPostID != nil)
    }

    private func replying(_ context: TeamConversationContext, messages: [TeamMessage]) -> (author: String, text: String)? {
        if let answer = draft.answer, !messages.contains(where: { $0.id == answer.questionId }) {
            return (context.strings.bot, String(localized: "teams_task_waiting"))
        }
        guard let id = draft.replyToID, let target = messages.first(where: { $0.id == id }) else { return nil }
        return (context.identity(of: target).name, target.recalled == true ? String(localized: "teams_message_recalled") : said(target))
    }

    /// A one-line snippet of a message; one of files alone is said by their names.
    private func said(_ message: TeamMessage) -> String {
        TeamsComposeLogic.snippet(TeamAttachments.said(text: message.text, names: message.files.map(\.name)))
    }

    private func carriesFiles(_ context: TeamConversationContext) -> Bool { editing == nil && draft.answer == nil }

    private func cancelReply() {
        if draft.answer != nil, !draft.text.isEmpty { discardAnswer = true }
        else { draft.cancelReply() }
    }

    // MARK: Voice

    /// What the voice input shows while it is used (as in a chat): how to set it up when it cannot listen — the
    /// box stays usable for typing — or what it is hearing.
    @ViewBuilder
    private var voicePanel: some View {
        if let voice {
            let settings = { navigation.showSettings(.voice, origin: navigation.selectedTab) }
            if let guidance = AudioSetupGuidance.forPhase(voice.phase, message: voice.statusDetail) {
                AudioSetupBanner(guidance: guidance, onConfigure: settings, onDismiss: voice.close, accountName: voice.quotaAccountName)
            } else if voice.isPresented {
                InlineVoicePanel(controller: voice, onConfigure: settings)
            }
        }
    }

    /// The microphone button: starts listening, or ends it so the words are recognized. The words are added to the
    /// box of the conversation they were spoken in, for the viewer to read, change and send; they are never sent
    /// from here, and ones that arrive after the account, the team or the membership changed are dropped.
    private func toggleVoice() {
        guard selectedTabIsVisible else { return }
        let controller = voice ?? VoiceInteractionController()
        voice = controller
        switch controller.capturePhase {
        case .idle:
            let key = workspace.draftKey(conversationID)
            composerFocused = false
            controller.startDictation { heard in
                guard selectedTabIsVisible, workspace.draftKey(conversationID) == key else { return }
                let next = TeamsComposeLogic.appendingTranscript(heard, to: draft.text)
                // Dictation appends to this draft, so any existing ranges stay at their offsets.
                draft.text = next
            }
        case .listening:
            controller.finishListening()
        case .finishing:
            break
        }
    }

    private func startReply(_ message: TeamMessage, context: TeamConversationContext) {
        if editing != nil { endEdit() }
        guard draft.answer == nil, ownedDraftKey == workspace.draftKey(conversationID), workspace.messaging === context.model else { return }
        if message.author.kind == "shared_bot", let waitId = message.waitId, message.approval == nil {
            guard let taskId = message.taskId else { return }
            draft.answer = TeamAnswerBinding(uid: context.uid, teamId: context.team.id, generation: context.team.generation,
                conversationId: conversationID, channelGeneration: context.channelAdmission, taskId: taskId,
                questionId: message.id, waitId: waitId)
            draft.targets = []
        }
        draft.replyToID = message.id
        composerFocused = true
    }

    /// An edit borrows the box: the draft is set aside and comes back when the edit ends.
    private func beginEdit(_ message: TeamMessage) {
        // Words still being spoken were for the message set aside, not for the one being changed.
        voice?.cancelDictation()
        if editing == nil { savedDraft = draft }
        editing = message
        draft = TeamComposerDraft()
        draft.text = message.text
        draft.mentionEntities = message.mentionEntities
        draft.formats = TeamMessageFormat.isValid(message.formats ?? [], in: message.text) ? message.formats : nil
        composerFocused = true
    }

    private func endEdit() {
        voice?.cancelDictation()
        editing = nil
        draft = savedDraft ?? TeamComposerDraft()
        savedDraft = nil
    }

    private func outboxCell(_ row: TeamOutboxRow, context: TeamConversationContext, messages: [TeamMessage]) -> TeamOutboxCell {
        let intent = row.intent
        let mode = context.conversation.channelPosting.mode
        let mayConfirm = intent.error == "CHANNEL_MODE_CHANGED" && intent.replyTo == nil &&
            intent.channelGeneration == context.conversation.channelGeneration(for: context.uid) &&
            canCompose(context, messages: messages)
        let mayRecover = intent.recoverableChannelFailure && editing == nil && draft.isEmpty &&
            workspace.files(for: conversationID).isEmpty
        let confirm: (() -> Void)? = mayConfirm ? {
            Task { await workspace.run { try await context.model.confirmChannelRetry(row.id, mode: mode) } }
        } : nil
        let recover: (() -> Void)? = mayRecover ? {
            Task { await recoverDraft(intent, context: context) }
        } : nil
        return TeamOutboxCell(intent: intent, acknowledged: row.acknowledged, onConfirmMode: confirm, onRecover: recover) {
            Task { await workspace.run { try await context.model.discard(row.id) } }
        }
    }

    private func recoverDraft(_ intent: TeamMessageIntent, context: TeamConversationContext) async {
        await workspace.run {
            let ownerKey = workspace.draftKey(conversationID)
            try await workspace.recoverFiles(for: intent) {
                ownedDraftKey == ownerKey && ownerKey == workspace.draftKey(conversationID) &&
                    draft.isEmpty && workspace.files(for: conversationID).isEmpty
            }
            showPost(nil)
            draft.text = intent.text
            draft.mentionEntities = intent.mentionEntities
            draft.formats = intent.formats
            draft.targets = intent.targets ?? []
            workspace.setDraft(draft, for: conversationID)
            try await context.model.discard(intent.id)
            composerFocused = true
        }
    }

    private func send(_ context: TeamConversationContext) async {
        let ownerKey = workspace.draftKey(conversationID)
        guard ownedDraftKey == ownerKey, editing != nil || canCompose(context, messages: discussionIndex(context).transcript.messages) else { return }
        let submittedDraft = draft
        let body = submittedDraft.text, targets = submittedDraft.targets, changing = editing
        let reply = changing == nil ? submittedDraft.replyToID ?? openPostID : nil
        // A reply to a Bot's question that still waits for the viewer is its answer: it continues that task and asks no Bot.
        let answer = submittedDraft.answer
        let entities = TeamMentionEntity.valid(submittedDraft.mentionEntities ?? [], in: body)
            .filter { context.conversation.participants.contains("user:\($0.userId)") }
        // The files are this conversation's draft's, read at the moment of sending: no other conversation's are ever sent here.
        let files = changing == nil && answer == nil ? workspace.files(for: conversationID) : []
        let runs = submittedDraft.formats ?? []
        guard TeamAttachments.canSend(text: body, files: files), TeamMessageFormat.isValid(runs, in: body) else { return }
        let formats = !runs.isEmpty || changing?.formats?.isEmpty == false ? runs : nil
        let sent = await workspace.run {
            let model = context.model
            if let answer {
                guard reply == answer.questionId, changing == nil else { throw TeamMessageFailure(code: "WAIT_CLOSED") }
                try await model.queueAnswer(answer, text: body, formats: formats)
                return
            }
            // A Bot the viewer picked may have been revoked since: the draft is never sent with a stale target.
            if changing == nil, targets.contains(where: { key in !model.bots.contains { $0.sharedBotId == key && $0.selectable } }) {
                throw TeamMessageFailure(code: "BOT_USE_REQUIRED")
            }
            guard model.selected == conversationID else { throw TeamMessageFailure(code: "INVALID_INPUT") }
            try await model.queue(operation: changing == nil ? "create" : "edit", text: body, messageId: changing?.id, replyTo: reply, targets: changing == nil ? targets : [], files: files,
                mentionEntities: !entities.isEmpty || changing?.mentionEntities?.isEmpty == false ? entities : nil, formats: formats,
                expectedChannelMode: context.conversation.kind == "channel" ? context.conversation.channelPosting.mode : nil,
                expectedChannelGeneration: context.channelAdmission)
        }
        guard sent, ownedDraftKey == ownerKey, workspace.draftKey(conversationID) == ownerKey, workspace.messaging === context.model else { return }
        if answer != nil {
            if draft == submittedDraft { draft = TeamComposerDraft() }
            return
        }
        workspace.filesSent(files.map(\.uploadId), in: conversationID)
        if changing != nil {
            // The set-aside draft comes back (Desktop: `onClearEditing` restores the text kept while editing).
            endEdit()
        } else {
            if draft.targets == targets { draft.targets = [] }
            // Both text and mentions can change while the message is being saved.
            if draft.text == body && draft.mentionEntities == submittedDraft.mentionEntities && draft.formats == submittedDraft.formats {
                draft.text = ""
                draft.mentionEntities = nil
                draft.formats = nil
            }
        }
        if reply != nil, draft.replyToID == reply { draft.replyToID = nil }
    }
}
