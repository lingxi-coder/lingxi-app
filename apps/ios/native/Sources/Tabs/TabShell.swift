import SwiftUI

extension EnvironmentValues {
    @Entry var mainDrawerIsPersistent = false
}

/// Mount each section on first use. Switching sections retains navigation, search and editor state.
struct TabShell<Chats: View, Projects: View, Cron: View, Settings: View>: View {
    @Environment(AppState.self) private var app
    @Environment(InboxStore.self) private var inbox
    @Environment(BotsBadge.self) private var botsBadge
    @Environment(FriendsWorkspace.self) private var friends
    let navigation: AppNavigationModel
    @ViewBuilder let chats: () -> Chats
    @ViewBuilder let projects: () -> Projects
    @ViewBuilder let cron: () -> Cron
    @ViewBuilder let settings: () -> Settings
    @SceneStorage("shell.selectedTab") private var storedTab = AppTab.chats.rawValue
    @State private var visited: Set<AppTab> = [.chats]
    @State private var restored = false

    var body: some View {
        @Bindable var navigation = navigation
        let selected = navigation.selectedTab
        let covered = !app.setupDone || navigation.runningAppID != nil ||
            (selected == .chats && navigation.path.last?.isTerminal == true)
        GeometryReader { geometry in
            let persistent = TabLogic.isWide(width: geometry.size.width)
            MainNavigationDrawer(isOpen: $navigation.mainDrawerOpen, persistent: persistent, covered: covered,
                gesturesEnabled: TabLogic.drawerAvailable(tab: selected, depth: navigation.depth(of: selected),
                    messagesRoot: navigation.path.isEmpty, covered: covered),
                onRevealChange: { navigation.drawerRevealed = $0 }) {
                menu
            } content: {
                ZStack {
                    ForEach(AppTab.allCases, id: \.self) { tab in
                        if visited.contains(tab) || selected == tab {
                            section(tab)
                                .opacity(selected == tab ? 1 : 0)
                                .allowsHitTesting(selected == tab)
                                .accessibilityHidden(selected != tab)
                                .zIndex(selected == tab ? 1 : 0)
                        }
                    }
                }
                .environment(\.isWideLayout, TabLogic.isWide(width: geometry.size.width - (persistent && !covered ? 232 : 0)))
            }
            .environment(\.mainDrawerIsPersistent, persistent)
            .onChange(of: persistent) { _, _ in navigation.closeSidebar() }
            .onChange(of: covered) { _, isCovered in if isCovered { navigation.closeSidebar() } }
        }
        .environment(navigation)
        .environment(navigation.tabs)
        .onAppear {
            guard !restored else { return }
            restored = true
            if navigation.tabs.selectionRevision == 0, navigation.path.isEmpty,
               ProcessInfo.processInfo.environment["LINGXI_UI_TESTING"] != "1",
               let previous = AppTab(rawValue: storedTab) { navigation.tabs.select(previous) }
            visited.insert(navigation.selectedTab)
        }
        .onChange(of: selected) { _, tab in
            visited.insert(tab)
            storedTab = tab.rawValue
            navigation.closeSidebar()
        }
    }

    @ViewBuilder private func section(_ tab: AppTab) -> some View {
        switch tab {
        case .chats: chats()
        case .projects: projects()
        case .cron: cron()
        case .bots: BotsTab()
        case .friends: FriendsTab()
        case .teams: TeamsTab()
        case .notifications: NotificationsView(navigation: navigation)
        case .settings:
            settings().onChange(of: navigation.settingsPath) { old, new in
                navigation.settingsPathDidChange(from: old, to: new)
            }
        }
    }

    private var menu: some View {
        ScrollView {
            VStack(spacing: 4) {
                ForEach(AppTab.destinations, id: \.self) { tab in
                    let selected = navigation.selectedTab.drawerSection == tab
                    Button { navigation.userSelectedTab(tab) } label: {
                        HStack(spacing: 14) {
                            Image(systemName: tab.symbol).frame(width: 24)
                            Text(tab.menuTitle)
                            Spacer(minLength: 0)
                            if let count = badge(tab), let text = TabLogic.tabBadgeText(count) {
                                Text(text).font(.caption.weight(.semibold))
                                    .accessibilityLabel(tab == .bots ? Text("remote_bot_waiting \(count)") : Text("tabs_badge_unread \(count)"))
                            }
                        }
                        .padding(.horizontal, 14).frame(maxWidth: .infinity, minHeight: 48)
                        .background(selected ? Color.accentColor.opacity(0.12) : .clear, in: .rect(cornerRadius: 10))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("tab." + tab.rawValue)
                }
            }.padding(12)
        }
        .frame(maxHeight: .infinity)
        .background(Color(uiColor: .secondarySystemBackground).ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityLabel("tabs_navigation_a11y")
        .accessibilityIdentifier("navigation.drawer")
    }

    private func badge(_ tab: AppTab) -> Int? {
        switch tab {
        case .chats: inbox.unreadBadge
        case .notifications: inbox.notifications.count
        case .friends: FirebaseAccount.shared.user == nil ? nil : friends.badge
        case .bots: FirebaseAccount.shared.user == nil ? nil : botsBadge.count
        default: nil
        }
    }
}

extension AppTab {
    var menuTitle: LocalizedStringKey {
        switch self {
        case .chats: "session_details_messages"
        case .projects: "drawer_entry_projects"
        case .friends: "friends_title"
        case .bots: "drawer_remote_controllers"
        case .cron: "drawer_cron"
        case .notifications: "drawer_notification"
        case .settings: "settings_title_main"
        case .teams: "teams_title"
        }
    }
    var symbol: String {
        switch self {
        case .chats: "bubble.left.and.bubble.right"
        case .projects: "folder"
        case .friends: "person.crop.circle"
        case .bots: "desktopcomputer"
        case .cron: "clock"
        case .notifications: "bell"
        case .settings: "gearshape"
        case .teams: "person.2"
        }
    }
}

struct MainDrawerButton: View {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(\.mainDrawerIsPersistent) private var persistent
    var body: some View {
        if !persistent {
            Button("drawer_open_sidebar_a11y", systemImage: "line.3.horizontal", action: navigation.showSidebar)
                .labelStyle(.iconOnly)
                .accessibilityIdentifier("navigation.open")
        }
    }
}

extension View {
    func mainDrawerToolbar() -> some View {
        toolbar { ToolbarItem(placement: .topBarLeading) { MainDrawerButton() } }
    }
}
