import Observation
import SwiftUI

enum TerminalRouteCwd: Hashable {
    case guestPath(String)
    case workspaceRelative(String)

    init?(_ rawValue: String?) {
        guard
            let rawValue = rawValue?.trimmingCharacters(in: .whitespacesAndNewlines),
            !rawValue.isEmpty
        else {
            return nil
        }
        if rawValue.hasPrefix("/") {
            self = .guestPath(rawValue)
        } else {
            self = .workspaceRelative(rawValue)
        }
    }

    var displayValue: String {
        switch self {
        case let .guestPath(path), let .workspaceRelative(path):
            return path
        }
    }
}

enum AppRoute: Hashable {
    case conversation
    case workspace
    case terminal(
        sessionID: String,
        initialCommand: String?,
        projectID: String?,
        requestedCwd: TerminalRouteCwd?
    )
    case cron(scopeID: String?, taskID: String?)
    case cronRun(runID: String)
    /// The new-task form, opened with a prompt already filled in.
    case cronNew(prompt: String)
    case sessionDetails(sessionID: String)
    case projects
    case project(id: String)
    /// 应用: the installed apps and the market; one app's page.
    case apps
    case localApp(id: String)
    case marketApp(id: String)
    case marketBot(id: String, versionID: String?, intentID: String?)
}

extension AppRoute {
    /// The terminal is a full-screen overlay of the Chats tab (§2.2, D16): it hides the tab bar even on
    /// wide layouts, where other pushed pages keep it.
    var isTerminal: Bool {
        if case .terminal = self { return true }
        return false
    }
}

extension AppRoute: Identifiable {
    var id: String {
        switch self {
        case .conversation: return "conversation"
        case .workspace: return "workspace"
        case .terminal(let sessionID, _, let projectID, let requestedCwd):
            return "terminal:\(projectID ?? "global"):\(sessionID):\(requestedCwd?.displayValue ?? "default")"
        case .cron(let scopeID, let taskID):
            return "cron:\(scopeID ?? "global"):\(taskID ?? "list")"
        case .cronRun(let runID):
            return "cron-run:\(runID)"
        case .cronNew:
            return "cron-new"
        case .sessionDetails(let sessionID):
            return "session-details:\(sessionID)"
        case .projects:
            return "projects"
        case .apps:
            return "apps"
        case .localApp(let id):
            return "local-app:\(id)"
        case .marketApp(let id):
            return "market-app:\(id)"
        case .marketBot(let id, let versionID, let intentID):
            return "market-bot:\(id):\(versionID ?? "latest"):\(intentID ?? "none")"
        case .project(let id):
            return "project:\(id)"
        }
    }
}

@Observable
@MainActor
final class AppNavigationModel {
    private var pagePresentationRevision: UInt64 = 0
    var presentationRevision: UInt64 { pagePresentationRevision &+ tabs.selectionRevision }
    var path: [AppRoute] = [] {
        didSet { if path != oldValue { pagePresentationRevision &+= 1 } }
    }
    /// The installed app running full screen, if any.
    var runningAppID: String? {
        didSet { if runningAppID != oldValue { pagePresentationRevision &+= 1 } }
    }
    /// The sidebar's recents filter chip. A list filter only — it never decides
    /// which mode the live conversation is in.
    var drawerFilter: RecentsFilter = .all
    var mainDrawerOpen = false
    var projectPath: [AppRoute] = []
    var cronEntry: AppRoute = .cron(scopeID: nil, taskID: nil)
    var pendingCronEntry: AppRoute?
    private(set) var cronEntryRevision = 0
    private(set) var conversationOrigin: AppTab?
    /// The shell's tab state. The model owns it so every navigation entry point below can select a tab;
    /// `TabShell` reads it and injects it with `.environment(_:)`.
    let tabs: TabCoordinator
    /// The Settings tab's stack. `SettingsHost` binds its `NavigationStack` to this array.
    var settingsPath: [SettingsPage] = []
    private var connectSheetOwner: UUID?
    var connectSheetOpen: Bool { connectSheetOwner != nil }

    func setConnectSheet(_ owner: UUID, presented: Bool) {
        if presented { connectSheetOwner = owner }
        else if connectSheetOwner == owner { connectSheetOwner = nil }
    }
    /// The tab an in-app jump to Settings came from (§2.6): Back out of the stack, or "Done", returns
    /// there. External links carry none. Tapping any tab forgets it.
    private(set) var settingsOrigin: AppTab?
    /// The last stack this model wrote itself, so `settingsPathDidChange` can tell the user's own
    /// Back (swipe / chevron, written by the `NavigationStack` binding) from our programmatic writes.
    @ObservationIgnored private var expectedSettingsPath: [SettingsPage] = []
    /// True while the phone drawer is being dragged open (or is open); reported by the drawer so the
    /// tab bar can leave before the drawer lands (§2.2).
    var drawerRevealed = false

    init(tabs: TabCoordinator? = nil) {
        self.tabs = tabs ?? TabCoordinator()
    }

    var selectedTab: AppTab {
        get { tabs.selected }
        set { tabs.select(newValue) }
    }

    /// Settings is a tab now, not a presentation: "open" means it is the selected tab.
    var settingsOpen: Bool { tabs.selected == .settings }

    /// Pushed screens above `tab`'s root (§2.2). Chats and Settings are answered from the stacks this
    /// model owns, so the answer is current in the same update as the push itself; Bots, Teams and Friends report.
    func depth(of tab: AppTab) -> Int {
        switch tab {
        case .chats: path.count
        case .projects: projectPath.count
        case .cron: tabs.depth[.cron] ?? 0
        case .settings: settingsPath.count
        case .notifications, .bots, .teams, .friends: tabs.depth[tab] ?? 0
        }
    }

    var drawerOpenOrOpening: Bool { drawerRevealed || mainDrawerOpen }

    func showSidebar() { mainDrawerOpen = true }
    func closeSidebar() { mainDrawerOpen = false }
    func focusDetail() { closeSidebar() }

    func showConversation() {
        if selectedTab == .projects || selectedTab == .cron { conversationOrigin = selectedTab }
        tabs.select(.chats)
        closeSidebar()
        path = [.conversation]
    }

    func messagePathChanged(from old: [AppRoute], to new: [AppRoute]) {
        guard selectedTab == .chats, new.isEmpty, old.first == .conversation, let origin = conversationOrigin else { return }
        conversationOrigin = nil
        tabs.select(origin)
    }

    // MARK: Settings tab (the Jump API, §5)

    private var settingsJump: SettingsJumpState<SettingsPage> {
        SettingsJumpState(root: .main, stack: settingsPath, origin: settingsOrigin)
    }

    private func adopt(_ state: SettingsJumpState<SettingsPage>) {
        settingsOrigin = state.origin
        if state.stack != settingsPath { writeSettingsPath(state.stack) }
    }

    private func writeSettingsPath(_ path: [SettingsPage]) {
        expectedSettingsPath = path
        settingsPath = path
    }

    /// The single entry for deep links and in-app shortcuts: select the Settings tab and replace its
    /// stack with `[page]` (`.main` is the empty stack). In-app shortcuts pass the tab they came from;
    /// external links pass none.
    func showSettings(_ page: SettingsPage = .main, origin: AppTab? = nil) {
        closeSidebar()
        adopt(settingsJump.reduced(by: .jump(page, origin: origin)).state)
        tabs.select(.settings)
    }

    /// "Close settings" (Done): the tab the user jumped from, else Chats; the stack is dropped.
    func closeSettings() {
        leaveSettings(to: settingsOrigin ?? .chats)
    }

    /// Leave Settings for `tab` and drop its stack and origin. For actions that belong to Chats
    /// (switching project, opening the terminal) whatever the origin was.
    func leaveSettings(to tab: AppTab = .chats) {
        settingsOrigin = nil
        writeSettingsPath([])
        tabs.select(tab)
    }

    func pushSettings(_ page: SettingsPage) {
        adopt(settingsJump.reduced(by: .push(page)).state)
    }

    func settingsBack() {
        let result = settingsJump.reduced(by: .back)
        adopt(result.state)
        if let tab = result.leaveTo { leaveSettings(to: tab) }
    }

    func popSettings() {
        guard !settingsPath.isEmpty else { return }
        writeSettingsPath(Array(settingsPath.dropLast()))
    }

    func resetSettings() {
        writeSettingsPath([])
    }

    func replaceSettingsTail(removing count: Int, with pages: [SettingsPage]) {
        let retainedCount = max(0, settingsPath.count - count)
        writeSettingsPath(Array(settingsPath.prefix(retainedCount)) + pages)
    }

    /// Fed with every change of `settingsPath` by the Settings tab. Writes this model made itself are
    /// recognised and ignored; what is left is the user going Back through the `NavigationStack`: each
    /// level popped is a `back` event, and Back out of the last page leaves to the jump's origin.
    func settingsPathDidChange(from old: [SettingsPage], to new: [SettingsPage]) {
        guard new != expectedSettingsPath else { return }
        expectedSettingsPath = new
        guard new.count < old.count else { return }
        var state = SettingsJumpState(root: SettingsPage.main, stack: old, origin: settingsOrigin)
        var leaveTo: AppTab?
        while state.stack.count > new.count {
            let step = state.reduced(by: .back)
            state = step.state
            leaveTo = step.leaveTo ?? leaveTo
            if state.stack.isEmpty { break }
        }
        settingsOrigin = state.origin
        if let leaveTo { leaveSettings(to: leaveTo) }
    }

    // MARK: Tab taps

    func restoreSection(_ tab: AppTab, teamsFromMessages: Bool) {
        guard tabs.selectionRevision == 0, path.isEmpty else { return }
        tabs.teamsFromMessages = tab == .teams && teamsFromMessages
        tabs.select(tab)
    }

    func openTeamsHome(fromMessages: Bool = false) {
        tabs.teamsFromMessages = fromMessages
        tabs.channelInvite = nil
        tabs.teamsJoinCode = nil
        tabs.teamInboxRequest = nil
        tabs.teamLinkRequest = nil
        tabs.teamServiceInboxRequest = nil
        tabs.teamsHomeRequested = true
        userSelectedTab(.teams)
    }

    /// The user tapped `tab` in the bar. A new tab is selected and the Settings origin is forgotten
    /// (`userSelectedTab`); the already-selected one unwinds its stack, or scrolls to top at its root.
    func userSelectedTab(_ tab: AppTab) {
        closeSidebar()
        conversationOrigin = nil
        adopt(settingsJump.reduced(by: .userSelectedTab).state)
        if tab == .chats { path = [] }
        if tab == tabs.selected {
            reselect(tab)
        } else {
            tabs.select(tab)
        }
    }

    private func reselect(_ tab: AppTab) {
        switch tab {
        case .chats:
            if !path.isEmpty { path.removeAll() }
        case .projects: projectPath = []
        case .cron: break // The editor owns its unsaved draft.
        case .settings:
            if settingsPath.isEmpty { tabs.requestScrollToTop(.settings) } else { resetSettings() }
        case .notifications, .bots, .teams, .friends:
            tabs.reselect(tab)
        }
    }

    func openTerminal(
        sessionID: String = "interactive",
        initialCommand: String? = nil,
        projectID: String? = nil,
        requestedCwd: TerminalRouteCwd? = nil
    ) {
        closeSidebar()
        let route = AppRoute.terminal(sessionID: sessionID, initialCommand: initialCommand,
                                      projectID: projectID, requestedCwd: requestedCwd)
        if selectedTab == .projects {
            projectPath.append(route)
        } else {
            tabs.select(.chats)
            path.append(route)
        }
    }

    var terminalPresented: Bool {
        switch selectedTab {
        case .projects: projectPath.last?.isTerminal == true
        case .chats: path.last?.isTerminal == true
        default: false
        }
    }

    func dismissTerminal() {
        guard terminalPresented else { return }
        if selectedTab == .projects { projectPath.removeLast() }
        else { path.removeLast() }
    }

    func openTerminal(
        shellRequest: ConversationShellLaunchRequest,
        projectID: String? = nil,
        sessionID: String = "interactive"
    ) {
        openTerminal(
            sessionID: sessionID,
            initialCommand: shellRequest.command,
            projectID: projectID,
            requestedCwd: shellRequest.cwd
        )
    }

    func requestCron(_ entry: AppRoute, hasUnsavedChanges: Bool) {
        if hasUnsavedChanges {
            pendingCronEntry = entry
            return
        }
        pendingCronEntry = nil
        closeSidebar()
        cronEntry = entry
        cronEntryRevision += 1
        tabs.select(.cron)
    }

    func openProjects() {
        closeSidebar()
        projectPath = []
        tabs.select(.projects)
    }

    func openProject(_ projectID: String) {
        closeSidebar()
        projectPath = [.project(id: projectID)]
        tabs.select(.projects)
    }

    func openApps() {
        pushPage(.apps)
    }

    func openLocalApp(_ appID: String) { pushPage(.localApp(id: appID)) }

    func mayPresent(capturedRevision: UInt64, on route: AppRoute) -> Bool {
        presentationRevision == capturedRevision && path.last == route && selectedTab == .chats && runningAppID == nil
    }

    func mayPresentImportedApp(capturedRevision: UInt64) -> Bool {
        mayPresent(capturedRevision: capturedRevision, on: .apps)
    }

    func openMarketApp(_ appID: String) {
        pushPage(.marketApp(id: appID))
    }

    func openMarketBot(_ botID: String, versionID: String?, intentID: String?) { pushPage(.marketBot(id: botID, versionID: versionID, intentID: intentID)) }

    /// Runs an installed app full screen over everything else.
    func runApp(_ appID: String) {
        guard DistributionFeatures.localApps else { return }
        closeSidebar()
        tabs.select(.chats)
        runningAppID = appID
    }

    /// Replace a page of the same family at the top instead of stacking
    /// duplicates (a second notification for the same task), and go back to
    /// the projects list when it is already under the top (re-opening it from
    /// a project page).
    private func pushPage(_ route: AppRoute) {
        switch route {
        case .apps, .marketApp, .localApp:
            guard DistributionFeatures.localApps else { return }
        default: break
        }
        closeSidebar()
        tabs.select(.chats)
        if let last = path.last, last.isSamePage(as: route) {
            path[path.count - 1] = route
        } else if route == .projects, let index = path.lastIndex(of: .projects) {
            path.removeSubrange((index + 1)...)
        } else {
            path.append(route)
        }
    }

    func openSessionDetails(sessionID: String) {
        closeSidebar()
        tabs.select(.chats)
        path.append(.sessionDetails(sessionID: sessionID))
    }

}

private extension AppRoute {
    /// Pages that replace one another when pushed twice in a row.
    func isSamePage(as other: AppRoute) -> Bool {
        switch (self, other) {
        case (.cron, .cron), (.cron, .cronRun), (.cronRun, .cron), (.cronRun, .cronRun),
             (.cronNew, .cronNew), (.cronNew, .cron), (.cron, .cronNew),
             (.projects, .projects), (.project, .project),
             (.apps, .apps), (.localApp, .localApp), (.marketApp, .marketApp), (.marketBot, .marketBot):
            true
        default:
            false
        }
    }
}
