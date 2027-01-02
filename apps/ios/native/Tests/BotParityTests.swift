import Foundation
import XCTest
@testable import LingxiCode

final class BotParityTests: XCTestCase {
    private var scope: BotAccess {
        BotAccess(domains: ["example.org"], localApps: [.init(id: "ledger", revision: 3)],
                  datasets: [.init(id: "sales", write: true, reportReview: true)], account: "alice")
    }
    private func record(_ id: String = "one", created: Double = 8) -> ProjectRecord {
        var record = ProjectRecord(id: id, name: "Notes", storageKind: .internal,
            createdAt: Date(timeIntervalSince1970: created), updatedAt: .distantPast)
        record.personalBot = PersonalBotProfile(memory: "private", revision: 4, botAccess: scope)
        return record
    }

    @MainActor func testHistorySearchIncludesHiddenAndRevokedRowsWithoutChangingGrants() {
        let folder = BotFolder(id: "a", owner: "owner", name: "Ledger", writable: true, bookmark: Data())
        let chats = (1...7).map { index in
            var row = chat()
            row.title = "Report \(index)"
            return row
        }
        let groups = [BotHistoryGroup(id: .home, chats: chats),
                      BotHistoryGroup(id: .folder("a"), folder: BotHistoryFolder(folder), chats: chats),
                      BotHistoryGroup(id: .removed, chats: chats)]
        let collapsed = BotHistoryWindow(groups, query: " ", expanded: false)
        XCTAssertEqual(collapsed.groups.map { $0.chats.count }, [5, 5, 7])
        XCTAssertEqual(collapsed.hidden, 4)
        XCTAssertEqual(BotHistoryWindow(groups, query: "", expanded: true).groups[1].chats, chats)
        let result = BotHistoryWindow(groups, query: "  report 7 ", expanded: false)
        XCTAssertEqual(result.groups.last?.id, .removed)
        XCTAssertFalse(result.expandable)
        XCTAssertTrue(result.groups.allSatisfy { $0.chats == [chats[6]] })
        XCTAssertEqual(BotHistoryWindow(groups, query: "ledger", expanded: false).groups.map(\.id), [.folder("a")])
        XCTAssertTrue(BotHistoryWindow(groups, query: "missing", expanded: true).groups.isEmpty)
    }

    @MainActor func testDraftReloadRejectsReplacementAndRestoresSavedPermissionsAndMemory() throws {
        var draft = PersonalBotDraft(expected: record())
        draft.name = "pending"
        var changed = record()
        changed.personalBot?.revision = 5
        changed.personalBot?.memory = "updated"
        var deleted = changed
        deleted.personalBot = nil
        XCTAssertNil(draft.replacement(nil))
        for unrelated in [record(), record("two"), record(created: 10), deleted] {
            XCTAssertNil(draft.replacement(unrelated))
        }
        let reloaded = try XCTUnwrap(draft.replacement(changed))
        XCTAssertEqual(reloaded.profile.memory, "updated")
        XCTAssertEqual(reloaded.expected, changed)
        XCTAssertEqual(reloaded.profileForSave, changed.personalBot)
        XCTAssertEqual(draft.name, "pending")
    }

    func testVoiceCatalogScopesNamedVoiceToModelAndRejectsStaleResponses() {
        var voice = BotVoice(reply: "voice", source: "provider", profile: "account.one")
        func response(_ profile: String, _ model: String) -> IOSAudioCloudCapability {
            let route = AudioProviderCapability(profileId: profile, providerId: "test", kind: .speech,
                supported: true, readiness: "ready", defaultModelId: model, modelIds: ["v1", "v2"])
            return IOSAudioCloudCapability(maxDurationSeconds: nil, route: route, voices: ["demo", "demo"], reason: nil)
        }
        let ready = response(voice.profile, "v1")
        let options = BotVoiceCatalog.provider(voice, capability: ready)
        XCTAssertEqual(options.voices.map(\.id), ["demo"])
        options.select("unknown", for: &voice)
        XCTAssertTrue(voice.voice.isEmpty)
        options.select("demo", for: &voice)
        XCTAssertEqual(voice.model, "v1")
        XCTAssertFalse(options.missing(voice))
        var blocked = ready
        blocked.accountIssue = .quota
        XCTAssertEqual(BotVoiceCatalog.provider(voice, capability: blocked).issue, .quota)
        for result in [blocked, response(voice.profile, "v2"), response("account.two", "v1"), response(voice.profile, "unknown")] {
            XCTAssertTrue(BotVoiceCatalog.provider(voice, capability: result).missing(voice))
        }
        voice.selectProfile("account.one")
        XCTAssertEqual(voice.voice, "demo")
        voice.selectModel("v2")
        XCTAssertTrue(voice.voice.isEmpty)
        voice.selectProfile("account.two")
        XCTAssertEqual(voice, BotVoice(reply: "voice", source: "provider", profile: "account.two"))
    }

    func testReverseLookupChecksBuildAccountVersionAndOrdering() {
        var normal = record("normal")
        normal.personalBot = nil
        let records = [record(), normal, record("older", created: 2)]
        let table = BotReachTarget.table("sales", "alice")
        let apps = BotReach.rows(records, uid: "alice", filter: .app("ledger", 3), apps: true, datasets: true)
        XCTAssertEqual(apps.map(\.botID), ["older", "one"])
        XCTAssertTrue(BotReach.rows(records, uid: "alice", filter: .app("ledger", 4), apps: true, datasets: true).isEmpty)
        XCTAssertTrue(BotReach.rows(records, uid: "bob", filter: table, apps: true, datasets: true).isEmpty)
        XCTAssertTrue(BotReach.rows(records, uid: nil, filter: table, apps: true, datasets: true).isEmpty)
        XCTAssertTrue(BotReach.rows(records, uid: "alice", apps: false, datasets: false).isEmpty)
        XCTAssertEqual(BotReach.rows(records, uid: "alice", apps: false, datasets: true).count, 2)
    }

    func testDowngradingRevokesReviewAndRevokePreservesOtherSettings() throws {
        let original = record()
        let entries = BotReach.rows([original], uid: "alice", apps: true, datasets: true)
        let app = try XCTUnwrap(entries.first)
        let table = try XCTUnwrap(entries.last)
        var expected = scope
        expected.datasets = [.init(id: "sales")]
        XCTAssertEqual(try table.reducing(original, uid: "alice", readOnly: true).botAccess, expected)
        expected.datasets = []
        expected.account = nil
        XCTAssertEqual(try table.reducing(original, uid: "alice", readOnly: false).botAccess, expected)
        let reduced = try app.reducing(original, uid: nil, readOnly: false)
        expected = scope
        expected.localApps = []
        XCTAssertEqual(reduced.botAccess, expected)
        XCTAssertEqual(reduced.memory, "private")
        XCTAssertEqual(original.personalBot?.botAccess, scope)
    }

    func testStaleOrWrongOwnerConfirmationCannotRevoke() throws {
        let grant = try XCTUnwrap(BotReach.rows([record()], uid: "alice", apps: false, datasets: true).first)
        var updated = record()
        updated.personalBot?.revision += 1
        var replaced = record()
        replaced.personalBot?.botAccess?.datasets = [.init(id: "sales")]
        for changed in [record("other"), record(created: 10), updated, replaced] {
            XCTAssertThrowsError(try grant.reducing(changed, uid: "alice", readOnly: false))
        }
        XCTAssertThrowsError(try grant.reducing(record(), uid: "bob", readOnly: false))
    }

    private func chat() -> ProjectSessionSummary {
        .init(sessionId: UUID().uuidString, title: "Notes", messageCount: 1, relativeTime: "", updatedAt: .distantPast)
    }

    @MainActor func testHistoryGroupsInFolderOrderAndKeepsRemovedGrantsSeparate() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = BotFolder(id: "a", owner: "owner", name: "Work", writable: true, bookmark: Data([1]))
        let second = BotFolder(id: "b", owner: "owner", name: "Work", writable: false, bookmark: Data([2]))
        let recent = chat(), removed = chat(), home = chat(), older = chat()
        for item in [recent, older] { try BotChatFolder(first).bind(item.sessionId, defaults: defaults) }
        try BotChatFolder(second).bind(removed.sessionId, defaults: defaults)
        var replacement = second
        replacement.token = UUID()
        let groups = BotHistoryGroup.groups(chats: [recent, removed, home, older], owner: "owner",
                                             folders: [replacement, first], defaults: defaults)
        XCTAssertEqual(groups.map(\.id), [.home, .folder("b"), .folder("a"), .removed])
        XCTAssertEqual(groups.map(\.chats), [[home], [], [recent, older], [removed]])
        XCTAssertEqual(groups[2].folder?.writable, true)
    }

    @MainActor func testHistoryDoesNotMatchAnotherOwnerOrCorruptBinding() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let other = BotFolder(id: "x", owner: "other", name: "Private", writable: true, bookmark: Data())
        let item = chat()
        defaults.set(["x"], forKey: try BotChatFolder.key("me", item.sessionId))
        let groups = BotHistoryGroup.groups(chats: [item], owner: "me", folders: [other], defaults: defaults)
        XCTAssertEqual(groups.map(\.id), [.home, .removed])
        XCTAssertNil(groups.last?.folder)
    }

    private func command(_ name: String, _ source: String, _ description: String, hidden: Bool = false) -> ConversationSlashCommand {
        ConversationSlashCommand(name: name, description: description, aliases: [], argumentHint: nil,
                                 menuDescription: nil, source: source, hidden: hidden)
    }

    func testRenameKeepsBundleRejectsCollisionAndRevokesAutomaticUse() throws {
        let old = BotPrivateSkill(name: "report", text: "Review", bundle: String(repeating: "a", count: 64))
        let existing = BotPrivateSkill(name: "taken", text: "Read")
        var profile = PersonalBotProfile(skillNames: [old.command, "safe"], privateSkills: [old, existing])
        var renamed = old
        renamed.name = "TAKEN"
        XCTAssertThrowsError(try profile.changePrivateSkill(old, to: renamed))
        renamed.name = "new"
        try profile.changePrivateSkill(old, to: renamed)
        XCTAssertEqual(profile.skillNames, ["safe"])
        XCTAssertEqual(profile.privateSkills.first(where: { $0.name == "new" })?.bundle, old.bundle)
    }

    func testSkillSearchUsesSafeSourceAndDescription() {
        let skills = PersonalBotSkills(commands: [
            command("lint", "plugin", "Check grammar"), command("format", "user", "Format invoices"),
            command("format", "managed", "duplicate"), command("hidden", "user", "ignored", hidden: true),
            command("foreign", "project", "project secret"), command("private:other", "plugin", "bad"),
        ], selected: ["gone"])
        XCTAssertEqual(skills.matching("invoice"), ["format"])
        XCTAssertEqual(skills.matching("grammar"), ["lint"])
        XCTAssertEqual(skills.matching("plugin"), ["lint"])
        XCTAssertEqual(skills.matching("", filter: .missing), ["gone"])
        XCTAssertEqual(skills.matching("", filter: .selected), ["gone"])
        XCTAssertEqual(skills.matching("", filter: .available).count, 2)
        XCTAssertTrue(skills.matching("duplicate").isEmpty)
        XCTAssertTrue(skills.matching("secret").isEmpty)
    }

    func testBulkSelectionNeverIncludesPrivateMarketOrUnavailableSkills() {
        let skills = PersonalBotSkills(commands: [command("a", "bundled", ""), command("b", "managed", "")],
            selected: ["old", "b"], marketSkills: ["market:new", "private:local"])
        XCTAssertEqual(skills.additions(skills.matching("")), ["a"])
        XCTAssertEqual(skills.matching("", filter: .private), ["private:local"])
        XCTAssertTrue(skills.additions(skills.matching("", filter: .market)).isEmpty)
    }
}
