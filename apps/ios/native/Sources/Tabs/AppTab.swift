import Observation
import SwiftUI

struct TeamInboxRoute: Equatable {
    let ref: InboxRef
    let verifiedMessageID: String?
}

/// Stable restoration and route keys.
enum AppTab: String, CaseIterable, Hashable, Sendable {
    case chat, code, messages, friends, bots, cron, notifications, settings, teams

    var usesFriendsWorkspace: Bool { self == .messages || self == .friends }

    /// The section that lists and opens sessions of `mode`.
    init(mode: SessionMode) { self = mode == .chat ? .chat : .code }

    /// The session mode of the Chat and Code sections; nil for every other section.
    var mode: SessionMode? {
        switch self {
        case .chat: .chat
        case .code: .code
        case .messages, .friends, .bots, .cron, .notifications, .settings, .teams: nil
        }
    }
}

/// The drawer's labelled groups. A label is not a destination. Settings and Notifications live in the drawer's footer.
enum AppTabGroup: String, CaseIterable, Sendable {
    case ai, contacts, devices

    var tabs: [AppTab] {
        switch self {
        case .ai: [.chat, .code, .cron]
        case .contacts: [.messages, .friends, .teams]
        case .devices: [.bots]
        }
    }
}

extension EnvironmentValues {
    /// Available content width after reserving the persistent main sidebar.
    @Entry var isWideLayout = false
}

/// A private conversation opened from Messages or a notification.
struct FriendsInboxRoute: Equatable {
    let ref: InboxRef
    let peer: String
    var verifiedMessageID: String?
    let request = UUID()
}

/// A request to open a computer, or one of its chats, in the Bots tab (deep link, push notification).
struct BotsRequest: Equatable {
    var hostID: String
    var sessionID: String?
}

/// Tab state shared by the shell and the tab roots: which tab is selected, how deep each tab's stack is,
/// and the one-shot requests deep links leave for a tab. Created by `AppNavigationModel` (the app root
/// owns both) and injected with `.environment(_:)` by `TabShell`.
@MainActor
@Observable
final class TabCoordinator {
    private(set) var selectionRevision: UInt64 = 0
    var selected: AppTab = .chat {
        didSet {
            if selected != oldValue { selectionRevision &+= 1 }
            if selected.mode != nil { sessionTab = selected }
            if selected.usesFriendsWorkspace, selected != friendsSection {
                // Only one stack can own the active friendship and its pending routes.
                depth[friendsSection] = 0
                if selected == .messages { friendsRequest = nil } else { friendsInboxRequest = nil }
                friendsSection = selected
            }
        }
    }
    /// The Chat or Code section used last: where session pages (terminal, apps, details) open from elsewhere.
    private(set) var sessionTab: AppTab = .chat
    /// Keep the current friendship stack mounted across jumps to Settings or another section.
    private(set) var friendsSection: AppTab = .friends
    /// Pushed screens above each tab's root, as the tab reports them (`reportDepth`). The Chat, Code and
    /// Settings stacks live in `AppNavigationModel`, which answers for them (`depth(of:)`).
    var depth: [AppTab: Int] = [:]
    /// Set by deep links and push routes; `BotsTab` consumes it and sets it back to nil.
    var botsRequest: BotsRequest?
    var personalBotProposal: PersonalBotProposal?
    var botReviewID: String?

    func reviewBotRequest(_ id: String) {
        guard selected.mode != nil else { return }
        botsRequest = nil
        botReviewID = id
        select(.bots)
    }
    var marketBotInstall: PersonalBotMarketInstall?

    func reviewMarketBot(_ install: PersonalBotMarketInstall) {
        guard selected.mode != nil else { return }
        botsRequest = nil
        personalBotProposal = nil
        marketBotInstall = install
        select(.bots)
    }

    func reviewPersonalBot(_ proposal: PersonalBotProposal) {
        guard selected.mode != nil else { return }
        botsRequest = nil
        marketBotInstall = nil
        personalBotProposal = proposal
        select(.bots)
    }

    var teamsFromMessages = false
    var teamsHomeRequested = false
    /// A join link prefills the form. Joining still requires confirmation.
    var teamsJoinCode: String?
    var channelInvite: ChannelInviteIntent?
    var teamInboxRequest: TeamInboxRoute?
    /// A shared conversation or Bot link (`team/chat`, `team/bot`); `TeamsTab` carries it out once its team is open.
    var teamLinkRequest: TeamShareLinks.Request?
    var teamServiceInboxRequest: InboxRef?
    var friendsInboxRequest: FriendsInboxRoute?
    /// A `friend/*` link or push; `FriendsTab` consumes it (once someone is signed in) and sets it back to nil. A
    /// friend link never redeems by itself: `friend/add` only starts the confirmation (D8).
    var friendsRequest: FriendLink?
    /// Counters a tab root watches: the user tapped the already-selected tab while that tab was
    /// pushed (pop to root) or already at its root (scroll to top).
    private(set) var popToRootRequests: [AppTab: Int] = [:]
    private(set) var scrollToTopRequests: [AppTab: Int] = [:]

    /// Programmatic selection (deep links, jumps, closers). Taps go through
    /// `AppNavigationModel.userSelectedTab(_:)`, which also forgets the Settings origin.
    func select(_ tab: AppTab) {
        guard selected != tab else { return }
        selected = tab
    }

    func selectTeamRoute(fromMessages: Bool = false) {
        teamsHomeRequested = false
        teamsFromMessages = fromMessages
        select(.teams)
    }

    func reportDepth(_ tab: AppTab, _ depth: Int) {
        let clamped = max(0, depth)
        guard self.depth[tab] != clamped else { return }
        self.depth[tab] = clamped
    }

    /// Re-tap of the active tab: unwind its stack, or, when it is at its root, ask it to scroll to top.
    /// Chat, Code and Settings are answered by `AppNavigationModel`, which owns those stacks.
    func reselect(_ tab: AppTab) {
        if (depth[tab] ?? 0) > 0 {
            popToRootRequests[tab, default: 0] += 1
        } else {
            requestScrollToTop(tab)
        }
    }

    func requestScrollToTop(_ tab: AppTab) {
        scrollToTopRequests[tab, default: 0] += 1
    }
}

/// Reads the shell's width decision inside its environment, including content supplied by the app root.
struct ShellWideLayout<Content: View>: View {
    @Environment(\.isWideLayout) private var wide
    @ViewBuilder var content: (Bool) -> Content
    var body: some View { content(wide) }
}
