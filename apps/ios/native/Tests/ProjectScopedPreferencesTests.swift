import XCTest
@testable import LingxiCode

final class ProjectScopedPreferencesTests: XCTestCase {
    func testManualOrdersPersistBySectionAndPreservePins() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        XCTAssertEqual(preferences.sessionOrders(), [:])
        let pins = preferences.setSessionPinned(true, sessionID: "s1", now: Date(timeIntervalSince1970: 5))
        _ = preferences.setSessionOrder(["s2", "s1"], group: "code:project.a")
        _ = preferences.setSessionOrder(["s5", "s3"], group: "chat:project.a")
        _ = preferences.setSessionOrder(["a", "b"], group: "chat:global")
        _ = preferences.setSessionOrder(["c", "d"], group: "code:global")
        _ = preferences.setSessionOrder(["s1", "s1"], group: "code:project.a")
        let restored = ProjectScopedPreferences(defaults: defaults)
        XCTAssertEqual(restored.sessionOrders(), ["code:project.a": ["s2", "s1"], "chat:project.a": ["s5", "s3"],
                                                  "chat:global": ["a", "b"], "code:global": ["c", "d"]])
        XCTAssertEqual(restored.sessionPinnedAt(), pins)
    }

    func testUnindexedHandoffRestoresBlankDraftBeforeOwnerRegistration() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        preferences.setActiveSessionID("prior", scope: .global, mode: .chat)
        preferences.setDraft("prior draft", scope: .global, mode: .chat, ownerSessionID: "prior")
        let units: [UInt16] = [0x61, 0xD800, 0x62]
        let text = String(decoding: units, as: UTF16.self)
        let reference = SessionHandoffReference(sourceScopeKey: "project.p", sourceSessionID: "source",
            sourceMode: .code, targetMode: .chat, cutoff: "cutoff", requestID: "request")
        preferences.saveNewDraft(text, sourceCodeUnits: units, reference: reference,
                                 scope: .global, mode: .chat, sessionID: "", indexed: false)
        let reopened = ProjectScopedPreferences(defaults: defaults)
        XCTAssertEqual(reopened.activeSessionID(scope: .global, mode: .chat), "")
        XCTAssertEqual(reopened.draft(scope: .global, mode: .chat, ownerSessionID: ""), text)
        XCTAssertEqual(reopened.draftSourceCodeUnits(scope: .global, mode: .chat, ownerSessionID: ""), units)
        XCTAssertEqual(reopened.handoffReference(sessionID: "", scope: .global, mode: .chat), reference)
        XCTAssertEqual(reopened.draft(scope: .global, mode: .chat, ownerSessionID: "prior"), "prior draft")
    }

    func testHandoffDraftSourceAndReferenceSurviveRestoreWithoutChangingOwners() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let units: [UInt16] = [0x61, 0xD800, 0x62]
        let reference = SessionHandoffReference(sourceScopeKey: "project.p", sourceSessionID: "source",
            sourceMode: .code, targetMode: .chat, cutoff: "fixed-cutoff", requestID: "request")
        preferences.setDraft(String(decoding: units, as: UTF16.self), scope: .global, mode: .chat, ownerSessionID: "target")
        preferences.setDraftSourceCodeUnits(units, scope: .global, mode: .chat, ownerSessionID: "target")
        preferences.setHandoffReference(reference, sessionID: "target", scope: .global, mode: .chat)
        let reopened = ProjectScopedPreferences(defaults: defaults)
        XCTAssertEqual(reopened.draftSourceCodeUnits(scope: .global, mode: .chat, ownerSessionID: "target"), units)
        XCTAssertNil(reopened.draftSourceCodeUnits(scope: .project("p"), mode: .chat, ownerSessionID: "target"))
        XCTAssertNil(reopened.draftSourceCodeUnits(scope: .global, mode: .code, ownerSessionID: "target"))
        XCTAssertEqual(reopened.handoffReference(sessionID: "target", scope: .global, mode: .chat), reference)
        XCTAssertNil(reopened.handoffReference(sessionID: "target", scope: .global, mode: .code))
        reopened.setDraft("edited", scope: .global, mode: .chat, ownerSessionID: "target")
        XCTAssertNil(reopened.draftSourceCodeUnits(scope: .global, mode: .chat, ownerSessionID: "target"))
        reopened.setDraft("é", scope: .global, mode: .chat, ownerSessionID: "target")
        reopened.setDraftSourceCodeUnits(Array("é".utf16), scope: .global, mode: .chat, ownerSessionID: "target")
        reopened.setDraft("e\u{0301}", scope: .global, mode: .chat, ownerSessionID: "target")
        XCTAssertNil(reopened.draftSourceCodeUnits(scope: .global, mode: .chat, ownerSessionID: "target"),
                     "Canonical-equivalent edits must not restore stale source units")
    }

    func testLastScopeIsStoredIndependentlyForEachMode() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        preferences.setLastScope(.project("code-project"), mode: .code)
        preferences.setLastScope(.global, mode: .chat)
        XCTAssertEqual(preferences.lastScope(mode: .code), .project("code-project"))
        XCTAssertEqual(preferences.lastScope(mode: .chat), .global)
    }

    func testSessionScopeCannotFollowItsWorkspaceIntoAProject() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        XCTAssertTrue(preferences.claimSessionScope(sessionID: "abc", scope: .global))
        XCTAssertFalse(preferences.claimSessionScope(sessionID: "abc", scope: .project("p")))
        XCTAssertEqual(preferences.sessionScope(sessionID: "abc"), .global)
    }

    func testInvalidScopeRegistryIsNotOverwrittenByAClaim() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = "conversation.spaces.session-scopes"
        for invalid: [String: Any] in [["existing": 4], ["existing": "project."]] {
            defaults.set(invalid, forKey: key)
            let preferences = ProjectScopedPreferences(defaults: defaults)
            XCTAssertFalse(preferences.hasValidSessionScopeRegistry)
            XCTAssertFalse(preferences.claimSessionScope(sessionID: "new", scope: .global))
            XCTAssertEqual(defaults.dictionary(forKey: key) as NSDictionary?, invalid as NSDictionary)
        }
    }

    func testObservedScopeRegistryCannotDisappearAndBeRecreated() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        XCTAssertTrue(preferences.claimSessionScope(sessionID: "existing", scope: .global))
        defaults.removeObject(forKey: "conversation.spaces.session-scopes")
        XCTAssertFalse(preferences.hasValidSessionScopeRegistry)
        XCTAssertFalse(preferences.claimSessionScope(sessionID: "new", scope: .global))
        XCTAssertNil(defaults.object(forKey: "conversation.spaces.session-scopes"))
    }

    func testLastModeDefaultsToCodeAndPersistsTheSelection() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        defaults.set("chat", forKey: "conversation.last-mode")
        defaults.set("chat", forKey: "conversation.current-mode")
        XCTAssertEqual(preferences.lastMode(), .code)
        XCTAssertEqual(preferences.currentMode(), .code)
        preferences.setLastMode(.chat)
        XCTAssertEqual(ProjectScopedPreferences(defaults: defaults).lastMode(), .chat)
        preferences.setCurrentMode(.code)
        XCTAssertEqual(preferences.currentMode(), .code)
        XCTAssertEqual(preferences.lastMode(), .chat)
        XCTAssertEqual(preferences.currentMode(), .code)
    }
    #if DEBUG
    func testUITestSessionsAndDraftsCannotOverwriteUserPreferences() {
        let appSuite = "ProjectScopedPreferencesTests.app.\(UUID().uuidString)"
        let testSuite = "ProjectScopedPreferencesTests.ui.\(UUID().uuidString)"
        let appDefaults = UserDefaults(suiteName: appSuite)!
        let testDefaults = UserDefaults(suiteName: testSuite)!
        defer {
            appDefaults.removePersistentDomain(forName: appSuite)
            testDefaults.removePersistentDomain(forName: testSuite)
        }

        let normal = ProjectScopedPreferences.forRuntime(
            environment: [:], appDefaults: appDefaults, uiTestSuiteName: testSuite
        )
        normal.setActiveSessionID("real-session", scope: .global, mode: .code)
        normal.setDraft("real draft", scope: .global, mode: .code, ownerSessionID: "")

        let uiTest = ProjectScopedPreferences.forRuntime(
            environment: ["LINGXI_UI_TESTING": "1"], appDefaults: appDefaults, uiTestSuiteName: testSuite
        )
        uiTest.setActiveSessionID("ui-files-session", scope: .global, mode: .code)
        uiTest.setDraft("test draft", scope: .global, mode: .code, ownerSessionID: "")

        let reopened = ProjectScopedPreferences.forRuntime(
            environment: [:], appDefaults: appDefaults, uiTestSuiteName: testSuite
        )
        XCTAssertEqual(reopened.activeSessionID(scope: .global, mode: .code), "real-session")
        XCTAssertEqual(reopened.draft(scope: .global, mode: .code, ownerSessionID: ""), "real draft")
        let reopenedUITest = ProjectScopedPreferences.forRuntime(
            environment: ["LINGXI_UI_TESTING": "1"], appDefaults: appDefaults, uiTestSuiteName: testSuite
        )
        XCTAssertEqual(reopenedUITest.activeSessionID(scope: .global, mode: .code), "ui-files-session")
        XCTAssertEqual(reopenedUITest.draft(scope: .global, mode: .code, ownerSessionID: ""), "test draft")
    }
    #endif

    func testRestoreUsesOnlyTheSelectedModeSession() {
        XCTAssertEqual(
            ConversationModeRestorePolicy.sessionID(
                mode: .chat,
                scoped: nil
            ),
            ""
        )
        XCTAssertEqual(
            ConversationModeRestorePolicy.sessionID(
                mode: .chat,
                scoped: "chat-session"
            ),
            "chat-session"
        )
    }

    func testCodeRestoreDoesNotAdoptAnUnscopedSession() {
        XCTAssertEqual(
            ConversationModeRestorePolicy.sessionID(
                mode: .code,
                scoped: nil
            ),
            ""
        )
    }

    func testAutomaticResumeKeepsSessionCapturedDirectoryAndMode() {
        let summary = ProjectSessionSummary(sessionId: "session-a", title: "A", messageCount: 1, relativeTime: "Now", updatedAt: Date(),
            workspaceDirectory: "/home/lingxi/a")
        XCTAssertEqual(ConversationModeRestorePolicy.sessionID(mode: .code, scoped: "session-a", sessions: [summary]), "session-a")
        XCTAssertEqual(ConversationModeRestorePolicy.sessionID(mode: .chat, scoped: "session-a", sessions: [summary]), "")
        var archived = summary
        archived.isArchived = true
        XCTAssertEqual(ConversationModeRestorePolicy.sessionID(mode: .code, scoped: "session-a", sessions: [archived]), "")
    }

    func testDraftsAndSessionsAreIsolatedByProject() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)

        preferences.setDraft("global", scope: .global, mode: .code, ownerSessionID: "")
        preferences.setDraft("alpha", scope: .project("A"), mode: .code, ownerSessionID: "")
        preferences.setDraft("beta", scope: .project("B"), mode: .code, ownerSessionID: "")
        preferences.setActiveSessionID("session-a", scope: .project("A"), mode: .code)
        preferences.setActiveSessionID("session-b", scope: .project("B"), mode: .code)

        XCTAssertEqual(preferences.draft(scope: .global, mode: .code, ownerSessionID: ""), "global")
        XCTAssertEqual(preferences.draft(scope: .project("A"), mode: .code, ownerSessionID: ""), "alpha")
        XCTAssertEqual(preferences.draft(scope: .project("B"), mode: .code, ownerSessionID: ""), "beta")
        XCTAssertEqual(preferences.activeSessionID(scope: .project("A"), mode: .code), "session-a")
        XCTAssertEqual(preferences.activeSessionID(scope: .project("B"), mode: .code), "session-b")
    }

    func testStoredSessionDistinguishesMissingSelectionFromExplicitNewChat() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)

        XCTAssertNil(preferences.storedActiveSessionID(scope: .project("p"), mode: .code))

        preferences.setActiveSessionID("", scope: .project("p"), mode: .code)

        XCTAssertEqual(preferences.storedActiveSessionID(scope: .project("p"), mode: .code), "")
    }

    func testScheduledGlobalAndProjectSpacesStayIsolated() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)

        XCTAssertEqual(preferences.draft(scope: .project("Proj-A"), mode: .code, ownerSessionID: ""), "")
        XCTAssertNil(preferences.storedActiveSessionID(scope: .project("proj-a"), mode: .code))
        XCTAssertEqual(preferences.draft(scope: .project("proj-a"), mode: .code, ownerSessionID: "same-session"), "")

        preferences.setDraft("current", scope: .project("Proj-A"), mode: .code, ownerSessionID: "")
        preferences.setDraft("global", scope: .global, mode: .code, ownerSessionID: "")
        preferences.setDraft("scheduled", scope: .scheduled, mode: .code, ownerSessionID: "")
        XCTAssertEqual(preferences.draft(scope: .project("proj-a"), mode: .code, ownerSessionID: ""), "current")
        XCTAssertEqual(preferences.draft(scope: .global, mode: .code, ownerSessionID: ""), "global")
        XCTAssertEqual(preferences.draft(scope: .scheduled, mode: .code, ownerSessionID: ""), "scheduled")
    }

    func testSessionDraftUsesCanonicalOwnerIdentity() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let id = UUID().uuidString
        preferences.setDraft("owned", scope: .global, mode: .code, ownerSessionID: id)
        XCTAssertEqual(preferences.draft(scope: .global, mode: .code, ownerSessionID: id.lowercased()), "owned")
    }

    func testModeScopedKeysKeepChatAndCodeStateSeparate() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)

        preferences.setDraft("chat-draft", scope: .project("proj-a"), mode: .chat, ownerSessionID: "")
        preferences.setDraft("code-draft", scope: .project("proj-a"), mode: .code, ownerSessionID: "")
        preferences.setActiveSessionID("chat-session", scope: .project("proj-a"), mode: .chat)
        preferences.setActiveSessionID("code-session", scope: .project("proj-a"), mode: .code)

        XCTAssertEqual(preferences.draft(scope: .project("proj-a"), mode: .chat, ownerSessionID: ""), "chat-draft")
        XCTAssertEqual(preferences.draft(scope: .project("proj-a"), mode: .code, ownerSessionID: ""), "code-draft")
        XCTAssertEqual(preferences.activeSessionID(scope: .project("proj-a"), mode: .chat), "chat-session")
        XCTAssertEqual(preferences.activeSessionID(scope: .project("proj-a"), mode: .code), "code-session")
        XCTAssertEqual(defaults.string(forKey: "conversation.spaces.project.proj-a.chat.draft"), "chat-draft")
        XCTAssertEqual(defaults.string(forKey: "conversation.spaces.project.proj-a.code.active-session"), "code-session")
    }

    func testSessionPinsPersistAndUnpinRemovesThem() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let stamp = Date(timeIntervalSince1970: 1_000_000)

        XCTAssertTrue(preferences.sessionPinnedAt().isEmpty)

        let pinned = preferences.setSessionPinned(true, sessionID: "s1", now: stamp)
        XCTAssertEqual(pinned["s1"], stamp)
        XCTAssertEqual(preferences.sessionPinnedAt()["s1"], stamp)
        // Session pins are separate from workspace pins.
        XCTAssertTrue(preferences.workspacePinnedAt().isEmpty)

        let unpinned = preferences.setSessionPinned(false, sessionID: "s1")
        XCTAssertTrue(unpinned.isEmpty)
        XCTAssertTrue(preferences.sessionPinnedAt().isEmpty)
    }

    func testCronResultsSeenAtIsAbsentUntilSet() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let stamp = Date(timeIntervalSince1970: 2_000_000)

        XCTAssertNil(preferences.cronResultsSeenAt())

        preferences.setCronResultsSeenAt(stamp)

        XCTAssertEqual(preferences.cronResultsSeenAt(), stamp)
    }
}

extension ProjectScopedPreferencesTests {
    func testDraftClearDoesNotTouchOtherOwners() throws {
        let suite = "DraftClear." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let units: [UInt16] = [0x61, 0xd800, 0x62]
        let text = String(decoding: units, as: UTF16.self)
        let prefs = ProjectScopedPreferences(defaults: defaults)
        prefs.setDraft(text, scope: .global, mode: .code, ownerSessionID: "one")
        prefs.setDraft("untouched", scope: .global, mode: .code, ownerSessionID: "two")
        prefs.setDraftSourceCodeUnits(units, scope: .global, mode: .code, ownerSessionID: "one")
        XCTAssertEqual(prefs.draft(scope: .global, mode: .chat, ownerSessionID: "one"), text)
        XCTAssertEqual(prefs.draftSourceCodeUnits(scope: .global, mode: .code, ownerSessionID: "one"), units)
        prefs.setDraftSourceCodeUnits(nil, scope: .global, mode: .code, ownerSessionID: "one")
        XCTAssertNil(prefs.draftSourceCodeUnits(scope: .global, mode: .code, ownerSessionID: "one"))
        prefs.setDraft("", scope: .global, mode: .code, ownerSessionID: "one")
        let reopened = ProjectScopedPreferences(defaults: defaults)
        XCTAssertTrue(reopened.hasDraft(scope: .global, mode: .chat, ownerSessionID: "one"))
        XCTAssertFalse(reopened.hasDraft(scope: .global, mode: .chat, ownerSessionID: "absent"))
        XCTAssertEqual(reopened.draft(scope: .global, mode: .code, ownerSessionID: "one"), "")
        XCTAssertEqual(reopened.draft(scope: .global, mode: .code, ownerSessionID: "two"), "untouched")
        reopened.setDraftAccountUID("other")
        XCTAssertFalse(reopened.hasDraft(scope: .global, mode: .code, ownerSessionID: "one"))
        reopened.setDraft("private", scope: .global, mode: .code, ownerSessionID: "one")
        reopened.setDraftAccountUID(nil)
        XCTAssertEqual(reopened.draft(scope: .global, mode: .code, ownerSessionID: "one"), "")
    }
}
