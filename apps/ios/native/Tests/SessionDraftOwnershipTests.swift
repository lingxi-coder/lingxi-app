import XCTest
@testable import LingxiCode

final class SessionDraftOwnershipTests: XCTestCase {
    func testOrdinaryDraftSurvivesColdLaunchWithoutReplacingHistoryOrAnotherAccount() throws {
        let suite = "SessionDraftOwnershipTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let writer = ProjectScopedPreferences(defaults: defaults)
        writer.setDraftAccountUID("first")
        let id = UUID().uuidString.lowercased()
        let row = ProjectSessionSummary(sessionId: id, title: "新对话", messageCount: 0, relativeTime: "",
            updatedAt: Date(), mode: .chat, transcriptPath: "/workspace/\(id).jsonl")
        let history = ProjectSessionSummary(sessionId: "history", title: "Sent", messageCount: 2, relativeTime: "",
            updatedAt: Date(), mode: .chat, transcriptPath: "/workspace/history.jsonl")
        let rows = [history, row]
        XCTAssertNil(writer.ordinaryDraft(scope: .global, mode: .chat, sessions: rows))
        writer.setDraft("unsent", scope: .global, mode: .chat, ownerSessionID: id)
        writer.rememberOrdinaryDraft(id, scope: .global, mode: .chat)
        writer.setActiveSessionID(id, scope: .global, mode: .chat)
        let reader = ProjectScopedPreferences(defaults: defaults)
        reader.setDraftAccountUID("second")
        XCTAssertEqual(reader.launchSessionID(scope: .global, mode: .chat, sessions: rows), "")
        reader.setDraftAccountUID("first")
        XCTAssertEqual(reader.launchSessionID(scope: .global, mode: .chat, sessions: rows), id)
        reader.setActiveSessionID("", scope: .global, mode: .chat)
        XCTAssertEqual(reader.launchSessionID(scope: .global, mode: .chat, sessions: rows), id)
        XCTAssertEqual(reader.draft(scope: .global, mode: .chat, ownerSessionID: id), "unsent")
        XCTAssertNil(reader.ordinaryDraft(scope: .global, mode: .code, sessions: rows))
        XCTAssertNil(reader.ordinaryDraft(scope: .project("p"), mode: .chat, sessions: rows))
        reader.setActiveSessionID(history.sessionId, scope: .global, mode: .chat)
        XCTAssertEqual(reader.launchSessionID(scope: .global, mode: .chat, sessions: rows), history.sessionId)
        XCTAssertEqual(reader.ordinaryDraft(scope: .global, mode: .chat, sessions: rows)?.sessionId, id)
        reader.setActiveSessionID("", scope: .global, mode: .chat)
        reader.setDraft("pending transfer", scope: .global, mode: .chat, ownerSessionID: "")
        XCTAssertEqual(reader.launchSessionID(scope: .global, mode: .chat, sessions: rows), "")
    }

    func testOrdinaryDraftRequiresAnUnsentUntitledAndUnpinnedOwner() throws {
        let suite = "SessionDraftOwnershipTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = ProjectScopedPreferences(defaults: defaults)
        let id = UUID().uuidString.lowercased()
        let scope = ConversationScope.project("letters")
        let row = ProjectSessionSummary(sessionId: id, title: "New Conversation", messageCount: 0,
            relativeTime: "", updatedAt: Date(), mode: .code, transcriptPath: "/workspace/\(id).jsonl")
        preferences.rememberOrdinaryDraft(id, scope: scope, mode: .code)
        preferences.retireOrdinaryDraft(UUID().uuidString, scope: scope, mode: .code)
        func candidate(_ edit: (inout ProjectSessionSummary) -> Void = { _ in }) -> ProjectSessionSummary? {
            var copy = row
            edit(&copy)
            return preferences.ordinaryDraft(scope: scope, mode: .code, sessions: [copy])
        }
        XCTAssertEqual(candidate(), row)
        XCTAssertNil(candidate { $0.messageCount = 1 })
        XCTAssertNil(candidate { $0.title = "Personal draft" })
        XCTAssertNil(candidate { $0.hasUserTitle = true })
        XCTAssertNil(candidate { $0.isArchived = true })
        XCTAssertNil(candidate { $0.mode = .chat })
        XCTAssertNil(candidate { $0.transcriptPath = nil })
        _ = preferences.setSessionPinned(true, sessionID: id)
        XCTAssertNil(candidate())
        _ = preferences.setSessionPinned(false, sessionID: id)
        preferences.setHandoffReference(SessionHandoffReference(sourceScopeKey: "global", sourceSessionID: "other",
            sourceMode: .chat, targetMode: .code, cutoff: "c", requestID: "r"), sessionID: id, scope: scope, mode: .code)
        XCTAssertNil(candidate())
        preferences.setHandoffReference(nil, sessionID: id, scope: scope, mode: .code)
        preferences.retireOrdinaryDraft(id, scope: scope, mode: .code)
        XCTAssertNil(candidate())
    }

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
