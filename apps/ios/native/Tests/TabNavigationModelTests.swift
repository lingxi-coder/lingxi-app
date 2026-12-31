import XCTest

@testable import LingxiCode

/// The shell's navigation model (spec §2, §5): tab selection, the Settings jump API with its origin, Back out
/// of the last page, re-tapping a tab, and the depths the tab-bar rule reads. Pure model tests, so they also run
/// in the macOS runner: `macos-pkg/run.sh <ios-native> TabNavigationModelTests.swift`.
@MainActor
final class TabNavigationModelTests: XCTestCase {

    func testLeavingChatRejectsLateAppPresentationEvenAfterReturning() {
        for tab in [AppTab.bots, .teams, .messages, .friends, .settings] {
            let navigation = AppNavigationModel()
            navigation.openApps()
            let revision = navigation.presentationRevision
            XCTAssertTrue(navigation.mayPresentImportedApp(capturedRevision: revision))
            navigation.tabs.select(tab)
            XCTAssertFalse(navigation.mayPresentImportedApp(capturedRevision: revision))
            navigation.tabs.select(.chat)
            XCTAssertFalse(navigation.mayPresentImportedApp(capturedRevision: revision))
            XCTAssertTrue(navigation.mayPresentImportedApp(capturedRevision: navigation.presentationRevision))
        }
    }

    func testDrawerTeamsReplacesPendingLinksAndKeepsTheMessagesShortcutDistinct() {
        let navigation = AppNavigationModel()
        navigation.tabs.teamsJoinCode = "INVITE"
        navigation.showSidebar()
        navigation.openTeamsHome()
        XCTAssertEqual(navigation.selectedTab, .teams)
        XCTAssertFalse(navigation.drawerOpenOrOpening)
        XCTAssertNil(navigation.tabs.teamsJoinCode)
        XCTAssertTrue(navigation.tabs.teamsHomeRequested)
        XCTAssertFalse(navigation.tabs.teamsFromMessages)
        navigation.openTeamsHome(fromMessages: true)
        XCTAssertTrue(navigation.tabs.teamsFromMessages)
        navigation.tabs.selectTeamRoute()
        XCTAssertFalse(navigation.tabs.teamsFromMessages)
        XCTAssertFalse(navigation.tabs.teamsHomeRequested)
    }

    func testTheModelStartsOnTheChatTabWithNothingPushed() {
        let navigation = AppNavigationModel()

        XCTAssertEqual(navigation.selectedTab, .chat)
        XCTAssertFalse(navigation.settingsOpen)
        for tab in AppTab.allCases { XCTAssertEqual(navigation.depth(of: tab), 0, "\(tab)") }
        XCTAssertFalse(navigation.drawerOpenOrOpening)
    }

    func testShowingSettingsSelectsTheTabAndKeepsTheOldCallSitesWorking() {
        let navigation = AppNavigationModel()
        navigation.showSidebar()

        navigation.showSettings()
        XCTAssertEqual(navigation.selectedTab, .settings)
        XCTAssertTrue(navigation.settingsOpen)
        XCTAssertEqual(navigation.settingsPath, [])
        XCTAssertFalse(navigation.drawerOpenOrOpening, "opening settings closes the drawer")
        XCTAssertNil(navigation.settingsOrigin)

        navigation.showSettings(.voice)
        XCTAssertEqual(navigation.settingsPath, [.voice])
        XCTAssertEqual(navigation.depth(of: .settings), 1)
    }

    func testAJumpReplacesTheStackAndRemembersWhereItCameFrom() {
        let navigation = AppNavigationModel()
        navigation.showSettings(.account, origin: .chat)
        navigation.pushSettings(.voice)
        XCTAssertEqual(navigation.settingsPath, [.account, .voice])
        XCTAssertEqual(navigation.settingsOrigin, .chat)

        navigation.showSettings(.permissionMode, origin: .teams)
        XCTAssertEqual(navigation.settingsPath, [.permissionMode])
        XCTAssertEqual(navigation.settingsOrigin, .teams)

        navigation.showSettings(.main, origin: .bots)
        XCTAssertEqual(navigation.settingsPath, [], ".main is the empty stack")
        XCTAssertEqual(navigation.settingsOrigin, .bots)
    }

    func testClosingSettingsReturnsToTheOriginElseTheLastSessionSection() {
        let navigation = AppNavigationModel()
        navigation.showSettings(.account, origin: .teams)
        navigation.closeSettings()
        XCTAssertEqual(navigation.selectedTab, .teams)
        XCTAssertEqual(navigation.settingsPath, [])
        XCTAssertNil(navigation.settingsOrigin)

        navigation.showSettings(.account)
        navigation.closeSettings()
        XCTAssertEqual(navigation.selectedTab, .chat, "an external link has no origin")

        navigation.showSettings(.account, origin: .bots)
        navigation.leaveSettings()
        XCTAssertEqual(navigation.selectedTab, .chat, "actions that belong to a session ignore the origin")
        XCTAssertNil(navigation.settingsOrigin)
    }

    /// The `NavigationStack` writes the path itself when the user goes Back; the Settings tab reports it.
    func testGoingBackOutOfTheLastPageLeavesToTheOrigin() {
        let navigation = AppNavigationModel()
        navigation.showSettings(.providerList(.init(.llm)), origin: .chat)
        navigation.pushSettings(.mcpList)
        XCTAssertEqual(navigation.settingsPath.count, 2)

        // User Back: the binding shortens the path, then the tab reports old -> new.
        var old = navigation.settingsPath
        navigation.settingsPath.removeLast()
        navigation.settingsPathDidChange(from: old, to: navigation.settingsPath)
        XCTAssertEqual(navigation.selectedTab, .settings, "deeper pages pop first")
        XCTAssertEqual(navigation.settingsOrigin, .chat)

        old = navigation.settingsPath
        navigation.settingsPath.removeLast()
        navigation.settingsPathDidChange(from: old, to: navigation.settingsPath)
        XCTAssertEqual(navigation.selectedTab, .chat, "Back at depth one leaves to where the jump came from")
        XCTAssertNil(navigation.settingsOrigin)
        XCTAssertEqual(navigation.settingsPath, [])
    }

    func testManualSettingsNavigationNeverLeavesTheTab() {
        let navigation = AppNavigationModel()
        navigation.tabs.select(.settings)
        navigation.pushSettings(.appearance)

        let old = navigation.settingsPath
        navigation.settingsPath.removeLast()
        navigation.settingsPathDidChange(from: old, to: navigation.settingsPath)

        XCTAssertEqual(navigation.selectedTab, .settings)
        XCTAssertEqual(navigation.settingsPath, [])
    }

    func testTheModelsOwnWritesAreNotMistakenForTheUsersBack() {
        let navigation = AppNavigationModel()
        navigation.showSettings(.account, origin: .chat)
        let old = navigation.settingsPath

        // "Save, then pop to the root": page code calls the model; the tab then reports old -> new.
        navigation.resetSettings()
        navigation.settingsPathDidChange(from: old, to: navigation.settingsPath)

        XCTAssertEqual(navigation.selectedTab, .settings)
        XCTAssertEqual(navigation.settingsOrigin, .chat, "only the user's own Back leaves")
    }

    func testTappingATabForgetsTheOrigin() {
        let navigation = AppNavigationModel()
        navigation.showSettings(.account, origin: .chat)

        navigation.userSelectedTab(.teams)
        XCTAssertEqual(navigation.selectedTab, .teams)
        XCTAssertNil(navigation.settingsOrigin)
        XCTAssertEqual(navigation.settingsPath, [.account], "the Settings tab keeps its stack")

        navigation.userSelectedTab(.settings)
        navigation.closeSettings()
        XCTAssertEqual(navigation.selectedTab, .chat)
    }

    func testReTappingTheSelectedTabUnwindsItsStack() {
        let navigation = AppNavigationModel()
        navigation.openProject("project-a")
        XCTAssertEqual(navigation.depth(of: .code), 1)
        navigation.userSelectedTab(.code)
        XCTAssertEqual(navigation.codePath, [])

        navigation.showSettings(.account, origin: .chat)
        navigation.pushSettings(.voice)
        navigation.userSelectedTab(.settings)
        XCTAssertEqual(navigation.settingsPath, [])
        XCTAssertEqual(navigation.selectedTab, .settings, "a re-tap stays on the tab")
        XCTAssertNil(navigation.settingsOrigin)

        let scrolls = navigation.tabs.scrollToTopRequests[.settings] ?? 0
        navigation.userSelectedTab(.settings)
        XCTAssertEqual(navigation.tabs.scrollToTopRequests[.settings], scrolls + 1, "at the root a re-tap scrolls to top")
    }

    func testReTapOnTheStackTabsPopsOnlyWhenTheTabReportedDepth() {
        for tab in [AppTab.bots, .teams, .messages, .friends] {
            let navigation = AppNavigationModel()
            navigation.tabs.select(tab)

            navigation.userSelectedTab(tab)
            XCTAssertNil(navigation.tabs.popToRootRequests[tab], "\(tab)")
            XCTAssertEqual(navigation.tabs.scrollToTopRequests[tab], 1, "\(tab)")

            navigation.tabs.reportDepth(tab, 2)
            XCTAssertEqual(navigation.depth(of: tab), 2, "\(tab)")
            navigation.userSelectedTab(tab)
            XCTAssertEqual(navigation.tabs.popToRootRequests[tab], 1, "\(tab)")
            XCTAssertEqual(navigation.tabs.scrollToTopRequests[tab], 1, "\(tab)")
        }
    }

    func testMessagesAndFriendsReplaceOnlyTheOtherFriendshipStackAndPendingRoute() {
        let nav = AppNavigationModel()
        nav.restoreSection(.messages, teamsFromMessages: false)
        let ref = InboxRef(kind: .team, sourceId: "f_pair", conversationId: FriendsLogic.chatConversationID, generation: 1)
        let request = FriendsInboxRoute(ref: ref, peer: "peer", verifiedMessageID: nil)
        nav.tabs.friendsInboxRequest = request
        nav.tabs.reportDepth(.messages, 1)
        nav.showSettings(.account, origin: .messages)
        XCTAssertEqual(nav.tabs.friendsSection, .messages)
        nav.leaveSettings(to: nav.settingsOrigin)
        XCTAssertEqual(nav.selectedTab, .messages)
        XCTAssertEqual(nav.depth(of: .messages), 1)
        XCTAssertEqual(nav.tabs.friendsInboxRequest, request)

        nav.tabs.friendsRequest = .requests
        nav.tabs.select(.friends)
        XCTAssertEqual(nav.tabs.friendsSection, .friends)
        XCTAssertEqual(nav.depth(of: .messages), 0)
        XCTAssertNil(nav.tabs.friendsInboxRequest)
        XCTAssertEqual(nav.tabs.friendsRequest, .requests)

        nav.tabs.reportDepth(.friends, 2)
        nav.tabs.friendsInboxRequest = request
        nav.tabs.select(.messages)
        XCTAssertEqual(nav.tabs.friendsSection, .messages)
        XCTAssertEqual(nav.depth(of: .friends), 0)
        XCTAssertNil(nav.tabs.friendsRequest)
        XCTAssertEqual(nav.tabs.friendsInboxRequest, request)
    }

    func testPagesAndOverlaysOfASessionSectionSelectTheChatTab() {
        let navigation = AppNavigationModel()
        let opens: [(String, (AppNavigationModel) -> Void)] = [
            ("terminal", { $0.openTerminal() }),
            ("apps", { $0.openApps() }),
            ("session details", { $0.openSessionDetails(sessionID: "s1") }),
            ("market app", { $0.openMarketApp("app-1") }),
        ]
        for (name, open) in opens {
            navigation.tabs.select(.teams)
            navigation.path.removeAll()
            open(navigation)
            XCTAssertEqual(navigation.selectedTab, .chat, name)
            XCTAssertEqual(navigation.depth(of: .chat), 1, name)
        }

        navigation.tabs.select(.bots)
        navigation.runApp("app-1")
        XCTAssertEqual(navigation.selectedTab, .chat)
        XCTAssertEqual(navigation.runningAppID, "app-1")
    }

    func testAConversationOpensInItsModesSectionAndLeavesTheOtherStack() {
        let nav = AppNavigationModel()
        nav.showConversation(mode: .code)
        XCTAssertEqual(nav.selectedTab, .code)
        XCTAssertEqual(nav.codePath, [.conversation])
        nav.showConversation(mode: .chat)
        XCTAssertEqual(nav.selectedTab, .chat)
        XCTAssertEqual(nav.chatPath, [.conversation])
        XCTAssertEqual(nav.codePath, [], "there is one conversation surface")
    }

    func testAConversationOpenedFromAProjectStaysAboveIt() {
        for tab in [AppTab.chat, .code] {
            let nav = AppNavigationModel()
            nav.tabs.select(tab)
            nav.pushProject("p1")
            nav.showConversation(mode: .code)
            XCTAssertEqual(nav.selectedTab, tab)
            XCTAssertEqual(nav.path, [.project(id: "p1"), .conversation])
        }
    }

    func testBotProposalRequiresAnExplicitReviewAndBackReturnsToBots() {
        let nav = AppNavigationModel()
        let proposal = PersonalBotProposal(name: "Writer", description: "", persona: "Review copy")
        nav.tabs.select(.teams)
        nav.tabs.reviewPersonalBot(proposal)
        XCTAssertNil(nav.tabs.personalBotProposal)
        nav.tabs.select(.chat)
        nav.tabs.reviewPersonalBot(proposal)
        XCTAssertEqual(nav.selectedTab, .bots)
        XCTAssertEqual(nav.tabs.personalBotProposal, proposal)
        nav.tabs.personalBotProposal = nil
        nav.showConversation(mode: .code)
        XCTAssertEqual(nav.selectedTab, .code)
        nav.path = []
        nav.sessionPathChanged(in: .code, from: [.conversation], to: [])
        XCTAssertEqual(nav.selectedTab, .bots)
    }

    func testAConversationOpenedFromAScheduledTaskReturnsThere() {
        let nav = AppNavigationModel()
        nav.requestCron(.cronRun(runID: "r1"), hasUnsavedChanges: false)
        XCTAssertEqual(nav.cronEntry, .cronRun(runID: "r1"))
        nav.showConversation(mode: .chat)
        XCTAssertEqual(nav.selectedTab, .chat)
        nav.path = []
        nav.sessionPathChanged(in: .chat, from: [.conversation], to: [])
        XCTAssertEqual(nav.selectedTab, .cron)
    }

    func testTheDrawerEntriesLeadToTheirLists() {
        let nav = AppNavigationModel()
        nav.openProject("p1")
        nav.userSelectedTab(.friends)
        XCTAssertEqual(nav.codePath, [.project(id: "p1")], "leaving keeps the stack")
        nav.userSelectedTab(.code)
        XCTAssertEqual(nav.codePath, [])
    }

    func testProjectTerminalReturnsToItsProjectAndLeavesChatAlone() {
        let nav = AppNavigationModel()
        nav.chatPath = [.conversation]
        nav.openProject("p1")
        nav.openTerminal(projectID: "p1")
        XCTAssertTrue(nav.terminalPresented)
        XCTAssertEqual(nav.selectedTab, .code)
        nav.dismissTerminal()
        XCTAssertFalse(nav.terminalPresented)
        XCTAssertEqual(nav.codePath, [.project(id: "p1")])
        XCTAssertEqual(nav.chatPath, [.conversation])
    }

    func testSettingsEditorSurvivesADrawerRoundTrip() {
        let nav = AppNavigationModel()
        nav.userSelectedTab(.settings)
        nav.pushSettings(.hooks)
        nav.userSelectedTab(.code)
        nav.userSelectedTab(.settings)
        XCTAssertEqual(nav.settingsPath, [.hooks])
    }

    func testCronShortcutRequiresConsentBeforeReplacingADraft() {
        let nav = AppNavigationModel()
        let original = AppRoute.cronNew(prompt: "original")
        let target = AppRoute.cronRun(runID: "run2")
        nav.requestCron(original, hasUnsavedChanges: false)
        let revision = nav.cronEntryRevision
        nav.userSelectedTab(.code)
        nav.requestCron(target, hasUnsavedChanges: true)
        XCTAssertEqual(nav.pendingCronEntry, target)
        XCTAssertEqual(nav.cronEntryRevision, revision)
        XCTAssertEqual(nav.selectedTab, .code)
        nav.pendingCronEntry = nil
        nav.userSelectedTab(.cron)
        XCTAssertEqual(nav.cronEntry, original)
        nav.requestCron(target, hasUnsavedChanges: false)
        XCTAssertEqual(nav.cronEntry, target)
        XCTAssertGreaterThan(nav.cronEntryRevision, revision)
    }

    func testRestoredTeamsRetainsItsOriginUnlessAnotherRouteAlreadyOpened() {
        for fromMessages in [true, false] {
            let nav = AppNavigationModel()
            nav.restoreSection(.teams, teamsFromMessages: fromMessages)
            XCTAssertEqual(nav.selectedTab, .teams)
            XCTAssertEqual(nav.tabs.teamsFromMessages, fromMessages)
        }
        let nav = AppNavigationModel()
        nav.openProject("linked")
        nav.restoreSection(.teams, teamsFromMessages: true)
        XCTAssertEqual(nav.selectedTab, .code)
        XCTAssertFalse(nav.tabs.teamsFromMessages)
    }

    func testTheDrawerIsOpenWhileRevealedOrSelected() {
        let navigation = AppNavigationModel()
        navigation.drawerRevealed = true
        XCTAssertTrue(navigation.drawerOpenOrOpening, "dragging counts")
        navigation.drawerRevealed = false
        navigation.showSidebar()
        XCTAssertTrue(navigation.drawerOpenOrOpening)
        navigation.closeSidebar()
        XCTAssertFalse(navigation.drawerOpenOrOpening)
    }

    func testTheTabCoordinatorKeepsDepthsPerTab() {
        let tabs = TabCoordinator()
        tabs.reportDepth(.teams, 3)
        tabs.reportDepth(.friends, 1)
        tabs.reportDepth(.bots, -4)
        XCTAssertEqual(tabs.depth[.teams], 3)
        XCTAssertEqual(tabs.depth[.friends], 1)
        XCTAssertEqual(tabs.depth[.bots], 0, "a depth is never negative")
        tabs.select(.bots)
        XCTAssertEqual(tabs.selected, .bots)
    }
}
