import SwiftUI

/// Where a push in the Friends tab goes.
enum FriendsRoute: Hashable {
    /// Everyone: my card, the invitations, the requests and every friend.
    case contacts
    case chat(String)
    /// The Bots of a friendship (D21), over its chat.
    case bots(String)
    /// A Bot DM on the friendship's workspace (D22), over its chat.
    case botChat(uid: String, conversationID: String)
    case add
    case me
    case profile
    case blocked

    /// The friend whose chat workspace the screen needs: it stays open for as long as any screen of the friendship is.
    var chatUID: String? {
        switch self {
        case let .chat(uid), let .bots(uid), let .botChat(uid, _): uid
        case .contacts, .add, .me, .profile, .blocked: nil
        }
    }

    /// The phone's stack for this screen: the Bots and a Bot DM sit over the friend's chat, which Back returns to.
    var stack: [FriendsRoute] {
        switch self {
        case let .bots(uid), let .botChat(uid, _): [.chat(uid), self]
        case .contacts, .chat, .add, .me, .profile, .blocked: [self]
        }
    }
}

/// What the Friends tab shows over its root.
private enum FriendsSheet: Identifiable {
    /// The confirmation of an opened friend link (D8); it holds the code until it closes.
    case link(String)

    var id: String {
        switch self {
        case let .link(code): "link:" + code
        }
    }
}

/// Messages opens private chats and Friends opens contacts (invitations, requests and friends). Both support Add friend, Profile
/// settings, Blocked people, and a friend's chat with its Bots. It reads the shell state from the environment:
/// `TabCoordinator` (the `friend/*` link hand-off, depth, re-tap requests), `AppNavigationModel` (the sign-in jump to
/// Settings/Account, which remembers this tab as the way back), the app-level `FriendsWorkspace` (data; started by the
/// app root, never by this tab) and the app-level `TeamsWorkspace` (refreshed after a team offer is joined).
///
/// - Phones: one `NavigationStack`: the list, and the pushed screens above it (a friend's chat, with its Bots or a Bot DM
///   over it). The tab bar leaves with a push (`hidesTabBarWhenPushed`).
/// - Wide layouts (`isWideLayout`): the list and one screen (a chat, its Bots or a Bot DM, Add friend, Profile settings or
///   Blocked people) side by side inside the tab; the tab bar stays.
struct FriendsTab: View {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(TabCoordinator.self) private var tabs
    @Environment(FriendsWorkspace.self) private var friends
    @Environment(TeamsWorkspace.self) private var teams
    @Environment(\.isWideLayout) private var wide
    @Environment(\.scenePhase) private var scenePhase

    let tab: AppTab
    /// Opens a row of the conversation list.
    let openConversation: (InboxRow) -> Void

    @State private var path: [FriendsRoute] = []
    /// Wide layout: the screen beside the list.
    @State private var pane: FriendsRoute?
    @State private var sheet: FriendsSheet?
    @State private var scrollToTop = 0
    @State private var scrollToRequests = 0
    @State private var notification: FriendsInboxRoute?

    var body: some View {
        content
            .sheet(item: $sheet) { sheetContent($0) }
            // The profile is read on the first open per account (D2): it names the viewer's friend link and tells whether the name is still `Member`.
            .task(id: friends.uid) { if friends.uid != nil { await friends.loadProfile() } }
            .onChange(of: tabs.selected, initial: true) { _, _ in consumePending() }
            .onChange(of: tabs.friendsInboxRequest) { _, _ in consumePending() }
            .onChange(of: tabs.friendsRequest) { _, _ in consumePending() }
            .onChange(of: friends.uid) { _, uid in
                resetNavigation()
                sheet = nil
                scrollToRequests = 0
                if uid != nil { consumePending() }
            }
            .onChange(of: friends.cardsLoaded) { _, _ in consumePending() }
            .onChange(of: friends.cardsFailed) { _, _ in consumePending() }
            .onChange(of: path) { _, _ in
                reportDepth()
                syncChat()
            }
            .onChange(of: pane) { _, _ in syncChat() }
            .onChange(of: wide, initial: true) { _, isWide in adopt(wide: isWide) }
            .onChange(of: tabs.popToRootRequests[tab]) { _, _ in resetNavigation() }
            .onChange(of: tabs.scrollToTopRequests[tab]) { _, _ in scrollToTop += 1 }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { friends.foregrounded() }
            }
    }

    // MARK: Layouts

    @ViewBuilder
    private var content: some View {
        if wide, friends.uid != nil {
            widePanes
        } else {
            NavigationStack(path: $path) {
                root
                    .navigationTitle(tab.title)
                    .mainDrawerToolbar(tab)
                    .navigationDestination(for: FriendsRoute.self) { destination($0) }
            }
        }
    }

    /// The root of the phone stack: the list, or the reason there is none.
    @ViewBuilder
    private var root: some View {
        if tab == .messages && (friends.uid != nil || InboxStore.showsFixtureRows) {
            conversations
        } else if friends.uid != nil {
            contacts
        } else {
            signedOutView
        }
    }

    private var widePanes: some View {
        HStack(spacing: 0) {
            NavigationStack {
                root.navigationTitle(tab.title)
            }
            .frame(width: 360)
            Divider()
            NavigationStack {
                if let pane {
                    destination(pane).id(pane)
                } else {
                    TeamsStateView(systemImage: "bubble.left.and.bubble.right", title: "teams_choose_conversation")
                        .toolbar(.hidden, for: .navigationBar)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    /// Contacts opened from Messages remain a child page so Back returns to the conversation list.
    private var conversations: some View {
        UnifiedInboxView(requests: friends.badge, scrollToTop: scrollToTop, open: openConversation,
                         openContacts: { open(.contacts) }, addFriend: { open(.add) })
    }

    private var contacts: some View {
        FriendsListView(
            scrollToRequests: scrollToRequests, scrollToTop: tab == .friends ? scrollToTop : 0,
            onOpen: { open(.chat($0)) }, onAdd: { open(.add) }, onMe: { open(.me) }, onProfile: { open(.profile) }, onBlocked: { open(.blocked) },
            onJoined: joined)
    }

    @ViewBuilder
    private func destination(_ route: FriendsRoute) -> some View {
        let authority = friends.authority
        let closeIfCurrent = { if isCurrent(route, authority: authority) { close() } }
        switch route {
        case .contacts:
            contacts
                .navigationTitle("friends_contacts")
                .navigationBarTitleDisplayMode(.inline)
        case let .chat(uid):
            let target = notification.flatMap { $0.peer == uid && $0.ref.conversationId == FriendsLogic.chatConversationID ? $0 : nil }
            FriendChatView(uid: uid, notification: target, onClose: closeIfCurrent, onBots: { push(.bots(uid)) })
        case let .bots(uid):
            FriendBotsView(uid: uid, onOpenBot: { conversationID in
                if isCurrent(route, authority: authority) { openBotChat(uid, conversationID) }
            }, onBack: { open(.chat(uid)) }, onClose: closeIfCurrent)
        case let .botChat(uid, conversationID):
            let target = notification.flatMap { $0.peer == uid && $0.ref.conversationId == conversationID ? $0 : nil }
            FriendBotChatView(uid: uid, conversationID: conversationID, notification: target, onBack: { open(.chat(uid)) }, onClose: closeIfCurrent)
        case .add:
            AddFriendView(onOpenChat: { open(.chat($0)) }, onBack: wide ? nil : closeIfCurrent)
        case .me:
            MyFriendCardView(onProfile: { push(.profile) }, onBlocked: { push(.blocked) })
        case .profile:
            FriendProfileView()
        case .blocked:
            BlockedPeopleView()
        }
    }

    private var signedOutView: some View {
        TeamsStateView(systemImage: tab.symbol, title: "remote_signed_out_title", message: "friends_signin") {
            Button("remote_sign_in") { navigation.showSettings(.account, origin: tab) }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier(tab.rawValue + ".signin")
        }
        .accessibilityIdentifier(tab.rawValue + ".signedout")
    }

    @ViewBuilder
    private func sheetContent(_ sheet: FriendsSheet) -> some View {
        switch sheet {
        case let .link(code):
            FriendLinkSheet(code: code) { uid in
                self.sheet = nil
                open(.chat(uid))
            }
        }
    }

    // MARK: Navigation

    private func open(_ route: FriendsRoute, notification: FriendsInboxRoute? = nil) {
        self.notification = notification
        if wide {
            pane = route
        } else {
            // Opened from the contacts, a screen goes back to them; a conversation row or a notification does not.
            let base: [FriendsRoute] = path.first == .contacts && notification == nil && route != .contacts ? [.contacts] : []
            path = base + route.stack
        }
    }

    /// A screen over the friend's chat (its Bots): pushed on phones, the pane's content on wide layouts.
    private func push(_ route: FriendsRoute) {
        if wide { pane = route } else { path.append(route) }
    }

    /// Message on a Bot opens its DM in place of the Bots, so that Back returns to the friend chat (D22).
    private func openBotChat(_ uid: String, _ conversationID: String) {
        let route = FriendsRoute.botChat(uid: uid, conversationID: conversationID)
        if wide {
            pane = route
        } else {
            if case .bots = path.last { path.removeLast() }
            path.append(route)
        }
    }

    /// A team offer was joined (D27): say so once, stay in Friends, and refresh the Teams list as a link join does, so the team appears
    /// there.
    private func joined(_ offer: TeamOffer) {
        friends.show(notice: String(localized: "friends_offer_joined \(offer.teamName)"))
        teams.scheduleRefresh()
    }

    private func isCurrent(_ route: FriendsRoute, authority: Int) -> Bool {
        friends.authority == authority && (wide ? pane : path.last) == route
    }

    private func close() {
        if wide { pane = nil } else { path = path.first == .contacts && path.count > 1 ? [.contacts] : [] }
    }

    private func reportDepth() {
        guard tabs.friendsSection == tab else { return }
        tabs.reportDepth(tab, wide ? 0 : path.count)
    }

    /// Another account: what was open belonged to the old one.
    private func resetNavigation() {
        notification = nil
        path = []
        pane = nil
    }

    /// The layout changed: the screen that was open moves between the stack and the pane.
    private func adopt(wide isWide: Bool) {
        if isWide, !path.isEmpty {
            pane = path.last
            path = []
        } else if !isWide, let current = pane {
            path = current.stack
            pane = nil
        }
        reportDepth()
        syncChat()
    }

    /// A friend's chat keeps its listeners for as long as its screen is on the stack, visible or not; leaving it stops them.
    private func syncChat() {
        guard tabs.friendsSection == tab else { return }
        friends.openChat(wide ? pane?.chatUID : path.compactMap(\.chatUID).first)
    }

    private func consumePending() {
        guard tabs.selected == tab else { return }
        if tab == .messages { consumeInbox() } else { consume() }
    }

    private func consumeInbox() {
        guard friends.uid != nil, friends.cardsLoaded || friends.cardsFailed, let request = tabs.friendsInboxRequest else { return }
        tabs.friendsInboxRequest = nil
        guard friends.cardsLoaded, let card = friends.friend(request.peer), card.teamId == request.ref.sourceId,
              card.generation == request.ref.generation else {
            friends.show(notice: String(localized: "friends_chat_unavailable"))
            return
        }
        if request.ref.conversationId == FriendsLogic.chatConversationID {
            open(.chat(request.peer), notification: request)
        } else {
            open(.botChat(uid: request.peer, conversationID: request.ref.conversationId), notification: request)
        }
    }

    /// A `friend/*` link or push (D8, D16). `friend/add` only opens the confirmation.
    private func consume() {
        guard friends.uid != nil, let request = tabs.friendsRequest else { return }
        switch request {
        case let .add(code):
            tabs.friendsRequest = nil
            resetNavigation()
            sheet = .link(code)
        case .requests:
            friends.focusedOffer = nil
            tabs.friendsRequest = nil
            resetNavigation()
            scrollToRequests += 1
        case let .offer(teamID):
            tabs.friendsRequest = nil
            resetNavigation()
            friends.focusedOffer = teamID
            scrollToRequests += 1
        case let .pair(teamID):
            guard friends.cardsLoaded || friends.cardsFailed else { return }
            tabs.friendsRequest = nil
            if let uid = friends.cards.first(where: { $0.teamId == teamID })?.uid, friends.friend(uid) != nil {
                open(.chat(uid))
            } else {
                resetNavigation()
                friends.show(notice: String(localized: "friends_chat_unavailable"))
            }
        case let .chat(uid):
            // The first snapshot of the cards says whether this is a friend.
            guard friends.cardsLoaded || friends.cardsFailed else { return }
            tabs.friendsRequest = nil
            if friends.friend(uid) != nil || friends.expecting.contains(uid) {
                open(.chat(uid))
            } else {
                resetNavigation()
                friends.show(notice: String(localized: "friends_chat_unavailable"))
            }
        }
    }
}
