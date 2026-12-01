import SwiftUI
import UIKit

/// The app shell (spec §2): Chats / Bots / Teams / Friends / Settings on the system `TabView`.
///
/// - Below 840 pt: the native bottom tab bar. At 840 pt and above: a 76 pt rail, with the
///   system bar hidden so it does not add a second sidebar to Chats.
/// - Every tab keeps its own state (the system retains each tab's view). Chats is the first tab and is
///   composed first; it owns the live engine, so a restored selection only applies after it appeared.
/// - The bar follows `TabLogic.tabBarVisible` (D2): visible on a tab's root only; hidden on pushed
///   screens, with the keyboard up, while the phone drawer of Chats is open or opening, and under the
///   full-screen overlays (onboarding, the running app, the terminal route). Wide layouts keep it.
///   Pushed destinations may additionally apply `hidesTabBarWhenPushed(in:overlay:)` so the system
///   animates the hiding together with the push; both come from the same function and agree.
/// - `isWideLayout` (>= 840 pt) is measured once, on the window, and injected for the panes inside tabs.
/// - Re-tapping the selected tab goes through the selection binding's setter
///   (`AppNavigationModel.userSelectedTab`); SwiftUI has no reselect callback. Verify on a device that
///   the setter runs for the already-selected tab.
struct TabShell<ChatsContent: View, SettingsContent: View>: View {
    @Environment(AppState.self) private var app
    @Environment(InboxStore.self) private var inbox
    @Environment(BotsBadge.self) private var botsBadge
    @Environment(TeamsWorkspace.self) private var teamsWorkspace
    @Environment(FriendsWorkspace.self) private var friendsWorkspace
    let navigation: AppNavigationModel
    @ViewBuilder let chats: () -> ChatsContent
    @ViewBuilder let settings: () -> SettingsContent

    @State private var windowWidth: Double = 0
    @State private var keyboardVisible = false
    /// The selected tab survives process death with the scene (default Chats).
    @SceneStorage("shell.selectedTab") private var storedTab = AppTab.chats.rawValue

    private var wide: Bool { TabLogic.isWide(width: windowWidth) }

    /// Full-screen overlays above the shell (§2.1): the onboarding wizard, a running app and the terminal
    /// (a pushed route of Chats on iOS). Image previews and the like are modal covers and hide the bar
    /// by themselves.
    private var overlayOpen: Bool {
        if !app.setupDone || navigation.runningAppID != nil { return true }
        return navigation.path.last?.isTerminal == true
    }

    var body: some View {
        styledTabView
            .environment(\.isWideLayout, wide)
            .environment(navigation)
            .environment(navigation.tabs)
            .background {
                // The window, safe areas included: the breakpoint is about the window, not the tab content.
                GeometryReader { proxy in
                    Color.clear.onChange(of: proxy.size.width, initial: true) { _, width in
                        windowWidth = Double(width)
                    }
                }
                .ignoresSafeArea()
            }
            // Hide with the keyboard once it has landed (it covers the bar anyway), and bring the bar back
            // as it leaves: hiding earlier would shrink the safe area under the rising composer.
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
                keyboardVisible = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                keyboardVisible = false
            }
            .onAppear(perform: restoreSelectedTab)
            .onChange(of: navigation.tabs.selected) { _, tab in
                if tab != .settings { storedTab = tab.rawValue }
            }
    }

    private var styledTabView: some View {
        ZStack {
            HStack(spacing: 0) {
                if wide && !overlayOpen { rail }
                tabView.environment(\.horizontalSizeClass, .compact)
            }
            .allowsHitTesting(navigation.selectedTab != .settings)
            .accessibilityHidden(navigation.selectedTab == .settings)
            if navigation.selectedTab == .settings {
                settings()
                    .onChange(of: navigation.settingsPath) { old, new in
                        navigation.settingsPathDidChange(from: old, to: new)
                    }
            }
        }
    }

    private var rail: some View {
        VStack(spacing: 12) {
            ForEach(AppTab.destinations, id: \.self) { tab in
                Button { navigation.userSelectedTab(tab) } label: {
                    VStack(spacing: 4) {
                        Image(systemName: symbol(for: tab))
                            .symbolVariant(navigation.selectedTab == tab ? .fill : .none)
                            .font(.title3)
                        Text(label(for: tab)).font(.caption).multilineTextAlignment(.center)
                        if let badge = badge(for: tab) { Text(badge).font(.caption2.bold()).foregroundStyle(.red) }
                    }
                    .frame(maxWidth: .infinity, minHeight: 56)
                    .padding(.vertical, 4)
                    .background(navigation.selectedTab == tab ? Color.accentColor.opacity(0.12) : .clear, in: .rect(cornerRadius: 12))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("tab." + tab.rawValue)
                .accessibilityAddTraits(navigation.selectedTab == tab ? .isSelected : [])
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 6).padding(.top, 12).frame(width: 76)
        .background(.bar)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("tabs_navigation_a11y")
        .accessibilityIdentifier("tabs.rail")
    }
    private func label(for tab: AppTab) -> LocalizedStringKey {
        switch tab {
        case .chats: "session_details_messages"
        case .notifications: "notifications_title"
        case .bots: "remote_bots"
        case .teams: "teams_title"
        case .friends: "friends_title"
        case .settings: "settings_title_main"
        }
    }
    private func symbol(for tab: AppTab) -> String {
        switch tab {
        case .chats: "bubble.left.and.bubble.right"
        case .notifications: "bell"
        case .bots: "cpu"
        case .teams: "person.2"
        case .friends: "person.crop.circle"
        case .settings: "gearshape"
        }
    }
    private func badge(for tab: AppTab) -> String? {
        if tab == .chats { return TabLogic.tabBadgeText(inbox.unreadBadge) }
        if tab == .notifications { return TabLogic.tabBadgeText(inbox.notifications.count) }
        guard FirebaseAccount.shared.user != nil else { return nil }
        if tab == .teams, teamsWorkspace.totalUnread.count == 0, teamsWorkspace.totalUnread.manual { return "•" }
        let count = switch tab {
        case .bots: botsBadge.count
        case .teams: teamsWorkspace.totalUnread.count
        case .friends: friendsWorkspace.badge
        case .chats, .notifications, .settings: 0
        }
        return TabLogic.tabBadgeText(count)
    }

    private var selection: Binding<AppTab> {
        Binding(
            get: { navigation.selectedTab == .settings ? navigation.settingsOrigin ?? .chats : navigation.selectedTab },
            set: { if navigation.selectedTab != .settings { navigation.userSelectedTab($0) } }
        )
    }

    private var tabView: some View {
        let signedIn = FirebaseAccount.shared.user != nil
        let botsWaiting = signedIn ? botsBadge.count : 0
        let teamsUnread = signedIn ? teamsWorkspace.totalUnread : InboxUnread()
        let friendsUnread = signedIn ? friendsWorkspace.badge : 0
        let botsBadgeText = TabLogic.tabBadgeText(botsWaiting)
        let teamsBadgeText = badge(for: .teams)
        let friendsBadgeText = TabLogic.tabBadgeText(friendsUnread)
        // What VoiceOver reads after the tab's name, with the real number (the badge text caps at 99+).
        let botsValue: LocalizedStringKey = botsBadgeText == nil ? "" : "remote_bot_waiting \(botsWaiting)"
        let teamsValue: LocalizedStringKey = teamsUnread.count > 0 ? "tabs_badge_unread \(teamsUnread.count)" : (teamsUnread.manual ? "inbox_unread" : "")
        let friendsValue: LocalizedStringKey = friendsBadgeText == nil ? "" : "tabs_badge_unread \(friendsUnread)"
        return TabView(selection: selection) {
            Tab("session_details_messages", systemImage: "bubble.left.and.bubble.right", value: AppTab.chats) {
                chats()
                    .toolbar(barVisibility(for: .chats), for: .tabBar)
            }
            .badge(TabLogic.tabBadgeText(inbox.unreadBadge).map { Text($0) })
            .accessibilityIdentifier("tab.chats")

            Tab("notifications_title", systemImage: "bell", value: AppTab.notifications) {
                NotificationsView(navigation: navigation)
                    .toolbar(barVisibility(for: .notifications), for: .tabBar)
            }
            .badge(TabLogic.tabBadgeText(inbox.notifications.count).map { Text($0) })
            .accessibilityIdentifier("tab.notifications")

            Tab("remote_bots", systemImage: "cpu", value: AppTab.bots) {
                BotsTab()
                    .toolbar(barVisibility(for: .bots), for: .tabBar)
            }
            .badge(botsBadgeText.map { Text($0) })
            .accessibilityValue(botsValue)
            .accessibilityIdentifier("tab.bots")

            Tab("teams_title", systemImage: "person.2", value: AppTab.teams) {
                TeamsTab()
                    .toolbar(barVisibility(for: .teams), for: .tabBar)
            }
            .badge(teamsBadgeText.map { Text($0) })
            .accessibilityValue(teamsValue)
            .accessibilityIdentifier("tab.teams")

            Tab("friends_title", systemImage: "person.crop.circle", value: AppTab.friends) {
                FriendsTab()
                    .toolbar(barVisibility(for: .friends), for: .tabBar)
            }
            .badge(friendsBadgeText.map { Text($0) })
            .accessibilityValue(friendsValue)
            .accessibilityIdentifier("tab.friends")

        }
    }

    private func barVisibility(for tab: AppTab) -> Visibility {
        !wide && TabLogic.tabBarVisible(
            wide: wide,
            depth: navigation.depth(of: tab),
            keyboardVisible: keyboardVisible,
            drawerOpen: navigation.drawerOpenOrOpening,
            selectedTab: tab,
            overlayOpen: overlayOpen
        ) ? .automatic : .hidden
    }

    /// Applies the stored selection after the first frame, so Chats has been composed first. UI tests
    /// always start on Chats.
    private func restoreSelectedTab() {
        guard ProcessInfo.processInfo.environment["LINGXI_UI_TESTING"] != "1",
              let restored = AppTab(rawValue: storedTab),
              restored != .settings,
              restored != navigation.tabs.selected else { return }
        navigation.tabs.select(restored)
    }
}

extension View {
    /// For a screen pushed onto a tab's `NavigationStack`: hides the system tab bar with the push (the
    /// `hidesBottomBarWhenPushed` mechanism), by the same rule as the shell. On wide layouts the bar stays,
    /// unless the screen is a full-screen overlay (`overlay`, e.g. the terminal).
    func hidesTabBarWhenPushed(in tab: AppTab, overlay: Bool = false) -> some View {
        modifier(PushedScreenTabBar(tab: tab, overlay: overlay))
    }
}

private struct PushedScreenTabBar: ViewModifier {
    @Environment(\.isWideLayout) private var wide
    let tab: AppTab
    let overlay: Bool

    func body(content: Content) -> some View {
        content.toolbar(
            !wide && TabLogic.tabBarVisible(
                wide: wide, depth: 1, keyboardVisible: false, drawerOpen: false,
                selectedTab: tab, overlayOpen: overlay
            ) ? .automatic : .hidden,
            for: .tabBar
        )
    }
}
