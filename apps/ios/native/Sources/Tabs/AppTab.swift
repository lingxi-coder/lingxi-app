import Observation
import SwiftUI

struct TeamInboxRoute: Equatable {
    let ref: InboxRef
    let verifiedMessageID: String?
}

/// The five tabs of the app shell (spec D1; Friends: docs/FRIENDS-CLIENTS.md D1): Chats is the chat-first screen
/// with its drawer, unchanged inside; Bots, Teams, Friends and Settings own one `NavigationStack` each.
enum AppTab: String, CaseIterable, Hashable, Sendable {
    case chats, notifications, bots, teams, friends, settings
    static let destinations: [AppTab] = [.chats, .notifications, .bots, .teams, .friends]
}

extension EnvironmentValues {
    /// `true` at >= 840 pt (`TabLogic.wideBreakpoint`), measured once by `TabShell` on the window (D3).
    /// Panes inside the tabs (Bots / Teams / Friends / Settings two-pane) read this instead of measuring themselves.
    /// The shell draws a rail at this breakpoint and hides the native TabView bar.
    @Entry var isWideLayout = false
}

/// A request to open a computer, or one of its chats, in the Bots tab (deep link, push notification).
struct FriendsInboxRoute: Equatable {
    let ref: InboxRef
    let peer: String
    var verifiedMessageID: String?
    let request = UUID()
}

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
    var selected: AppTab = .chats {
        didSet { if selected != oldValue { selectionRevision &+= 1 } }
    }
    /// Pushed screens above each tab's root, as the tab reports them (`reportDepth`). The Chats and
    /// Settings stacks live in `AppNavigationModel`, which answers for them (`depth(of:)`).
    var depth: [AppTab: Int] = [:]
    /// Set by deep links and push routes; `BotsTab` consumes it and sets it back to nil.
    var botsRequest: BotsRequest?
    /// The invite code of a `team/join` link; `TeamsTab` consumes it and sets it back to nil. It only
    /// fills the join form: a link never joins by itself.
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

    func reportDepth(_ tab: AppTab, _ depth: Int) {
        let clamped = max(0, depth)
        guard self.depth[tab] != clamped else { return }
        self.depth[tab] = clamped
    }

    /// Re-tap of the active tab: unwind its stack, or, when it is at its root, ask it to scroll to top.
    /// Chats and Settings are answered by `AppNavigationModel`, which owns those stacks.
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
