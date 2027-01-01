import Foundation
import XCTest
@testable import LingxiCode

final class PersonalBotTeamPublicationTests: XCTestCase {
    private let member = TeamMemberRef(uid: "reader", generation: 4)
    private func draft() -> PersonalBotTeamDraft {
        var draft = PersonalBotTeamDraft(role: "Team writing role")
        draft.members = [member]
        draft.acceptDelegation = "listed"
        draft.acceptFrom = ["inbound_1"]
        draft.delegateTo = ["outbound_1"]
        return draft
    }

    private func publication(_ draft: PersonalBotTeamDraft, expected: Int = 0,
                             prior: TeamBotCard? = nil, model: String = "provider/model",
                             market: PersonalBotMarketInfo? = nil, previous: [TeamBotDocument] = []) throws -> PersonalBotTeamPublication {
        try PersonalBotTeamPublication(uid: "owner", teamID: "team_0001", generation: 3,
            projectID: "project_01", name: "Editor", description: "Edits prose", model: model, profileRevision: 4,
            hostID: "ios_host_01", hostSession: "v2_123456789_host", sharedBotID: "sharedbot_01",
            expectedRevision: expected, prior: prior, draft: draft, roster: [member],
            peers: ["inbound_1", "outbound_1", "sharedbot_01"], consentDigest: "private-consent", consentEpoch: "epoch", market: market, previousDocuments: previous)
    }

    func testTeamSpeechOnlyUsesOnDeviceRoutesAndAnnouncedInputKinds() {
        let speech = BotVoice(reply: "voice", source: "system")
        XCTAssertTrue(speech.acceptsTeamInput("text"))
        XCTAssertFalse(speech.acceptsTeamInput(nil))
        XCTAssertFalse(speech.acceptsTeamInput("audio_file"))
        XCTAssertFalse(BotVoice(reply: "voice", source: "provider", profile: "cloud").acceptsTeamInput("text"))
        XCTAssertFalse(BotVoice(reply: "text", source: "system").acceptsTeamInput("voice_message"))
        XCTAssertFalse(BotVoice().acceptsTeamInput("voice_message"))
        let follow = BotVoice(reply: "follow", source: "offline")
        XCTAssertTrue(follow.acceptsTeamInput("voice_message"))
        XCTAssertFalse(follow.acceptsTeamInput("text"))
    }

    func testTeamSpeechAndDecisionReferencesRemainPrivate() throws {
        var value = draft()
        let route = BotDecisionRoute(provider: "jev", model: "private-model", id: UUID().uuidString.lowercased())
        value.autoReply = BotReplyPolicy(decision: route)
        value.replyVoice = BotVoice(reply: "voice", source: "system", voice: "private-voice", rate: 1)
        let published = try publication(value)
        let wire = String(decoding: try JSONSerialization.data(withJSONObject: published.payload), as: UTF8.self)
        XCTAssertFalse(wire.contains("private-model"))
        XCTAssertFalse(wire.contains("private-voice"))
        XCTAssertFalse(wire.contains(route.id))
        let binding = try JSONDecoder().decode(PersonalBotTeamBinding.self, from: JSONEncoder().encode(published.binding))
        XCTAssertEqual(binding.autoReply?.decision, route)
        XCTAssertEqual(binding.replyVoice, value.replyVoice)
        let preference = try XCTUnwrap(binding.voicePreference)
        XCTAssertEqual(preference["mode"], "voice")
        let preset = try XCTUnwrap(preference["preset"])
        XCTAssertEqual(preset.count, 64)
        let job = BotVoiceJob(taskId: "task", deploymentId: binding.deploymentID, preset: preset)
        XCTAssertTrue(job.matches(binding))
        XCTAssertFalse(BotVoiceJob(taskId: "task", deploymentId: "stale", preset: preset).matches(binding))
        var changed = binding
        changed.replyVoice?.voice = "other"
        XCTAssertFalse(job.matches(changed))
        XCTAssertTrue(BotVoiceReceipt(taskId: "task", text: "approved", version: preset, remainingMs: 60000).valid(for: job))
        XCTAssertFalse(BotVoiceReceipt(taskId: "task", text: "approved", version: preset, remainingMs: 0).valid(for: job))
        XCTAssertFalse(BotVoiceReceipt(taskId: "task", text: "approved", version: "invalid", remainingMs: 90).valid(for: job))
        value.replyVoice?.reply = "text"
        XCTAssertThrowsError(try publication(value))
        value.replyVoice = nil
        value.autoReply?.decision = .init(provider: "other", model: "bad", id: route.id)
        XCTAssertThrowsError(try publication(value))
    }

    func testAutomaticReplyOnlyPublishesTheCap() throws {
        var value = draft()
        let policy = BotReplyPolicy(daily: "7", keywords: "confidential", policy: "private direction", approval: "always")
        value.autoReply = policy
        let result = try publication(value)
        XCTAssertEqual(result.payload["autoReply"] as? [String: Int], ["daily": 7])
        let wire = String(decoding: try JSONSerialization.data(withJSONObject: result.payload), as: UTF8.self)
        XCTAssertFalse(wire.contains("confidential"))
        XCTAssertFalse(wire.contains("private direction"))
        let local = try JSONDecoder().decode(PersonalBotTeamBinding.self, from: JSONEncoder().encode(result.binding))
        XCTAssertEqual(local.autoReply, policy)
        value.autoReply?.daily = "0"
        XCTAssertThrowsError(try publication(value))
    }

    private func card(_ binding: PersonalBotTeamBinding, revision: Int = 1,
                      state: String = "published", owner: String = "owner",
                      policy: String = #"{"mode":"all"}"#) throws -> TeamBotCard {
        let json = """
        {"sharedBotId":"sharedbot_01","name":"Editor","description":"Edits prose","instanceId":"project_01",
         "maintainer":{"uid":"\(owner)","generation":3},"revision":\(revision),"state":"\(state)",
         "permitted":true,"ready":true,"onlineUntil":0,"usePolicy":\(policy),"quotas":{"team":100,"member":20,"bot":100},
         "persona":{"resourceId":"\(binding.resourceID)","revision":1,"digest":"\(binding.roleDigest)"},
         "acceptDelegation":"listed","acceptFrom":["inbound_1"],"delegateTo":["outbound_1"],"delegation":{"daily":9}}
        """
        return try JSONDecoder().decode(TeamBotCard.self, from: Data(json.utf8))
    }

    private func pairPublication(_ draft: PersonalBotTeamDraft, teamID: String = "f_current",
                                 friend: String? = "reader", duplicateOwner: Bool = false) throws -> PersonalBotTeamPublication {
        let owner = TeamMemberRef(uid: "owner", generation: 4)
        return try PersonalBotTeamPublication(uid: owner.uid, teamID: teamID, generation: 4, projectID: "project_01",
            name: "Editor", description: "Public", model: "provider/model", profileRevision: 4, hostID: "ios_host_01",
            hostSession: "v2_123456789_host", sharedBotID: "sharedbot_01", expectedRevision: 0, prior: nil, draft: draft,
            roster: [owner, duplicateOwner ? owner : member], peers: ["other_bot"], consentDigest: "private-consent",
            consentEpoch: "epoch", market: nil, friendUID: friend)
    }

    func testFriendPublicationUsesOnlyTheCurrentPairAndDisablesDelegation() throws {
        var pair = PersonalBotTeamDraft(role: "Only for this friend", friend: true)
        pair.examples = [" Edit my draft ", "", " Review "]
        let value = try pairPublication(pair)
        XCTAssertEqual(value.binding.friendUID, "reader")
        XCTAssertEqual(value.payload["examples"] as? [String], ["Edit my draft", "Review"])
        XCTAssertEqual(value.payload["usePolicy"] as? [String: String], ["mode": "all"])
        let deployment = try XCTUnwrap(value.payload["deployment"] as? [String: Any])
        XCTAssertEqual(deployment["capabilities"] as? [String: Bool],
                       ["delegation": false, "durableWait": false, "writeOperations": false])
        let encoded = String(decoding: try JSONSerialization.data(withJSONObject: value.payload), as: UTF8.self)
        for text in ["reader", "Only for this friend", "delegateTo", "acceptFrom", "autoReply"] {
            XCTAssertFalse(encoded.contains(text))
        }
        XCTAssertThrowsError(try pairPublication(pair, teamID: "ordinary"))
        XCTAssertThrowsError(try pairPublication(pair, friend: nil))
        XCTAssertThrowsError(try pairPublication(pair, friend: "replacement"))
        XCTAssertThrowsError(try pairPublication(pair, duplicateOwner: true))
        XCTAssertThrowsError(try PersonalBotTeamMutation(stopping: value.binding, revision: 1, revoke: true))
        XCTAssertNoThrow(try PersonalBotTeamMutation(stopping: value.binding, revision: 1, revoke: false))
        pair.acceptDelegation = "team_bots"
        XCTAssertThrowsError(try pairPublication(pair))
        pair.acceptDelegation = "none"
        pair.delegateTo = ["other_bot"]
        XCTAssertThrowsError(try pairPublication(pair))
        pair.delegateTo = []
        pair.everyone = false
        pair.members = [member]
        XCTAssertThrowsError(try pairPublication(pair))
    }

    func testFriendHostNeverFallsBackToATeamOrADifferentFriendship() throws {
        let grant = try pairPublication(.init(role: "Edit", friend: true)).binding
        let decoded = try JSONDecoder().decode(PersonalBotTeamBinding.self, from: JSONEncoder().encode(grant))
        let friend = PersonalBotFriend(uid: member.uid, generation: member.generation)
        XCTAssertEqual(decoded.membership(teamGeneration: nil, friends: [grant.teamID: friend]), 4)
        XCTAssertNil(decoded.membership(teamGeneration: 4, friends: [:]))
        XCTAssertNil(decoded.membership(teamGeneration: nil, friends: ["f_new": friend]))
        XCTAssertNil(decoded.membership(teamGeneration: nil, friends: [grant.teamID: .init(uid: "different", generation: 4)]))
        XCTAssertNil(decoded.membership(teamGeneration: nil, friends: [grant.teamID: .init(uid: member.uid, generation: 5)]))
        XCTAssertTrue(decoded.allowsRequest(member, conversation: "bot_dm", delegated: false))
        XCTAssertTrue(decoded.allowsRequest(.init(uid: "owner", generation: 4), conversation: "bot_dm", delegated: false))
        XCTAssertFalse(decoded.allowsRequest(.init(uid: "different", generation: 4), conversation: "bot_dm", delegated: false))
        XCTAssertFalse(decoded.allowsRequest(.init(uid: member.uid, generation: 5), conversation: "bot_dm", delegated: false))
        XCTAssertFalse(decoded.allowsRequest(member, conversation: "bot_dm", delegated: true))
        XCTAssertFalse(decoded.allowsRequest(member, conversation: "dm", delegated: false))
    }

    func testEndingFriendshipRetiresBackgroundHostAndDelayedPublicationsOnlyForThatPair() throws {
        var pair = try pairPublication(.init(role: "Edit", friend: true)).binding
        pair.enabled = true
        pair.pending = false
        pair.backgroundEnabled = true
        let team = try confirmed()
        var directory = PersonalBotTeamDirectory(hostID: team.hostID, entries: [pair, team])
        let stop = try PersonalBotTeamMutation(stopping: pair, revision: pair.revision, revoke: false)
        try directory.stage(stop, replacing: pair)
        let friend = PersonalBotFriend(uid: member.uid, generation: member.generation)
        XCTAssertTrue(directory.removeEndedFriendships(uid: "other", friends: [:]).isEmpty)
        XCTAssertTrue(directory.removeEndedFriendships(uid: pair.uid, friends: [pair.teamID: friend]).isEmpty)
        XCTAssertEqual(directory.removeEndedFriendships(uid: pair.uid, friends: ["f_new": friend]), [pair])
        XCTAssertEqual(directory.entries, [team])
        XCTAssertNil(directory.pendingChange(for: pair))
        let receipt = PersonalBotTeamReceipt(sharedBotId: pair.sharedBotID, revision: 2, grantIds: nil)
        XCTAssertThrowsError(try directory.resolve(stop, receipt: receipt))
        let late = try PersonalBotTeamMutation(publishing: pairPublication(.init(role: "Delayed", friend: true)))
        try directory.stage(late, replacing: nil)
        XCTAssertTrue(directory.removeEndedFriendships(uid: pair.uid, friends: [:]).isEmpty)
        XCTAssertNil(directory.pendingChange(for: pair))
        XCTAssertThrowsError(try directory.resolve(late, receipt: .init(sharedBotId: late.binding.sharedBotID,
            revision: 1, grantIds: late.binding.grantIDs)))
    }

    func testSharedExamplesRoundTripWithoutTruncatingMultibyteText() throws {
        var incoming = try card(publication(draft()).binding)
        let exact = String(repeating: "文", count: 666) + "AB"
        incoming.examples = ["  First  ", exact]
        var fields = PersonalBotTeamDraft(card: incoming, role: "Edit")
        XCTAssertEqual(fields.examples, ["  First  ", exact, ""])
        XCTAssertEqual(try publication(fields, expected: 1, prior: incoming).payload["examples"] as? [String], ["First", exact])
        fields.examples = ["1", "2", "3", "4"]
        XCTAssertThrowsError(try publication(fields))
        for bad in ["bad\0input", exact + "!"] {
            fields.examples = [bad]
            XCTAssertThrowsError(try publication(fields))
        }
        let pair = PersonalBotTeamDraft(card: incoming, role: "Edit", friend: true)
        XCTAssertTrue(pair.everyone)
        XCTAssertEqual(pair.acceptDelegation, "none")
        XCTAssertTrue(pair.delegateTo.isEmpty)
        XCTAssertEqual(pair.publicExamples, ["First", exact])
    }

    func testPublicationSendsOnlyRoleDigestAndNoDesktopCapabilities() throws {
        let value = try publication(draft())
        let body = value.payload
        let encoded = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
        for privateText in ["Team writing role", "provider", "private-consent", "computer", "scope", "memory", "skillNames", "workspaces"] {
            XCTAssertFalse(encoded.contains(privateText))
        }
        let deployment = try XCTUnwrap(body["deployment"] as? [String: Any])
        XCTAssertEqual(deployment["hostId"] as? String, "ios_host_01")
        XCTAssertEqual(deployment["instanceId"] as? String, "project_01")
        XCTAssertEqual(deployment["capabilities"] as? [String: Bool],
                       ["durableWait": true, "writeOperations": false, "delegation": true])
        XCTAssertEqual(value.binding.durableWait, true)
        XCTAssertFalse(encoded.contains("backgroundEnabled"))
        XCTAssertEqual(body["acceptFrom"] as? [String], ["inbound_1"])
        XCTAssertEqual(body["delegateTo"] as? [String], ["outbound_1"])
        XCTAssertEqual(body["delegation"] as? [String: Int], ["daily": 10])
        let inputs = try XCTUnwrap(body["inputs"] as? [[String: Any]])
        XCTAssertEqual(inputs.count, 1)
        XCTAssertEqual(inputs.first?["kind"] as? String, "persona")
        // Digests independently generated by the server's JSON.stringify + SHA-256 rules.
        XCTAssertEqual(inputs.first?["resourceId"] as? String, "054bf308d0b1caaf16f72c6d2077fd8e8768e76fd4b59f3027a2aaa8d7b03974")
        XCTAssertEqual(inputs.first?["digest"] as? String, "8e7f3d77abd675f391c16267ab660c6f7741ffb073532153a4c3bd740c2ef8da")
        XCTAssertEqual(value.binding.grantIDs, ["60c3cc73717a9d36d07df3d116bc725bed54977854b26ac9b854c0a1606ee018"])
        var open = draft()
        open.everyone = true
        open.acceptDelegation = "team_bots"
        open.delegateTo = []
        let broad = try publication(open).payload
        XCTAssertNil(broad["acceptFrom"])
        XCTAssertNil(broad["delegateTo"])
        XCTAssertNil(broad["delegation"])
        XCTAssertEqual(broad["usePolicy"] as? [String: String], ["mode": "all"])
    }

    func testBackgroundGrantIsLocalToOneConfirmedDeploymentAndNotInheritedOnRepublish() throws {
        var binding = try publication(draft()).binding
        binding.enabled = true
        binding.pending = false
        XCTAssertFalse(binding.hostsInBackground)
        binding.backgroundEnabled = true
        let encoded = try JSONEncoder().encode(binding)
        XCTAssertTrue(try JSONDecoder().decode(PersonalBotTeamBinding.self, from: encoded).hostsInBackground)
        let replacement = try publication(draft(), expected: 1, prior: card(binding))
        XCTAssertNil(replacement.binding.backgroundEnabled)
        binding.enabled = false
        XCTAssertFalse(binding.hostsInBackground)
        binding.enabled = true
        binding.pending = true
        XCTAssertFalse(binding.hostsInBackground)

        var legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        legacy.removeValue(forKey: "durableWait")
        legacy.removeValue(forKey: "backgroundEnabled")
        let old = try JSONDecoder().decode(PersonalBotTeamBinding.self, from: JSONSerialization.data(withJSONObject: legacy))
        XCTAssertNil(old.durableWait)
        XCTAssertFalse(old.hostsInBackground)
    }

    func testRepublishKeepsPersonaIdentityAndRequiresCurrentOwnerAndRevision() throws {
        let value = try publication(draft())
        let prior = try card(value.binding)
        XCTAssertEqual(PersonalBotTeamDraft(card: prior).delegationDaily, "9")
        let same = try publication(draft(), expected: 1, prior: prior)
        XCTAssertEqual(same.binding.documentRevision, 1)
        XCTAssertEqual(same.binding.revision, 2)
        XCTAssertNotEqual(same.binding.deploymentID, value.binding.deploymentID)
        XCTAssertNotEqual(same.binding.grantIDs, value.binding.grantIDs)
        var edited = draft()
        edited.role = "New role"
        let changed = try publication(edited, expected: 1, prior: prior)
        XCTAssertEqual(changed.binding.documentRevision, 2)
        XCTAssertEqual(changed.binding.resourceID, value.binding.resourceID)
        XCTAssertThrowsError(try publication(edited, expected: 2, prior: prior))
        XCTAssertThrowsError(try publication(edited, expected: 1, prior: card(value.binding, owner: "another")))
        XCTAssertThrowsError(try publication(edited, expected: 1))
    }

    func testListedAudienceRestoresExactMembersFromCard() throws {
        let binding = try publication(draft()).binding
        let prior = try card(binding, policy: #"{"mode":"listed","members":[{"uid":"reader","generation":4}]}"#)
        var choice = PersonalBotTeamDraft(card: prior, role: "Team role")
        XCTAssertFalse(choice.everyone)
        XCTAssertEqual(choice.selectedMembers, [member])
        XCTAssertNoThrow(try publication(choice, expected: 1, prior: prior))
        choice.members.removeAll()
        XCTAssertTrue(choice.selectedMembers.isEmpty)
        XCTAssertThrowsError(try publication(choice, expected: 1, prior: prior))
    }

    func testAudienceLookupTracksGenerationDuplicatesAndSelectionLimit() {
        let roster = (0..<1_000).map { TeamMemberRef(uid: "reader\($0)", generation: 4) }
        let allowed = Set(roster)
        var choice = PersonalBotTeamDraft(role: "Team role")
        choice.members = Array(roster.prefix(200))
        XCTAssertEqual(allowed.filter(choice.selectedMembers.contains), Set(choice.members))
        XCTAssertTrue(choice.valid(roster: allowed, peers: []))
        choice.setMember(roster[200], selected: true)
        XCTAssertEqual(choice.members, Array(roster.prefix(200)))
        choice.setMember(roster[0], selected: false)
        choice.setMember(roster[200], selected: true)
        XCTAssertEqual(choice.members, Array(roster[1...200]))
        XCTAssertEqual(choice.selectedMembers, Set(choice.members))
        let replacement = TeamMemberRef(uid: roster[42].uid, generation: 5)
        XCTAssertFalse(choice.selectedMembers.contains(replacement))
        choice.setMember(replacement, selected: true)
        XCTAssertFalse(choice.selectedMembers.contains(roster[42]))
        XCTAssertTrue(choice.selectedMembers.contains(replacement))
        XCTAssertFalse(choice.valid(roster: allowed, peers: []))
        XCTAssertTrue(choice.valid(roster: allowed.union([replacement]), peers: []))
        choice.members = [roster[42], replacement]
        XCTAssertFalse(choice.valid(roster: allowed.union([replacement]), peers: []))
        choice.members = [roster[42], roster[42]]
        XCTAssertFalse(choice.valid(roster: allowed, peers: []))
        choice.members = Array(roster.prefix(201))
        XCTAssertFalse(choice.valid(roster: allowed, peers: []))
        choice.members.removeAll { !allowed.contains($0) || $0 == roster[0] }
        XCTAssertEqual(choice.selectedMembers, Set(roster[1...200]))
        XCTAssertTrue(choice.valid(roster: allowed, peers: []))
    }

    func testPublicationDoesNotWidenAnInvalidAudienceOrDelegation() throws {
        for model in ["", "bare", "/model", "provider/", "provider/lo ss"] {
            XCTAssertThrowsError(try publication(draft(), model: model))
        }
        var invalid = draft()
        invalid.members = [TeamMemberRef(uid: "reader", generation: 3)]
        XCTAssertThrowsError(try publication(invalid))
        invalid.members = []
        XCTAssertThrowsError(try publication(invalid))
        invalid = draft()
        invalid.acceptFrom = []
        XCTAssertThrowsError(try publication(invalid))
        invalid = draft()
        invalid.delegateTo = ["sharedbot_01"]
        XCTAssertThrowsError(try publication(invalid))
        invalid.delegateTo = ["missing_bot"]
        XCTAssertThrowsError(try publication(invalid))
        invalid = draft()
        invalid.teamDaily = "10001"
        XCTAssertThrowsError(try publication(invalid))
        invalid = draft()
        invalid.delegationDaily = "0"
        XCTAssertThrowsError(try publication(invalid))
        invalid = draft()
        invalid.role = " \n"
        XCTAssertThrowsError(try publication(invalid))
    }

    func testPublicationReceiptAndAuthorizationCannotCrossAnOwnerEpochOrModel() throws {
        var binding = try publication(draft()).binding
        func permits(_ uid: String = "owner", _ host: String = "ios_host_01", _ generation: Int = 3,
                     _ revision: Int = 4, _ model: String = "provider/model", _ consent: String = "epoch") -> Bool {
            binding.permits(uid: uid, hostID: host, generation: generation, profileRevision: revision,
                            model: model, consentDigest: "private-consent", consentEpoch: consent)
        }
        XCTAssertFalse(permits())
        XCTAssertFalse(PersonalBotTeamReceipt(sharedBotId: binding.sharedBotID, revision: 1, grantIds: ["wrong"]).confirms(binding))
        XCTAssertTrue(PersonalBotTeamReceipt(sharedBotId: binding.sharedBotID, revision: 1, grantIds: binding.grantIDs).confirms(binding))
        binding.enabled = true
        XCTAssertFalse(permits())
        binding.pending = false
        XCTAssertTrue(permits())
        XCTAssertFalse(permits("other"))
        XCTAssertFalse(permits("owner", "not_this_host"))
        XCTAssertFalse(permits("owner", "ios_host_01", 4))
        XCTAssertFalse(permits("owner", "ios_host_01", 3, 5))
        XCTAssertFalse(permits("owner", "ios_host_01", 3, 4, "provider/other"))
        XCTAssertFalse(permits("owner", "ios_host_01", 3, 4, "provider/model", "revoked"))
        XCTAssertTrue(try binding.mayEdit(card(binding, revision: 2, state: "paused")))
        XCTAssertFalse(try binding.mayEdit(card(binding, revision: 2)))
        XCTAssertFalse(try binding.mayEdit(card(binding, owner: "other")))
    }

    private func confirmed() throws -> PersonalBotTeamBinding {
        var binding = try publication(draft()).binding
        binding.pending = false
        binding.enabled = true
        binding.backgroundEnabled = true
        return binding
    }

    func testFailedOrAmbiguousRepublishDoesNotRetireConfirmedWaits() throws {
        let old = try confirmed()
        let candidate = try publication(draft(), expected: 1, prior: card(old))
        let change = try PersonalBotTeamMutation(publishing: candidate)
        var directory = PersonalBotTeamDirectory(hostID: old.hostID, entries: [old])
        try directory.stage(change, replacing: old)
        XCTAssertEqual(directory.entries, [old])
        XCTAssertFalse(directory.stopping(old))
        XCTAssertThrowsError(try directory.stage(change, replacing: old))
        let wrong = PersonalBotTeamReceipt(sharedBotId: old.sharedBotID, revision: 2, grantIds: old.grantIDs)
        XCTAssertThrowsError(try directory.resolve(change, receipt: wrong))
        XCTAssertEqual(directory.entries, [old])
        XCTAssertEqual(directory.pendingChange(for: old), change)
        XCTAssertFalse(try change.canRecover(from: card(old)))
        _ = try directory.resolve(change, receipt: nil)
        XCTAssertEqual(directory.entries, [old])
        XCTAssertNil(directory.pendingChange(for: old))
        XCTAssertThrowsError(try directory.resolve(change, receipt: wrong))
    }

    func testFirstPublicationCannotRunUntilConfirmedAndStaleReceiptsCannotWin() throws {
        let first = try publication(draft())
        let change = try PersonalBotTeamMutation(publishing: first)
        var directory = PersonalBotTeamDirectory(hostID: first.binding.hostID)
        try directory.stage(change, replacing: nil)
        XCTAssertTrue(directory.entries.isEmpty)
        let originalReceipt = PersonalBotTeamReceipt(sharedBotId: first.binding.sharedBotID, revision: 1,
                                                     grantIds: first.binding.grantIDs)
        _ = try directory.resolve(change, receipt: nil)
        let second = try PersonalBotTeamMutation(publishing: publication(draft()))
        try directory.stage(second, replacing: nil)
        XCTAssertThrowsError(try directory.resolve(change, receipt: originalReceipt))
        XCTAssertEqual(directory.pendingChange(for: first.binding), second)
        XCTAssertTrue(directory.entries.isEmpty)
        let retryReceipt = PersonalBotTeamReceipt(sharedBotId: second.binding.sharedBotID, revision: 1,
                                                  grantIds: second.binding.grantIDs)
        let result = try directory.resolve(second, receipt: retryReceipt)
        XCTAssertNil(result.previous)
        XCTAssertEqual(result.next?.deploymentID, second.binding.deploymentID)
        XCTAssertTrue(try XCTUnwrap(result.next).enabled)
    }

    func testRepublishRecoveryUsesOriginalCommandAndRequiresExactReceipt() throws {
        let old = try confirmed()
        let candidate = try publication(draft(), expected: 1, prior: card(old))
        let change = try PersonalBotTeamMutation(publishing: candidate)
        var directory = PersonalBotTeamDirectory(hostID: old.hostID, entries: [old])
        try directory.stage(change, replacing: old)
        let data = try JSONEncoder().encode(directory)
        var restarted = try JSONDecoder().decode(PersonalBotTeamDirectory.self, from: data)
        let saved = try XCTUnwrap(restarted.pendingChange(for: old))
        XCTAssertEqual(change.id, saved.id)
        XCTAssertEqual(try JSONSerialization.data(withJSONObject: saved.payload(), options: .sortedKeys),
                       try JSONSerialization.data(withJSONObject: candidate.payload, options: .sortedKeys))
        XCTAssertTrue(try saved.canRecover(from: card(candidate.binding, revision: 2)))
        XCTAssertFalse(try saved.canRecover(from: card(candidate.binding, revision: 2, owner: "another")))
        XCTAssertFalse(try saved.canRecover(from: card(candidate.binding, revision: 3)))
        let receipt = PersonalBotTeamReceipt(sharedBotId: old.sharedBotID, revision: 2, grantIds: candidate.binding.grantIDs)
        let transition = try restarted.resolve(saved, receipt: receipt)
        XCTAssertEqual(transition.previous, old)
        XCTAssertEqual(transition.next?.deploymentID, candidate.binding.deploymentID)
        XCTAssertEqual(transition.next?.enabled, true)
        XCTAssertEqual(transition.next?.pending, false)
        XCTAssertFalse(try XCTUnwrap(transition.next).hostsInBackground)
        XCTAssertNil(restarted.pendingChange(for: old))
        XCTAssertThrowsError(try restarted.resolve(saved, receipt: receipt))
    }

    func testStopSuspendsAdmissionButRetiresWaitsOnlyAfterAcknowledgement() throws {
        let old = try confirmed()
        for revoke in [false, true] {
            var directory = PersonalBotTeamDirectory(hostID: old.hostID, entries: [old])
            let change = try PersonalBotTeamMutation(stopping: old, revision: 1, revoke: revoke)
            try directory.stage(change, replacing: old)
            XCTAssertTrue(directory.stopping(old))
            XCTAssertEqual(directory.entries, [old])
            _ = try directory.resolve(change, receipt: nil)
            XCTAssertEqual(directory.entries, [old])
            XCTAssertFalse(directory.stopping(old))
            try directory.stage(change, replacing: old)
            let remote: TeamBotCard? = revoke ? nil : try card(old, revision: 2, state: "paused")
            XCTAssertTrue(change.canRecover(from: remote))
            let receipt = PersonalBotTeamReceipt(sharedBotId: old.sharedBotID, revision: 2, grantIds: nil)
            let result = try directory.resolve(change, receipt: receipt)
            XCTAssertEqual(result.previous, old)
            XCTAssertEqual(result.next == nil, revoke)
            XCTAssertTrue(directory.backgroundHosts(uid: old.uid, projectID: old.projectID).isEmpty)
            XCTAssertFalse(directory.stopping(old))
        }
    }

    func testOfflineRevocationIsAccountAndProjectScopedAndSurvivesRejection() throws {
        let old = try confirmed()
        var directory = PersonalBotTeamDirectory(hostID: old.hostID, entries: [old])
        // A directory from before the journal was introduced has no pending key.
        let data = try JSONEncoder().encode(directory)
        let legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertNil(legacy["pending"])
        directory = try JSONDecoder().decode(PersonalBotTeamDirectory.self, from: data)
        XCTAssertTrue(directory.disableBackground(uid: "different", projectID: old.projectID).isEmpty)
        XCTAssertTrue(directory.disableBackground(uid: old.uid, projectID: "different").isEmpty)
        XCTAssertEqual(directory.backgroundHosts(uid: old.uid, projectID: old.projectID), [old])
        let stop = try PersonalBotTeamMutation(stopping: old, revision: 1, revoke: false)
        try directory.stage(stop, replacing: old)
        XCTAssertEqual(directory.disableBackground(uid: old.uid, projectID: old.projectID), [old])
        _ = try directory.resolve(stop, receipt: nil)
        XCTAssertTrue(directory.entries[0].enabled)
        XCTAssertFalse(directory.entries[0].hostsInBackground)
        XCTAssertTrue(directory.disableBackground(uid: old.uid, projectID: old.projectID).isEmpty)
    }

    func testTriageLogRequiresConfirmedPublicationAndExactOwnerAndRevision() throws {
        var binding = try publication(draft()).binding
        XCTAssertFalse(try binding.canReadTriage(card(binding)))
        binding.pending = false
        XCTAssertTrue(try binding.canReadTriage(card(binding)))
        XCTAssertTrue(try binding.canReadTriage(card(binding, revision: 2, state: "paused")))
        XCTAssertFalse(try binding.canReadTriage(card(binding, revision: 2)))
        XCTAssertFalse(try binding.canReadTriage(card(binding, owner: "other")))
    }

    func testTeamReferencesAreIndependentFromPrivateTextAndSkills() throws {
        let market = PersonalBotMarketInfo(listingId: "listing", versionId: "v1", releaseDigest: String(repeating: "a", count: 64),
            version: "1.0.0", license: "MIT", skills: [], resources: [.init(id: "faq", required: true, text: "Private FAQ")],
            examples: [])
        var candidate = draft()
        candidate.documents = TeamBotDocument.editable([], required: PersonalBotTeamPublication.missingTeamResources(market))
        XCTAssertEqual(candidate.documents.first?.text, "")
        XCTAssertThrowsError(try publication(candidate, market: market))
        candidate.documents = [.init(name: "faq", text: "Not bound")]
        XCTAssertThrowsError(try publication(candidate, market: market))
        candidate.documents = [.init(slot: "faq", text: "Approved FAQ"), .init(name: "Style", text: "Be precise", skill: true)]
        let published = try publication(candidate, market: market)
        let wire = String(decoding: try JSONSerialization.data(withJSONObject: published.payload), as: UTF8.self)
        for text in ["Approved FAQ", "Private FAQ", "Style", "Be precise"] { XCTAssertFalse(wire.contains(text)) }
        let data = try JSONEncoder().encode(published.binding)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("Private FAQ"))
        var restored = try JSONDecoder().decode(PersonalBotTeamBinding.self, from: data)
        XCTAssertTrue(restored.covers(market))
        XCTAssertFalse(restored.covers(nil))
        XCTAssertTrue(restored.instructions.contains("Be precise"))
        XCTAssertFalse(restored.instructions.contains("Approved FAQ"))
        XCTAssertEqual(Set(restored.grantIDs).count, 3)
        XCTAssertFalse(PersonalBotTeamReceipt(sharedBotId: restored.sharedBotID, revision: 1,
            grantIds: Array(restored.grantIDs.dropLast())).confirms(restored))
        try restored.verifyDocuments()
        restored.documents?[0].text = "Tampered"
        XCTAssertThrowsError(try restored.verifyDocuments())
    }

    func testReplacementsKeepResourceIdentityAndOnlyChangedTextAdvances() throws {
        var candidate = draft()
        candidate.documents = [.init(name: "One", text: "One"), .init(name: "Two", text: "Two")]
        let first = try publication(candidate).binding
        let prior = try card(first)
        candidate.documents[1].text = "Changed"
        let next = try publication(candidate, expected: 1, prior: prior, previous: first.materials).binding
        XCTAssertEqual(next.materials.map(\.id), first.materials.map(\.id))
        XCTAssertEqual(next.materials.map(\.revision), [1, 2])
        XCTAssertNotEqual(first.definitionDigest, next.definitionDigest)
        XCTAssertTrue(Set(first.grantIDs).isDisjoint(with: next.grantIDs))
        let removed = try publication(draft(), expected: 1, prior: prior, previous: first.materials)
        XCTAssertEqual(removed.binding.grantIDs.count, 1)
        XCTAssertTrue(removed.binding.materials.isEmpty)
    }

    func testDocumentLimitsCoverUnicodeRepeatedIDsAndCombinedInstructions() throws {
        var value = draft()
        let full = String(repeating: "a", count: 16384)
        value.documents = [.init(name: "文", text: full)]
        XCTAssertNoThrow(try publication(value))
        value.documents += value.documents
        XCTAssertThrowsError(try publication(value))
        for bad in ["", "   ", "bad\0", String(repeating: "界", count: 5462)] {
            value.documents = [.init(name: "file", text: bad)]
            XCTAssertThrowsError(try publication(value))
        }
        value.documents = (1...4).map { TeamBotDocument(name: String($0), text: full, skill: true) }
        XCTAssertThrowsError(try publication(value))
        value.documents = (1...50).map { TeamBotDocument(name: String($0), text: "a") }
        XCTAssertThrowsError(try publication(value))
    }

    func testRequiredResourcesNeedIndependentTeamGrantsEvenWhenLocallyBound() throws {
        var market = PersonalBotMarketInfo(listingId: "listing", versionId: "v1", releaseDigest: String(repeating: "a", count: 64),
            version: "1.0.0", license: "MIT", skills: [], resources: [.init(id: "optional", required: false, text: "Private")],
            examples: [])
        let optional = try publication(draft(), market: market)
        let wire = try JSONSerialization.data(withJSONObject: optional.payload)
        XCTAssertFalse(String(decoding: wire, as: UTF8.self).contains("Private"))
        market.resources.append(.init(id: "required", required: true, text: "Private"))
        for package in [market.unbound, market] {
            XCTAssertEqual(PersonalBotTeamPublication.missingTeamResources(package), ["required"])
            XCTAssertThrowsError(try publication(draft(), market: package)) { error in
                XCTAssertEqual((error as? TeamMessageFailure)?.code, "RESOURCE_BINDING_REQUIRED")
            }
        }
    }
}
