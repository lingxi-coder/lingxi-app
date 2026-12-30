import XCTest
@testable import LingxiCode

final class SessionDraftOwnershipTests: XCTestCase {
    func testDraftBindingsExpireOnAccountChangesEvenWhenReturningToTheSameUID() {
        let preferences = ProjectScopedPreferences()
        preferences.setDraftAccountUID("alice")
        let captured = preferences.draftAccountRevision
        let copy = preferences
        copy.setDraftAccountUID("alice")
        XCTAssertEqual(preferences.draftAccountRevision, captured)
        copy.setDraftAccountUID(nil)
        let signedOut = preferences.draftAccountRevision
        XCTAssertNotEqual(signedOut, captured)
        copy.setDraftAccountUID("alice")
        XCTAssertNotEqual(preferences.draftAccountRevision, captured)
        XCTAssertNotEqual(preferences.draftAccountRevision, signedOut)
    }

    func testProjectCopyKeepsEditedSummaryAndSourceInBothDirections() {
        let suite = "SessionDraftOwnershipTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let project = ConversationScope.project("notes")
        for target in SessionMode.allCases {
            let source: SessionMode = target == .chat ? .code : .chat
            let reference = SessionHandoffReference(sourceScopeKey: "project.original", sourceSessionID: "origin",
                sourceMode: source, targetMode: target, cutoff: "fixed", requestID: "req")
            let id = "new-" + target.rawValue
            preferences.setDraft("do not replace", scope: project, mode: target, ownerSessionID: "prior")
            preferences.saveNewDraft("edited", sourceCodeUnits: nil, reference: reference,
                scope: project, mode: target, sessionID: id, indexed: false)
            let reopened = ProjectScopedPreferences(defaults: defaults)
            for key in [id, ""] {
                XCTAssertEqual(reopened.draft(scope: project, mode: target, ownerSessionID: key), "edited")
                XCTAssertEqual(reopened.handoffReference(sessionID: key, scope: project, mode: target), reference)
                XCTAssertNil(reopened.draftSourceCodeUnits(scope: project, mode: target, ownerSessionID: key))
            }
            XCTAssertEqual(reopened.draft(scope: project, mode: target, ownerSessionID: "prior"), "do not replace")
            XCTAssertEqual(reference.sourceScope(for: target), .project("original"))
            XCTAssertNil(reference.sourceScope(for: source))
            XCTAssertNil(reopened.handoffReference(sessionID: id, scope: .global, mode: target))
            XCTAssertNil(reopened.handoffReference(sessionID: id, scope: project, mode: source))
        }
    }

    func testHandoffLinkIsBoundToItsDraftAccountAndRejectsInvalidScope() {
        let suite = "SessionDraftOwnershipTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let reference = SessionHandoffReference(sourceScopeKey: "global", sourceSessionID: "origin",
            sourceMode: .chat, targetMode: .code, cutoff: "fixed", requestID: "req")
        preferences.setDraftAccountUID("alice")
        preferences.saveNewDraft("summary", sourceCodeUnits: nil, reference: reference,
            scope: .global, mode: .code, sessionID: "draft", indexed: true)
        preferences.setDraftAccountUID("bob")
        XCTAssertNil(preferences.handoffReference(sessionID: "draft", scope: .global, mode: .code))
        XCTAssertEqual(preferences.draft(scope: .global, mode: .code, ownerSessionID: "draft"), "")
        preferences.setDraftAccountUID("alice")
        XCTAssertEqual(preferences.handoffReference(sessionID: "draft", scope: .global, mode: .code), reference)
        let invalid = SessionHandoffReference(sourceScopeKey: "remote.host.id", sourceSessionID: "origin",
            sourceMode: .chat, targetMode: .code, cutoff: "fixed", requestID: "req")
        XCTAssertNil(invalid.sourceScope(for: .code))
    }

    func testFreshLaunchKeepsTheSelectedSpaceBeforeSessionCreation() {
        let suite = "SessionDraftOwnershipTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        preferences.setLastMode(.chat)
        preferences.setCurrentMode(.code)
        XCTAssertEqual(preferences.currentMode(), .code)
        XCTAssertEqual(preferences.lastMode(), .chat)
    }

    func testRestoringSameModeKeepsEachSessionDraft() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let scope = ConversationScope.project("shared")
        preferences.setDraft("session B draft", scope: scope, mode: .code, ownerSessionID: "B")

        let restored = preferences.draftForFailedSelection(
            "session A draft", scope: scope, mode: .code,
            fromOwner: "A", toOwner: "B"
        )
        XCTAssertEqual(restored, "session B draft")
        XCTAssertEqual(preferences.draft(scope: scope, mode: .code, ownerSessionID: "A"), "session A draft")

        let reopened = preferences.draftForFailedSelection(
            "edited B draft", scope: scope, mode: .code,
            fromOwner: "B", toOwner: "A"
        )
        XCTAssertEqual(reopened, "session A draft")
        XCTAssertEqual(preferences.draft(scope: scope, mode: .code, ownerSessionID: "B"), "edited B draft")
    }

    func testRestoringMissingOwnerNeverCopiesOutgoingDraft() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let scope = ConversationScope.project("shared")
        XCTAssertEqual(preferences.draftForFailedSelection(
            "code draft", scope: scope, mode: .code,
            fromOwner: "code", toOwner: "unseen"
        ), "")
        XCTAssertEqual(preferences.draft(scope: scope, mode: .code, ownerSessionID: "code"), "code draft")
    }

    func testNewSessionDraftsRemainSeparateByModeAndScope() {
        let suite = "ProjectScopedPreferencesTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let scope = ConversationScope.global
        preferences.setDraft("chat draft", scope: scope, mode: .chat, ownerSessionID: "")
        preferences.setDraft("code draft", scope: scope, mode: .code, ownerSessionID: "")
        XCTAssertEqual(preferences.draft(scope: scope, mode: .chat, ownerSessionID: ""), "chat draft")
        XCTAssertEqual(preferences.draft(scope: scope, mode: .code, ownerSessionID: ""), "code draft")
        XCTAssertEqual(preferences.draft(scope: .project("another"), mode: .chat, ownerSessionID: ""), "")
    }

    func testSavedEmptyDraftIsNotMistakenForMissingDraft() {
        let suite = "SessionDraftOwnershipTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let scope = ConversationScope.project("authoring")
        XCTAssertFalse(preferences.hasDraft(scope: scope, mode: .code, ownerSessionID: ""))
        XCTAssertFalse(preferences.hasDraft(scope: scope, mode: .code, ownerSessionID: "A"))
        preferences.setDraft("", scope: scope, mode: .code, ownerSessionID: "A")
        XCTAssertTrue(preferences.hasDraft(scope: scope, mode: .code, ownerSessionID: "A"))
        XCTAssertFalse(preferences.hasDraft(scope: scope, mode: .code, ownerSessionID: "B"))
        preferences.setDraft("", scope: scope, mode: .code, ownerSessionID: "")
        XCTAssertTrue(preferences.hasDraft(scope: scope, mode: .code, ownerSessionID: ""))
        XCTAssertFalse(preferences.hasDraft(scope: scope, mode: .chat, ownerSessionID: ""))
    }
}
