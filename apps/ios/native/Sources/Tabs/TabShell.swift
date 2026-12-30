import SwiftUI

extension EnvironmentValues {
    @Entry var mainDrawerIsPersistent = false
    @Entry var mainSectionIsActive = true
}

private struct MainSectionVisibilityObserver: ViewModifier {
    @Environment(\.mainSectionIsActive) private var active
    let onHide: () -> Void

    func body(content: Content) -> some View {
        content.onChange(of: active) { _, visible in if !visible { onHide() } }
    }
}

extension View {
    func onMainSectionHidden(perform action: @escaping () -> Void) -> some View {
        modifier(MainSectionVisibilityObserver(onHide: action))
    }
}

/// Mount each section on first use. Switching sections retains navigation, search and editor state.
struct TabShell<Chat: View, Code: View, Cron: View, Settings: View>: View {
    @Environment(AppState.self) private var app
    @Environment(InboxStore.self) private var inbox
    @Environment(TeamsWorkspace.self) private var teams
    @Environment(BotsBadge.self) private var botsBadge
    @Environment(FriendsWorkspace.self) private var friends
    let navigation: AppNavigationModel
    /// Scheduled results that finished since the page was last opened.
    let newCronResults: Int
    /// Opens a conversation from Messages.
    let openInboxRow: (InboxRow) -> Void
    @ViewBuilder let chat: () -> Chat
    @ViewBuilder let code: () -> Code
    @ViewBuilder let cron: () -> Cron
    @ViewBuilder let settings: () -> Settings
    @SceneStorage("shell.selectedTab") private var storedTab = AppTab.chat.rawValue
    @SceneStorage("shell.teamsFromMessages") private var storedTeamsFromMessages = false
    @State private var visited: Set<AppTab> = [.chat]
    @State private var restored = false
    @SceneStorage("shell.drawer.teamsExpanded") private var teamsExpanded = false

    var body: some View {
        @Bindable var navigation = navigation
        let selected = navigation.selectedTab
        let covered = !app.setupDone || navigation.runningAppID != nil ||
            navigation.terminalPresented
        GeometryReader { geometry in
            let persistent = TabLogic.isWide(width: geometry.size.width)
            MainNavigationDrawer(isOpen: $navigation.mainDrawerOpen, persistent: persistent, covered: covered,
                gesturesEnabled: TabLogic.drawerAvailable(tab: selected, depth: navigation.depth(of: selected), covered: covered),
                onRevealChange: { navigation.drawerRevealed = $0 }) {
                menu
            } content: {
                ZStack {
                    ForEach(AppTab.allCases, id: \.self) { tab in
                        if visited.contains(tab) || selected == tab {
                            section(tab)
                                .environment(\.mainSectionIsActive, selected == tab)
                                // Inactive navigation stacks retain UIKit bars even at zero opacity.
                                .offset(x: selected == tab ? 0 : -geometry.size.width)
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
            if ProcessInfo.processInfo.environment["LINGXI_UI_TESTING"] != "1", let previous = AppTab(rawValue: storedTab) {
                navigation.restoreSection(previous, teamsFromMessages: storedTeamsFromMessages)
            }
            storedTab = navigation.selectedTab.rawValue
            storedTeamsFromMessages = navigation.tabs.teamsFromMessages
            visited.insert(navigation.selectedTab)
        }
        .onChange(of: navigation.tabs.teamsFromMessages) { _, origin in storedTeamsFromMessages = origin }
        .onChange(of: selected) { _, tab in
            visited.insert(tab)
            storedTab = tab.rawValue
            navigation.closeSidebar()
        }
    }

    @ViewBuilder private func section(_ tab: AppTab) -> some View {
        switch tab {
        case .chat: chat()
        case .code: code()
        case .cron: cron()
        case .bots: CommunityTerms(onDecline: { navigation.userSelectedTab(.chat) }) { BotsTab() }
        case .messages, .friends:
            if navigation.tabs.friendsSection == tab {
                CommunityTerms(onDecline: { navigation.userSelectedTab(.chat) }) {
                    FriendsTab(tab: tab, openConversation: openInboxRow)
                }
            }
        case .teams: CommunityTerms(onDecline: { navigation.userSelectedTab(.chat) }) { TeamsTab() }
        case .notifications: NotificationsView(navigation: navigation)
        case .settings:
            settings().onChange(of: navigation.settingsPath) { old, new in
                navigation.settingsPathDidChange(from: old, to: new)
            }
        }
    }

    private var menu: some View {
        VStack(spacing: 8) {
            destinations
            HStack(spacing: 4) {
                DrawerAccountButton(selected: navigation.selectedTab == .settings) { navigation.userSelectedTab(.settings) }
                notificationsButton
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .frame(maxHeight: .infinity)
        .background(Color(uiColor: .secondarySystemBackground).ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityLabel("tabs_navigation_a11y")
        .accessibilityIdentifier("navigation.drawer")
    }

    private var destinations: some View {
        ScrollView {
            VStack(spacing: 4) {
                ForEach(AppTabGroup.allCases, id: \.self) { group in
                Text(group.title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14).padding(.top, 12)
                    .accessibilityAddTraits(.isHeader)
                ForEach(group.tabs, id: \.self) { tab in
                    let selected = navigation.selectedTab == tab
                    Button {
                        if tab == .teams { teamsExpanded.toggle() }
                        else { navigation.userSelectedTab(tab) }
                    } label: {
                        HStack(spacing: 14) {
                            Image(systemName: tab.symbol).frame(width: 24)
                            Text(tab.title).font(LXTypography.body.weight(selected ? .semibold : .regular))
                            Spacer(minLength: 0)
                            if tab == .teams {
                                if teams.uid != nil {
                                    let unread = teams.totalUnread
                                    TeamsUnreadBadge(count: unread.count, manual: unread.manual)
                                }
                                Image(systemName: teamsExpanded ? "chevron.down" : "chevron.forward")
                                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary).accessibilityHidden(true)
                            } else if let count = badge(tab), let text = TabLogic.tabBadgeText(count) {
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
                    .accessibilityValue(teamsExpanded ? Text("teams_section_expanded") : Text("teams_section_collapsed"), isEnabled: tab == .teams)
                    .accessibilityIdentifier("tab." + tab.rawValue)
                    if tab == .teams && teamsExpanded { teamList }
                }
                }
            }.padding(12)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private var notificationsButton: some View {
        let count = inbox.notifications.count
        return Button { navigation.userSelectedTab(.notifications) } label: {
            Image(systemName: navigation.selectedTab == .notifications ? "bell.fill" : "bell")
                .font(.title3)
                .frame(width: 48, height: 48)
                .overlay(alignment: .topTrailing) {
                    if TabLogic.tabBadgeText(count) != nil { TeamsUnreadBadge(count: count, manual: false) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(AppTab.notifications.title))
        .accessibilityValue(Text("tabs_badge_unread \(count)"), isEnabled: count > 0)
        .accessibilityAddTraits(navigation.selectedTab == .notifications ? .isSelected : [])
        .accessibilityIdentifier("tab.notifications")
    }

    private var teamList: some View {
        let owner = teams.uid
        let unreadByTeam = teams.unreadByTeam
        return VStack(alignment: .leading, spacing: 0) {
            if let owner {
                ForEach(teams.teams) { team in
                    let selected = navigation.selectedTab == .teams && teams.selectedTeamID == team.id
                    Button {
                        guard teams.uid == owner, teams.teams.contains(where: { $0.id == team.id && $0.generation == team.generation }) else { return }
                        teams.selectTeam(team.id)
                        navigation.openTeamsHome()
                    } label: {
                        HStack(spacing: 10) {
                            TeamAvatar(teamID: team.id, name: team.name, size: 24)
                            Text(team.name).lineLimit(2)
                            Spacer(minLength: 0)
                            if let mark = unreadByTeam[team.id] { TeamsUnreadBadge(count: mark.count, manual: mark.manual) }
                        }
                        .padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 44)
                        .background(selected ? Color.accentColor.opacity(0.12) : .clear, in: .rect(cornerRadius: 8))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("navigation.team." + team.id)
                }
                if teams.teams.isEmpty {
                    let status: LocalizedStringKey = !teams.loadError.isEmpty ? "teams_load_failed" : (teams.listed ? "teams_empty_title" : "teams_loading")
                    Text(status).font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.vertical, 8)
                }
            }
            Button { navigation.openTeamsHome() } label: {
                Text("drawer_teams_home").font(.subheadline)
                    .padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .accessibilityIdentifier("navigation.teams.home")
        }
        .padding(.leading, 26)
    }

    private func badge(_ tab: AppTab) -> Int? {
        switch tab {
        case .messages: FirebaseAccount.shared.user == nil ? nil : inbox.unreadBadge
        case .friends: FirebaseAccount.shared.user == nil ? nil : friends.badge
        case .bots: FirebaseAccount.shared.user == nil ? nil : botsBadge.count
        case .cron: newCronResults
        default: nil
        }
    }
}

private struct DrawerAccountButton: View {
    @ScaledMetric(relativeTo: .body) private var avatarScale: CGFloat = 100
    let selected: Bool
    let action: () -> Void

    var body: some View {
        let account = FirebaseAccount.shared.user
        let title = account.map { $0.displayName ?? $0.email ?? String(localized: "settings_title_account") }
            ?? String(localized: "drawer_account_signed_out_title")
        let subtitle: LocalizedStringKey = account == nil ? "drawer_account_signed_out_subtitle" : "settings_title_main"
        Button(action: action) {
            HStack(spacing: 10) {
                if let account {
                    PersonAvatar(id: account.uid, name: title, size: 40)
                } else {
                    let side = AvatarScale.side(40, percent: avatarScale)
                    Image(systemName: "person")
                        .font(.system(size: side * 0.4, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: side, height: side)
                        .background(Color(uiColor: .secondarySystemFill), in: Circle())
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                    Text(subtitle).font(.footnote).foregroundStyle(.secondary)
                }
                .lineLimit(account == nil ? nil : 3)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .contentShape(.rect(cornerRadius: 12))
        }
        .buttonStyle(DrawerAccountButtonStyle())
        .accessibilityLabel(Text(title))
        .accessibilityValue(Text(subtitle))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("tab.settings")
    }
}

private struct DrawerAccountButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(
            Color(uiColor: configuration.isPressed ? .secondarySystemFill : .tertiarySystemFill),
            in: .rect(cornerRadius: 12)
        )
    }
}

extension AppTabGroup {
    var title: LocalizedStringKey {
        switch self {
        case .ai: "drawer_group_ai"
        case .contacts: "drawer_group_contacts"
        case .devices: "drawer_group_devices"
        }
    }
}

extension AppTab {
    var title: LocalizedStringKey {
        switch self {
        case .chat: "session_mode_chat"
        case .code: "session_mode_code"
        case .messages: "session_details_messages"
        case .friends: "friends_title"
        case .bots: "drawer_remote_controllers"
        case .cron: "settings_title_cron"
        case .notifications: "notifications_title"
        case .settings: "settings_title_main"
        case .teams: "teams_title"
        }
    }
    var symbol: String {
        switch self {
        case .chat: "bubble.left"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .messages: "bubble.left.and.bubble.right"
        case .friends: "person.crop.circle"
        case .bots: "desktopcomputer"
        case .cron: "clock"
        case .notifications: "bell"
        case .settings: "gearshape"
        case .teams: "person.2"
        }
    }
}

private struct MainDrawerToolbar: ViewModifier {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(\.mainDrawerIsPersistent) private var persistent
    let tab: AppTab
    let titleDisplayMode: ToolbarTitleDisplayMode
    let enabled: Bool

    func body(content: Content) -> some View {
        let showsButton = enabled && !persistent
        content
            .toolbarTitleDisplayMode(showsButton ? .inline : titleDisplayMode)
            .toolbar {
                if showsButton {
                    // The navigation bar lays out its own title independently of either action.
                    ToolbarItem(placement: .topBarLeading) {
                        Button(tab.title, systemImage: "line.3.horizontal", action: navigation.showSidebar)
                            .labelStyle(.iconOnly)
                            .tint(.primary)
                            .accessibilityHint(Text("drawer_open_sidebar_a11y"))
                            .accessibilityIdentifier("navigation.open")
                    }
                }
            }
    }
}

extension View {
    func mainDrawerToolbar(
        _ tab: AppTab, titleDisplayMode: ToolbarTitleDisplayMode = .automatic, enabled: Bool = true
    ) -> some View {
        modifier(MainDrawerToolbar(tab: tab, titleDisplayMode: titleDisplayMode, enabled: enabled))
    }
}
