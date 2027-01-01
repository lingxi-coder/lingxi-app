import XCTest
@testable import LingxiCode

final class BotsLogicTests: XCTestCase {
    func testPersonalBotSkillsHidePrivateAndHiddenCommandsAndKeepExistingSelections() {
        func command(_ name: String, _ source: String, hidden: Bool = false) -> ConversationSlashCommand {
            ConversationSlashCommand(name: name, description: "", aliases: [], argumentHint: nil,
                                     menuDescription: nil, source: source, hidden: hidden)
        }
        var lossy = command("�", "user")
        lossy.sourceNameCodeUnits = [0xd800]
        let skills = PersonalBotSkills(commands: [
            command("public", "user"), command("deployment", "managed"), command("installed", "bundled"),
            command("vendor:hello", "plugin"), command("public", "plugin"), command("builtin", "builtin"),
            command("private", "project"), command("secret", "managed", hidden: true), command("two words", "user"), lossy
        ], selected: ["public", "no-longer-installed"])
        XCTAssertEqual(skills.available, ["public", "deployment", "installed", "vendor:hello"])
        XCTAssertEqual(Set(skills.names), skills.available.union(["no-longer-installed"]))
        XCTAssertEqual(skills.names.count, 5)
        let market = PersonalBotSkills(commands: [command("market:other", "plugin"), command("private", "project")],
                                       selected: [], marketSkills: ["market:mine"])
        XCTAssertEqual(market.names, ["market:mine"])
    }

    func testSkillQueriesReuseCandidatesAndRefreshAvailabilityWithTheCatalog() {
        var reads = 0
        var restricted = false
        let commands = (0..<256).lazy.map { index -> ConversationSlashCommand in
            reads += 1
            return ConversationSlashCommand(name: "skill-\(index)", description: "", aliases: [], argumentHint: nil,
                                            menuDescription: nil, source: restricted ? "project" : "user", hidden: false)
        }
        let catalog = PersonalBotSkills(commands: commands, selected: ["skill-21", "removed"], marketSkills: ["market:mine"])
        XCTAssertEqual(catalog.selected, ["skill-21", "removed"])
        XCTAssertEqual(catalog.matching(" \n "), catalog.names)
        XCTAssertEqual(catalog.matching(" SKILL-25 "), ["skill-25"] + (250...255).map { "skill-\($0)" })
        XCTAssertEqual(catalog.matching("removed"), ["removed"])
        XCTAssertFalse(catalog.available.contains("removed"))
        for query in ["s", "sk", "skill", "skill-2", "skill-21", "", "market:mine"] {
            XCTAssertFalse(catalog.matching(query).isEmpty)
        }
        XCTAssertEqual(reads, 256)

        restricted = true
        let changed = PersonalBotSkills(commands: commands, selected: ["skill-21"], marketSkills: ["market:other"])
        XCTAssertEqual(reads, 512)
        XCTAssertEqual(changed.names, ["market:other", "skill-21"])
        XCTAssertEqual(changed.available, ["market:other"])
        XCTAssertEqual(changed.selected, ["skill-21"])
    }

    func testGrantEditsTrackUTF8LimitsAndRevocationWithoutChangingTheManifest() {
        let digest = String(repeating: "a", count: 64)
        let full = String(repeating: "🌙", count: 4096)
        let market = PersonalBotMarketInfo(listingId: "listing", versionId: "release", releaseDigest: digest,
            version: "1.0.0", license: "MIT",
            skills: (0..<100).map { .init(name: "skill-\($0)", sha256: digest) },
            resources: (0..<100).map { .init(id: "id-\($0)", required: $0 == 0, text: $0 < 4 ? full : nil) },
            examples: ["example"])
        var draft = PersonalBotMarketInfo.GrantDraft(market)
        func check(_ bytes: Int, valid: Bool) {
            XCTAssertEqual(draft.totalBytes, bytes)
            XCTAssertEqual(draft.validationError == nil, valid)
            var persisted = market
            persisted.resources = draft.resources
            XCTAssertEqual(persisted.validationError(), draft.validationError)
            XCTAssertEqual(persisted.unbound, market.unbound)
        }
        check(65536, valid: true)
        XCTAssertFalse(draft.dirty)
        draft.setText("中", at: 99)
        check(65539, valid: false)
        draft.setText(" \n\t", at: 0)
        XCTAssertNil(draft.resources[0].text)
        check(49155, valid: true)
        draft.setText(full + "a", at: 1)
        check(49156, valid: false)
        draft.setText("x\0y", at: 99)
        draft.setText(full, at: 1)
        check(49155, valid: false)
        draft.setText("  a  ", at: 99)
        XCTAssertEqual(draft.resources[99].text, "  a  ")
        check(49157, valid: true)
        XCTAssertTrue(draft.dirty)
        draft.setText("", at: 99)
        draft.setText(full, at: 0)
        check(65536, valid: true)
        XCTAssertFalse(draft.dirty)
        XCTAssertEqual(draft.resources, market.resources)

        var canonical = market.unbound
        canonical.resources[0].text = "é"
        var decomposed = PersonalBotMarketInfo.GrantDraft(canonical)
        decomposed.setText("e\u{301}", at: 0)
        XCTAssertTrue(decomposed.dirty)
        XCTAssertEqual(decomposed.totalBytes, 3)
        decomposed.setText("é", at: 0)
        XCTAssertFalse(decomposed.dirty)
        XCTAssertEqual(decomposed.totalBytes, 2)

        var corrupt = market.unbound
        corrupt.resources[0].text = " "
        XCTAssertNotNil(corrupt.validationError())
        var blank = PersonalBotMarketInfo.GrantDraft(corrupt)
        XCTAssertEqual(blank.validationError, corrupt.validationError())
        blank.setText("", at: 0)
        XCTAssertNil(blank.validationError)
        corrupt.resources[1] = corrupt.resources[0]
        var duplicate = PersonalBotMarketInfo.GrantDraft(corrupt)
        duplicate.setText("fixed", at: 0)
        duplicate.setText("fixed", at: 1)
        XCTAssertNotNil(duplicate.validationError)
        XCTAssertEqual(duplicate.validationError, corrupt.validationError())
    }

    func testPersonalBotSkillNamesDistinguishDefaultFromNoSkills() throws {
        let form = PersonalBotProfile()
        let encoded = try JSONEncoder().encode(form)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertNil(json["skillNames"])
        XCTAssertNil(try JSONDecoder().decode(PersonalBotProfile.self, from: encoded).skillNames)
        json["skillNames"] = NSNull()
        let invalid = try JSONSerialization.data(withJSONObject: json)
        XCTAssertThrowsError(try JSONDecoder().decode(PersonalBotProfile.self, from: invalid))
        for names in [[], ["vendor:hello"], [String(repeating: "🌙", count: 128)], (0..<128).map(String.init)] {
            let chosen = PersonalBotProfile(skillNames: names)
            XCTAssertNil(chosen.validationError(name: "Writer"))
            let data = try JSONEncoder().encode(chosen)
            XCTAssertEqual(try JSONDecoder().decode(PersonalBotProfile.self, from: data).skillNames, names)
        }
        for invalid in [[""], [" leading"], ["trailing "], ["line\nfeed"], ["a\u{007f}"], ["a\0b"], ["a　b"],
                        ["a", "a"], [String(repeating: "🌙", count: 129)], (0...128).map(String.init)] {
            XCTAssertNotNil(PersonalBotProfile(skillNames: invalid).validationError(name: "Writer"))
        }
    }

    @MainActor
    func testBotRequestIsOnlyProposedFromAClosedAssistantFence() throws {
        let value = "write\nNotes\nRevise the summary"
        let proposal = try XCTUnwrap(BotSuggestion.parse(value))
        let open = "```lingxi-request\n" + value
        let closed = open + "\n```"
        let fallback = [MDBlock.code(value, lang: "lingxi-request")]
        XCTAssertEqual(AIText.parseBlocks(closed), fallback)
        XCTAssertEqual(AIText.parseBlocks(open, botProposals: true), fallback)
        XCTAssertEqual(AIText.parseBlocks(closed, botProposals: true), [.botRequest(proposal, source: value)])
        XCTAssertEqual(AIText.parseBlocks(closed.replacingOccurrences(of: "Notes", with: "/path"), botProposals: true),
                       [.code("write\n/path\nRevise the summary", lang: "lingxi-request")])
    }

    func testPersonalBotProposalRequiresOptInAndAClosedFence() throws {
        let json = #"{"schemaVersion":1,"name":"  Writer ","description":" Edit prose  ","persona":" Keep the voice.\n"}"#
        let proposal = try XCTUnwrap(PersonalBotProposal.parse(json))
        XCTAssertEqual(proposal.name, "Writer")
        XCTAssertEqual(proposal.profile, PersonalBotProfile(description: "Edit prose", persona: " Keep the voice.\n"))
        let open = "```lingxi-bot\n" + json
        let closed = open + "\n```"
        let fallback = [MDBlock.code(json, lang: "lingxi-bot")]
        XCTAssertEqual(AIText.parseBlocks(closed), fallback)
        XCTAssertEqual(AIText.parseBlocks(open, botProposals: true), fallback)
        XCTAssertEqual(AIText.parseBlocks(closed, botProposals: true), [.botProposal(proposal, source: json)])
        XCTAssertEqual(AIText.parseBlocks("```json\n" + json + "\n```", botProposals: true), [.code(json, lang: "json")])
        XCTAssertEqual(AIText.parseBlocks("```lingxi-bot\n{}\n```", botProposals: true), [.code("{}", lang: "lingxi-bot")])
    }

    func testPersonalBotProposalRejectsAccessSettingsAndMalformedText() throws {
        let valid: [String: Any] = ["schemaVersion": 1, "name": "Planner", "description": "Travel", "persona": "Help"]
        func parse(_ changes: [String: Any]) throws -> PersonalBotProposal? {
            let value = valid.merging(changes) { _, new in new }
            return PersonalBotProposal.parse(String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self))
        }
        for key in ["permissionMode", "workspaces", "model", "memory", "skillNames", "market", "remote", "acceptFrom", "other"] {
            XCTAssertNil(try parse([key: "untrusted"]))
        }
        for version: Any in [true, 2, "1", 1.5] { XCTAssertNil(try parse(["schemaVersion": version])) }
        XCTAssertNil(try parse(["name": "bad\nname"]))
        XCTAssertNil(try parse(["name": String(repeating: "🌙", count: 41)]))
        XCTAssertNil(try parse(["description": String(repeating: "a", count: 501)]))
        XCTAssertNil(try parse(["description": NSNull()]))
        XCTAssertNil(try parse(["persona": "  \n "]))
        XCTAssertNil(try parse(["persona": "bad\0text"]))
        XCTAssertNil(try parse(["persona": String(repeating: "中", count: 65536 / 3 + 1)]))
        XCTAssertNotNil(try parse(["persona": String(repeating: "a", count: 65536)]))
        let source = #"{"schemaVersion":1,"name":"A","description":"","persona":"B"}"#
        for invalid in ["null", "[]", "{}", source + source, source.dropLast() + ",}", source + String(repeating: " ", count: 100_000)] {
            XCTAssertNil(PersonalBotProposal.parse(invalid))
        }
    }

    @MainActor
    func testPersonalBotListUsesRecentActivityAndOnlySearchesVisibleOwnedHistory() throws {
        func session(_ title: String, _ at: Double, count: Int = 1, archived: Bool = false) -> ProjectSessionSummary {
            let id = UUID().uuidString.lowercased()
            return ProjectSessionSummary(sessionId: id, title: title, messageCount: count,
                                         relativeTime: "", updatedAt: Date(timeIntervalSince1970: at),
                                         isArchived: archived, transcriptPath: "/transcripts/\(id).jsonl")
        }
        func project(_ name: String, created: Double, sessions: [ProjectSessionSummary], bot: Bool = true) -> ProjectSnapshot {
            let id = UUID().uuidString.lowercased()
            let date = Date(timeIntervalSince1970: created)
            let path = "/projects/\(id)/workspace"
            var record = ProjectRecord(id: id, name: name, storageKind: .internal, createdAt: date,
                                       updatedAt: date, directory: path)
            if bot { record.personalBot = PersonalBotProfile(description: "Travel", persona: "Private persona") }
            let workspace = ProjectWorkspace(projectId: id, hostURL: URL(fileURLWithPath: path), guestPath: path)
            return ProjectSnapshot(record: record, workspace: workspace, sessions: sessions)
        }
        let shared = session("Conflicting", 500)
        var broken = session("Missing transcript", 600)
        broken.transcriptPath = "relative.jsonl"
        var chat = session("First", 2)
        chat.mode = .chat
        let planner = project("Planner", created: 1, sessions: [
            session("Archived", 400, archived: true), session("New Conversation", 300, count: 0),
            shared, broken, chat, session("Itinerary", 4)
        ])
        let projects = [project("Ordinary", created: 9, sessions: [], bot: false),
                        project("Old", created: 3, sessions: []), planner, project("New", created: 5, sessions: [])]
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let repository = ProjectRepository(projectsRoot: root)
        let store = ProjectStore(repository: repository, synchronizer: ProjectWorkspaceSynchronizer(repository: repository))
        store.projects = projects
        store.globalSessions = [shared]
        var claimReads = 0
        var evidenceReads = 0
        store.sessionScopeClaims = { claimReads += 1; return [:] }
        store.additionalSessionEvidence = { evidenceReads += 1; return [:] }
        let directory = PersonalBotDirectorySnapshot(store: store)
        let rows = directory.rows
        XCTAssertTrue(directory.ready)
        XCTAssertEqual(rows.map(\.project.record.name), ["New", "Planner", "Old"])
        XCTAssertEqual(rows.first { $0.id == planner.id }?.chats.map(\.title), ["Itinerary", "First"])
        XCTAssertEqual(directory.matching("  itinerary  ").map(\.id), [planner.id])
        XCTAssertEqual(directory.matching("Plan").map(\.id), [planner.id])
        XCTAssertEqual(directory.matching("travel").map(\.id), rows.map(\.id))
        XCTAssertEqual(directory.matching(" \n ").map(\.id), rows.map(\.id))
        for term in ["Archived", "Conflicting", "New Conversation", "Private persona", "Missing transcript"] {
            XCTAssertTrue(directory.matching(term).isEmpty)
        }
        XCTAssertEqual(claimReads, 1)
        XCTAssertEqual(evidenceReads, 1)

        store.globalSessions.append(chat)
        let conflicted = PersonalBotDirectorySnapshot(store: store)
        XCTAssertTrue(conflicted.matching("First").isEmpty)
        XCTAssertEqual(conflicted.matching("Itinerary").map(\.id), [planner.id])
        XCTAssertEqual(claimReads, 2)
        XCTAssertEqual(evidenceReads, 2)
        store.sessionScopeClaims = { nil }
        let unavailable = PersonalBotDirectorySnapshot(store: store)
        XCTAssertFalse(unavailable.ready)
        XCTAssertTrue(unavailable.matching("").isEmpty)
    }

    func testBotSearchLooksBeyondFirstFiveAndPreservesExpansion() {
        let chats = (1...7).map { BotsChat(id: "c\($0)", title: $0 == 7 ? "Weekly REVIEW" : "Chat \($0)") }
        let bots = [BotsItem(id: "b", name: "Planner", chats: chats), BotsItem(id: "x")]
        let hit = BotsLogic.searched(bots, query: "  review ", untitled: "Untitled") { $0 == "b" }
        XCTAssertEqual(hit.map(\.id), ["b"])
        XCTAssertEqual(hit.first?.chats?.map(\.id), ["c7"])
        let byName = BotsLogic.searched(bots, query: "Plan", untitled: "Untitled") { $0 == "b" }
        XCTAssertEqual(byName.first?.chats?.count, 7)
        XCTAssertTrue(BotsLogic.searched(bots, query: "review", untitled: "Untitled") { _ in false }.isEmpty)
        XCTAssertEqual(BotsLogic.searched(bots, query: "  ", untitled: "Untitled") { _ in false }, bots)
    }
    func testChatWindowsMatchSharedVectors() throws {
        for row in try MobileVectors.rows("mobile", "chatWindow") {
            let actual = BotsLogic.chatWindow(total: row["total"] as! Int, expanded: row["expanded"] as! Bool)
            let expected = row["expect"] as! [String: Any]
            XCTAssertEqual(actual.shown, expected["shown"] as? Int)
            XCTAssertEqual(actual.hidden, expected["hidden"] as? Int)
            XCTAssertEqual(actual.showMore, expected["showMore"] as? Bool)
            XCTAssertEqual(actual.showLess, expected["showLess"] as? Bool)
        }
    }

    func testBotAndHostSortingMatchSharedVectors() throws {
        let bots = try MobileVectors.section("mobile", "sortBots") as! [String: Any]
        let items = (bots["input"] as! [[String: Any]]).map {
            BotsItem(id: $0["botId"] as! String, name: $0["name"] as! String,
                     lastActivityAtMs: ($0["lastActivityAtMs"] as? NSNumber)?.uint64Value)
        }
        XCTAssertEqual(BotsLogic.sortBots(items).map(\.id), bots["expect"] as? [String])
        let hosts = try MobileVectors.section("mobile", "sortHosts") as! [String: Any]
        let sorted = BotsLogic.sortHosts((hosts["input"] as! [[String: Any]]).map(host), connectedHostID: hosts["connected"] as? String)
        XCTAssertEqual(sorted.map(\.id), hosts["expect"] as? [String])
    }

    func testEveryHostBodyMatchesTheSharedStateTable() throws {
        let rows = try MobileVectors.rows("mobile", "hostBody")
        XCTAssertEqual(rows.count, 13)
        for row in rows {
            let input = row["input"] as! [String: Any], expected = row["expect"] as! [String: Any]
            let live: BotsLogic.Live
            if let count = input["live"] as? Int { live = .bots(count) }
            else { live = input["live"] as? String == "unavailable" ? .unavailable : .unknown }
            let actual = BotsLogic.hostBody(connected: input["connected"] as! Bool, online: input["online"] as! Bool,
                paired: input["paired"] as! Bool, live: live, snapshotBots: input["snapshot"] as? Int)
            XCTAssertEqual(actual.kind.rawValue, expected["kind"] as? String, row["name"] as! String)
            XCTAssertEqual(actual.source.rawValue, expected["source"] as? String)
            XCTAssertEqual(actual.dimmed, expected["dimmed"] as? Bool)
            XCTAssertEqual(actual.actionable, expected["actionable"] as? Bool)
            XCTAssertEqual(actual.notes.map(\.rawValue), expected["notes"] as? [String])
        }
    }

    func testAutoConnectOnlyUsesLastPairedOnlineComputer() throws {
        for row in try MobileVectors.rows("mobile", "autoConnectTarget") {
            let input = row["input"] as! [String: Any]
            let target = BotsLogic.autoConnectTarget(signedIn: input["signedIn"] as! Bool,
                connectedHostID: input["connectedHostId"] as? String, lastHostID: input["lastHostId"] as? String,
                hosts: (input["hosts"] as! [[String: Any]]).map(host))
            XCTAssertEqual(target, row["expect"] as? String, row["name"] as! String)
        }
    }

    func testSnapshotUpdatesMatchSharedVectorsAndKeepHostChatOrder() throws {
        for row in try MobileVectors.rows("mobile", "snapshot", "applyBots") {
            let actual = BotsLogic.applyBots(prior: snapshot(row["prior"]), uid: "u", hostID: row["hostId"] as! String,
                bots: (row["live"] as! [String]).map { BotsItem(id: $0) }, nowMs: (row["now"] as! NSNumber).uint64Value)
            if let expected = snapshot(row["expect"]) { assertShape(actual, expected) }
            else {
                XCTAssertEqual(actual.bots.count, row["expectCount"] as? Int)
                XCTAssertEqual(actual.bots.first?.id, "b1"); XCTAssertEqual(actual.bots.last?.id, "b100")
                XCTAssertTrue(actual.bots.allSatisfy { $0.chats == nil })
            }
        }
        for row in try MobileVectors.rows("mobile", "snapshot", "applyChats") {
            let actual = BotsLogic.applyChats(prior: snapshot(row["prior"]), botID: row["botId"] as! String,
                chats: (row["chats"] as! [String]).map { BotsChat(id: $0) }, nowMs: (row["now"] as! NSNumber).uint64Value)
            if let expected = snapshot(row["expect"]) { assertShape(try XCTUnwrap(actual), expected) }
            else if let count = row["expectCount"] as? Int {
                let chats = try XCTUnwrap(actual?.bots.first { $0.id == row["botId"] as? String }?.chats)
                XCTAssertEqual(chats.count, count)
                XCTAssertEqual([chats.first!.id, chats.last!.id], row["expectFirstLast"] as? [String])
            } else { XCTAssertNil(actual) }
        }
    }

    func testEvictionKeepsTwentyNewestComputers() throws {
        let row = try MobileVectors.section("mobile", "snapshot", "evictHosts") as! [String: Any]
        let snapshots = (row["savedAtMs"] as! [String: NSNumber]).map {
            BotsSnapshot(uid: "u", hostID: $0.key, savedAtMs: $0.value.uint64Value, bots: [])
        }
        XCTAssertEqual(BotsLogic.evictHosts(snapshots).map(\.hostID), row["expect"] as? [String])
    }

    func testAccountAndHostMismatchNeverReusesChats() {
        let prior = BotsSnapshot(uid: "another", hostID: "h", savedAtMs: 1, bots: [BotsItem(id: "b", chats: [BotsChat(id: "secret")])])
        let next = BotsLogic.applyBots(prior: prior, uid: "u", hostID: "h", bots: [BotsItem(id: "b")], nowMs: 2)
        XCTAssertNil(next.bots.first?.chats)
    }

    func testRoutesPersistAndSessionBackReturnsToTree() throws {
        let route = RemoteRoute.stack(host: "h", session: "s", title: "Chat")
        XCTAssertEqual(route, [.session(host: "h", session: "s", title: "Chat")])
        XCTAssertEqual(try JSONDecoder().decode([RemoteRoute].self, from: JSONEncoder().encode(route)), route)
        XCTAssertThrowsError(try JSONDecoder().decode([RemoteRoute].self, from: Data("[{\"bot\":{\"host\":\"h\",\"bot\":\"b\"}}]".utf8)))
    }

    private func host(_ value: [String: Any]) -> BotsLogic.Host {
        BotsLogic.Host(id: value["hostId"] as! String, name: value["name"] as? String ?? "",
            online: value["online"] as? Bool ?? false, paired: value["paired"] as? Bool ?? true,
            lastSeenMs: (value["lastSeenMs"] as? NSNumber)?.uint64Value ?? 0)
    }
    private func snapshot(_ value: Any?) -> BotsSnapshot? {
        guard let value = value as? [String: Any] else { return nil }
        return BotsSnapshot(uid: "u", hostID: value["hostId"] as! String, savedAtMs: (value["savedAtMs"] as! NSNumber).uint64Value,
            bots: (value["bots"] as! [[String: Any]]).map {
                BotsItem(id: $0["botId"] as! String, chats: ($0["chats"] as? [String])?.map { BotsChat(id: $0) })
            })
    }
    private func assertShape(_ actual: BotsSnapshot, _ expected: BotsSnapshot, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(actual.hostID, expected.hostID, file: file, line: line)
        XCTAssertEqual(actual.savedAtMs, expected.savedAtMs, file: file, line: line)
        XCTAssertEqual(actual.bots.map(\.id), expected.bots.map(\.id), file: file, line: line)
        XCTAssertEqual(actual.bots.map { $0.chats?.map(\.id) }, expected.bots.map { $0.chats?.map(\.id) }, file: file, line: line)
    }
}
