import SwiftUI
import UIKit

/// Where a push in the Teams tab goes.
enum TeamsRoute: Hashable {
    case conversation(String)
    case details
    case manageTeam
    case botDetails(String)
}

/// The Teams tab (spec §6): the selected team's conversations, a conversation, and the team's details. It reads
/// the shell state from the environment: `TabCoordinator` (join-link hand-off, depth, re-tap requests),
/// `AppNavigationModel` (the sign-in jump to Settings/Account, which remembers this tab as the way back) and
/// the app-level `TeamsWorkspace` (data; started by the app root, never by this tab).
///
/// - Phones: one `NavigationStack`: the list, a pushed conversation, a pushed details page. The tab bar leaves
///   with a push (`hidesTabBarWhenPushed`).
/// - Wide layouts (`isWideLayout`): the list, the open conversation and, on request, the details side by side
///   inside the tab; the tab bar stays.
struct TeamsTab: View {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(TabCoordinator.self) private var tabs
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.isWideLayout) private var wide
    @Environment(\.mainDrawerIsPersistent) private var persistentDrawer
    @Environment(\.scenePhase) private var scenePhase

    @State private var path: [TeamsRoute] = []
    @State private var sheet: TeamsSheet?
    /// A shared link named a team the viewer is not in, or a Bot no longer shared.
    @State private var linkUnavailable = false
    /// The team whose conversation (or details) a shared link just opened. The selection change of that same update,
    /// which selected the link's team, keeps it instead of resetting navigation.
    @State private var linkOpenedTeam: String?
    @State private var inboxService: InboxRef?
    /// What the join sheet starts with: the code of a `team/join` link, else nothing. A link never joins by itself.
    @State private var joinPrefill = ""
    @State private var channelInvite: ChannelInvitePresentation?
    @State private var channelInviteTeamCode = ""
    @State private var pastedChannel: ChannelInvitePresentation?
    @State private var navigationRevision = 0
    @State private var scrollToTop = 0
    /// Wide layout: the conversation in the middle pane, and whether the details pane is open.
    @State private var paneConversation = ""
    @State private var noticeMessageID: String?
    @State private var noticeRequest: UUID?
    @State private var paneDetails: PaneDetails?

    private enum PaneDetails: Equatable {
        case team
        case bot(String)
        case conversation(String)
    }
    private struct ChannelInvitePresentation: Identifiable {
        let id = UUID()
        let uid: String
        let invite: ChannelInviteIntent
    }
    /// The open conversation as `<uid>\n<teamID>\n<conversationID>`. It survives the process being killed (spec §2.3);
    /// it is only restored for the same account and team, and only while the conversation is still in the directory.
    @SceneStorage("teams.openConversation") private var storedOpen = ""
    @State private var restoredOpen = false
    @State private var sceneSessionID = ""

    var body: some View {
        content
            .background(TeamsSceneSessionReader { id in
                guard sceneSessionID != id else { return }
                sceneSessionID = id
                if let snapshot = try? TeamsSceneNavigationStore().read(sceneID: id) { storedOpen = snapshot }
                restoreOpenConversation()
            }.frame(width: 0, height: 0).allowsHitTesting(false).accessibilityHidden(true))
            .sheet(item: $channelInvite) { current in
                let isCurrent = {
                    channelInvite?.id == current.id && workspace.uid == current.uid && tabs.selected == .teams &&
                        tabs.channelInvite == nil && tabs.teamInboxRequest == nil && tabs.teamLinkRequest == nil
                }
                NativeChannelInvitation(invite: current.invite, teamCode: channelInviteTeamCode, isCurrent: isCurrent, activate: { teamID in
                    guard isCurrent() else { return }
                    linkOpenedTeam = teamID
                    workspace.selectTeam(teamID)
                }) { teamID, conversationID in
                    guard isCurrent() else { return }
                    channelInvite = nil
                    linkOpenedTeam = teamID
                    workspace.selectTeam(teamID)
                    open(conversationID)
                } close: {
                    if channelInvite?.id == current.id { channelInvite = nil }
                }
            }
            .onChange(of: tabs.channelInvite, initial: true) { _, _ in consumeChannelInvite() }
            .onChange(of: workspace.uid) { _, uid in
                if channelInvite?.uid != uid { channelInvite = nil }
                if uid != nil { consumeChannelInvite() }
            }
            .sheet(item: $sheet, onDismiss: {
                if let pending = pastedChannel, workspace.uid == pending.uid {
                    channelInviteTeamCode = ""; channelInvite = pending
                }
                pastedChannel = nil
            }) { sheetContent($0) }
            .alert(Text("teams_link_unavailable"), isPresented: $linkUnavailable) { Button("common_ok", role: .cancel) {} }
            .sheet(item: $inboxService) { ref in HostedServicesView(inboxDestination: ref) }
            .onChange(of: tabs.teamsHomeRequested, initial: true) { _, requested in
                guard requested else { return }
                tabs.teamsHomeRequested = false
                restoredOpen = true
                sheet = nil
                channelInvite = nil
                inboxService = nil
                linkUnavailable = false
                linkOpenedTeam = nil
                resetNavigation()
                rememberOpen(nil)
            }
            .onChange(of: tabs.teamInboxRequest, initial: true) { _, _ in consumeInbox() }
            .onChange(of: tabs.teamServiceInboxRequest, initial: true) { _, value in
                guard let value else { return }
                tabs.teamServiceInboxRequest = nil
                sheet = nil
                inboxService = value
            }
            .onChange(of: workspace.teams) { _, _ in consumeInbox() }
            .onChange(of: linkProgress, initial: true) { _, _ in consumeLink() }
            .onChange(of: tabs.teamsJoinCode, initial: true) { _, _ in consumeJoinCode() }
            .onChange(of: workspace.uid) { _, uid in
                resetNavigation()
                sheet = nil
                if uid != nil { consumeJoinCode() }
            }
            .onChange(of: workspace.selectedTeamID) { _, team in
                if linkOpenedTeam != team { resetNavigation() }
                linkOpenedTeam = nil
                consumeInbox()
            }
            .onChange(of: path) { _, routes in
                navigationRevision += 1
                reportDepth()
                guard !wide else { return }
                let open = routes.compactMap { route -> String? in if case let .conversation(id) = route { id } else { nil } }.first
                // Back at the list: the thread listener of the conversation that was open closes.
                if open == nil { workspace.openConversation("") }
                rememberOpen(open)
            }
            .onChange(of: paneConversation) { _, _ in navigationRevision += 1 }
            .onChange(of: paneDetails) { _, _ in navigationRevision += 1 }
            .onChange(of: tabs.selected) { _, _ in navigationRevision += 1 }
            .onChange(of: wide, initial: true) { _, _ in
                reportDepth()
                restorePane()
            }
            .onChange(of: paneConversation) { _, id in
                guard wide else { return }
                if id.isEmpty { workspace.openConversation("") }
                // Details of the conversation that was open follow the one that is open now.
                if case .conversation = paneDetails { paneDetails = id.isEmpty ? nil : .conversation(id) }
                rememberOpen(id.isEmpty ? nil : id)
            }
            .onChange(of: workspace.messaging?.directoryReady ?? false, initial: true) { _, _ in
                restoreOpenConversation()
                restorePane()
            }
            .onChange(of: tabs.popToRootRequests[.teams]) { _, _ in path = [] }
            .onChange(of: tabs.scrollToTopRequests[.teams]) { _, _ in scrollToTop += 1 }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { workspace.foregrounded() }
            }
    }

    // MARK: Layouts

    @ViewBuilder
    private var content: some View {
        if wide, let uid = workspace.uid, let team = workspace.team {
            widePanes(uid: uid, team: team)
        } else {
            NavigationStack(path: $path) {
                root
                    .navigationTitle(AppTab.teams.title)
                    .mainDrawerToolbar(.teams, titleDisplayMode: .large, enabled: !tabs.teamsFromMessages)
                    .toolbar { teamsNavigationButton }
                    .navigationDestination(for: TeamsRoute.self) { destination($0) }
            }
        }
    }

    /// The root of the phone stack: the list, or the reason there is none.
    @ViewBuilder
    private var root: some View {
        if let uid = workspace.uid {
            if let team = workspace.team {
                TeamsListView(
                    uid: uid, team: team, scrollToTop: scrollToTop,
                    teamSwitcherBelowTitle: !persistentDrawer && !tabs.teamsFromMessages,
                    onOpen: { open($0) }, onSwitchTeam: { sheet = .switcher }, onDetails: { showDetails() }, onNew: { sheet = $0 })
            } else if workspace.loading || !workspace.selectedTeamID.isEmpty {
                loadingView
            } else if workspace.teams.isEmpty {
                if workspace.loadError.isEmpty { noTeamsView } else { failedView }
            } else {
                chooseView
            }
        } else {
            signedOutView
        }
    }

    @ToolbarContentBuilder private var teamsNavigationButton: some ToolbarContent {
        if tabs.teamsFromMessages {
            ToolbarItem(placement: .topBarLeading) {
                Button(AppTab.messages.title, systemImage: "chevron.backward") { navigation.userSelectedTab(.messages) }
                    .accessibilityIdentifier("teams.back.messages")
            }
        }
    }

    private func widePanes(uid: String, team: TeamSummary) -> some View {
        HStack(spacing: 0) {
            NavigationStack {
                TeamsListView(
                    uid: uid, team: team, selectedConversation: paneConversation, scrollToTop: scrollToTop,
                    onOpen: { open($0) }, onSwitchTeam: { sheet = .switcher }, onDetails: { showDetails() }, onNew: { sheet = $0 })
                    .navigationTitle(AppTab.teams.title)
                    .navigationBarTitleDisplayMode(.large)
                    .toolbar { teamsNavigationButton }
            }
            .frame(width: 360)
            Divider()
            NavigationStack {
                if paneConversation.isEmpty {
                    paneEmpty.toolbar(.hidden, for: .navigationBar)
                } else {
                    TeamConversationView(
                        conversationID: paneConversation, onGone: { paneConversation = "" },
                        onShowDetails: { paneDetails = .conversation(paneConversation) },
                        sourceCovered: sourceCovered, verifiedMessageID: noticeMessageID, notificationRequest: noticeRequest)
                        .id(team.id + ":" + paneConversation)
                }
            }
            .frame(maxWidth: .infinity)
            if let paneDetails {
                Divider()
                NavigationStack {
                    switch paneDetails {
                    case .team:
                        TeamDetailsPage(onOpenConversation: { open($0) }, onClose: { self.paneDetails = nil }, showsClose: true, navigationRevision: activeNavigationRevision)
                    case let .bot(id):
                        TeamDetailsPage(onOpenConversation: { open($0) }, onClose: { self.paneDetails = nil }, showsClose: true, selectedBotID: id)
                    case let .conversation(id):
                        TeamConversationDetailsSheet(conversationID: id, onClose: { self.paneDetails = nil })
                    }
                }
                .frame(width: 360)
            }
        }
    }

    private var paneEmpty: some View {
        let none = workspace.messaging?.cache?.conversations.isEmpty == true
        return TeamsStateView(
            systemImage: "bubble.left.and.bubble.right",
            title: none ? "teams_no_conversations" : "teams_choose_conversation",
            message: none ? "teams_no_conversations_hint" : nil)
    }

    @ViewBuilder
    private func destination(_ route: TeamsRoute) -> some View {
        switch route {
        case let .conversation(id):
            TeamConversationView(conversationID: id, onBack: { pop(route) },
                                 sourceCovered: sourceCovered, verifiedMessageID: noticeMessageID, notificationRequest: noticeRequest)
                .id(id)
                .navigationBarBackButtonHidden()
        case .details, .manageTeam:
            TeamDetailsPage(
                onOpenConversation: { open($0) }, onClose: { path = [] },
                onBack: { pop(route) },
                onManage: {
                    guard path.last == .details else { return }
                    path.append(.manageTeam)
                },
                managing: route == .manageTeam, navigationRevision: activeNavigationRevision)
        case let .botDetails(id):
            TeamDetailsPage(onOpenConversation: { open($0) }, onClose: { path = [] }, selectedBotID: id)
        }
    }

    private func pop(_ route: TeamsRoute) {
        guard path.last == route else { return }
        path.removeLast()
    }

    private var sourceCovered: Bool { sheet != nil || inboxService != nil || channelInvite != nil }
    private func activeNavigationRevision() -> Int { tabs.selected == .teams ? navigationRevision : -1 }

    // MARK: States without a list

    private var signedOutView: some View {
        TeamsStateView(systemImage: "person.crop.circle", title: "remote_signed_out_title", message: "teams_signin") {
            Button("remote_sign_in") { navigation.showSettings(.account, origin: .teams) }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("teams.signin")
        }
        .accessibilityIdentifier("teams.signedout")
    }

    private var loadingView: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text("teams_loading").font(.footnote).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("teams.loading")
    }

    private var failedView: some View {
        TeamsStateView(systemImage: "exclamationmark.triangle", title: "teams_load_failed", message: LocalizedStringKey(TeamsErrors.key(workspace.loadError))) {
            Button("common_retry") { workspace.scheduleRefresh() }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("teams.retry")
        }
        .accessibilityIdentifier("teams.failed")
    }

    private var noTeamsView: some View {
        TeamsStateView(systemImage: "person.2", title: "teams_empty_title", message: "teams_empty") {
            VStack(spacing: 8) {
                Button("teams_create") { sheet = .createTeam }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("teams.empty.create")
                Button("teams_join") { joinPrefill = ""; sheet = .joinTeam }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("teams.empty.join")
                Button { sheet = .services } label: { Text("services_title").minimumHitTarget(minWidth: 0) }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("teams.empty.services")
            }
        }
        .accessibilityIdentifier("teams.empty")
    }

    private var chooseView: some View {
        TeamsStateView(systemImage: "person.2", title: "teams_choose_team") {
            Button("teams_switch_team") { sheet = .switcher }
                .buttonStyle(.borderedProminent)
        }
    }

    // MARK: Sheets

    @ViewBuilder
    private func sheetContent(_ sheet: TeamsSheet) -> some View {
        switch sheet {
        case .switcher:
            TeamSwitcherSheet(
                onSelect: { id in
                    self.sheet = nil
                    // Choosing a team drops a link still waiting (a Bot list that will not load), which would pull its team back.
                    tabs.teamLinkRequest = nil
                    workspace.selectTeam(id)
                },
                onCreate: { self.sheet = .createTeam },
                onJoin: {
                    joinPrefill = ""
                    self.sheet = .joinTeam
                },
                onDetails: {
                    self.sheet = nil
                    showDetails()
                },
                onServices: { self.sheet = .services })
        case .createTeam:
            CreateTeamSheet { self.sheet = nil }
        case .joinTeam:
            JoinTeamSheet(prefill: joinPrefill, onChannel: { invite in
                if let uid = workspace.uid { pastedChannel = ChannelInvitePresentation(uid: uid, invite: invite) }
                self.sheet = nil
            }) { self.sheet = nil }
        case .services:
            HostedServicesView()
        case .newMessage, .newChannel, .newBot:
            if let uid = workspace.uid {
                NewConversationSheet(mode: sheet, uid: uid) { id in
                    self.sheet = nil
                    open(id)
                }
            }
        }
    }

    // MARK: Navigation

    private func consumeInbox() {
        guard workspace.uid != nil, let request = tabs.teamInboxRequest else { return }
        let ref = request.ref
        guard let team = workspace.teams.first(where: { $0.id == ref.sourceId && $0.generation == ref.generation }) else { return }
        channelInvite = nil
        if workspace.selectedTeamID != team.id {
            workspace.selectTeam(team.id)
            return
        }
        tabs.teamInboxRequest = nil
        open(ref.conversationId, verifiedMessageID: request.verifiedMessageID)
    }

    /// What a shared link waits on: the request, the team list, the selection, the open team's conversations and Bots.
    private var linkProgress: [String] {
        guard let request = tabs.teamLinkRequest else { return [] }
        let model = workspace.messaging
        return ["\(request)", "\(workspace.listed)", workspace.teams.map(\.id).joined(separator: ","), workspace.selectedTeamID,
                model?.cache?.teamId ?? "", "\(model?.directoryFromServer ?? false)", "\(model?.botsLoaded ?? false)", "\(model?.bots.count ?? 0)", "\(model?.directoryRevision ?? 0)"]
    }

    private func consumeLink() {
        guard let request = tabs.teamLinkRequest else { return }
        let model = workspace.messaging
        if let model, workspace.selectedTeamID == request.teamID, model.cache?.teamId == request.teamID,
           model.directoryFromServer {
            switch request {
            case .conversation(_, let id):
                guard model.resolveConversation(id) else { return }
            case .bot:
                // A bot link searches all of this viewer's DMs before offering to create one.
                if !model.completeDirectory { model.loadMoreConversations(); return }
            }
        }
        switch TeamShareLinks.step(request, uid: workspace.uid, listed: workspace.listed, teamIDs: workspace.teams.map(\.id),
                                   selectedTeamID: workspace.selectedTeamID, cacheTeamID: model?.cache?.teamId,
                                   directoryFromServer: model?.directoryFromServer ?? false, botsLoaded: model?.botsLoaded ?? false,
                                   bots: model?.bots ?? [], conversations: model?.listedConversations ?? []) {
        case .wait: return
        case .selectTeam:
            channelInvite = nil
            workspace.selectTeam(request.teamID)
        case .unavailable:
            channelInvite = nil
            tabs.teamLinkRequest = nil
            linkUnavailable = true
        case let .open(id):
            tabs.teamLinkRequest = nil
            linkOpenedTeam = workspace.selectedTeamID
            open(id)
        case let .botDetails(id):
            channelInvite = nil
            tabs.teamLinkRequest = nil
            linkOpenedTeam = workspace.selectedTeamID
            if wide { paneDetails = .bot(id) } else { path = [.botDetails(id)] }
        }
    }

    private func open(_ id: String, verifiedMessageID: String? = nil) {
        noticeMessageID = verifiedMessageID
        noticeRequest = verifiedMessageID.map { _ in UUID() }
        channelInvite = nil
        if wide { paneConversation = id } else { path = [.conversation(id)] }
    }

    private func showDetails() {
        if wide { paneDetails = .team } else { path = [.details] }
    }

    private func reportDepth() {
        tabs.reportDepth(.teams, wide ? 0 : path.count)
    }

    /// Another account or another team: what was open belonged to the old one.
    private func resetNavigation() {
        noticeMessageID = nil
        path = []
        paneConversation = ""
        paneDetails = nil
    }

    private func rememberOpen(_ id: String?) {
        if let id, let uid = workspace.uid, let team = workspace.team {
            storedOpen = [uid, team.id, id].joined(separator: "\n")
        } else {
            storedOpen = ""
        }
        if !sceneSessionID.isEmpty { try? TeamsSceneNavigationStore().write(storedOpen, sceneID: sceneSessionID) }
    }

    /// After the process was killed: the conversation that was open comes back, with membership checked by the exact listener.
    private func restoreOpenConversation() {
        guard !sceneSessionID.isEmpty, !restoredOpen, !storedOpen.isEmpty,
              tabs.channelInvite == nil, tabs.teamsJoinCode == nil,
              let model = workspace.messaging, model.directoryReady,
              let uid = workspace.uid, let team = workspace.team else { return }
        restoredOpen = true
        let parts = storedOpen.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3, parts[0] == uid, parts[1] == team.id, !parts[2].isEmpty,
              !parts[2].contains("/"), model.mayDisplayConversation(parts[2]) else { return }
        open(parts[2])
    }

    /// The wide layout reopens the conversation that was open when the team was last on screen.
    private func restorePane() {
        guard wide, paneConversation.isEmpty, let team = workspace.team, let id = workspace.rememberedConversation(for: team.id),
              workspace.messaging?.mayDisplayConversation(id) == true else { return }
        paneConversation = id
    }

    private func consumeChannelInvite() {
        guard let uid = workspace.uid, let invite = tabs.channelInvite else { return }
        // Restoring an older conversation would dismiss the invitation.
        restoredOpen = true
        tabs.channelInvite = nil
        channelInviteTeamCode = ""
        channelInvite = ChannelInvitePresentation(uid: uid, invite: invite)
    }

    /// A `team/join` link opens the join sheet with its code, once someone is signed in. It never joins by itself.
    private func consumeJoinCode() {
        guard workspace.uid != nil, let code = tabs.teamsJoinCode else { return }
        restoredOpen = true
        tabs.teamsJoinCode = nil
        if channelInvite != nil { channelInviteTeamCode = code; return }
        joinPrefill = code
        sheet = .joinTeam
    }
}

/// Read the containing window's scene instead of choosing a global foreground window.
private struct TeamsSceneSessionReader: UIViewRepresentable {
    var onSession: (String) -> Void

    func makeUIView(context: Context) -> Probe { Probe(onSession: onSession) }
    func updateUIView(_ view: Probe, context: Context) { view.onSession = onSession }

    final class Probe: UIView {
        var onSession: (String) -> Void

        init(onSession: @escaping (String) -> Void) {
            self.onSession = onSession
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard let id = window?.windowScene?.session.persistentIdentifier else { return }
            Task { @MainActor [weak self] in
                guard let self, window?.windowScene?.session.persistentIdentifier == id else { return }
                onSession(id)
            }
        }
    }
}
