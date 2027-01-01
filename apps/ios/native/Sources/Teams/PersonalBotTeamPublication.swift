import CryptoKit
import Foundation

/// A fresh friendship receives a new, server-reserved team ID. Neither the
/// two names nor the users' IDs alone are sufficient to resume a publication.
struct PersonalBotFriend: Equatable, Sendable {
    let uid: String
    let generation: Int

    func matches(owner: String, roster: Set<TeamMemberRef>) -> Bool {
        !uid.isEmpty && uid != owner && generation > 0 &&
            roster == [TeamMemberRef(uid: owner, generation: generation), TeamMemberRef(uid: uid, generation: generation)]
    }
}

/// A Team publication has a separate, explicitly authored role. No private
/// instructions, skill documents, file references or provider settings cross
/// the publication boundary.
struct PersonalBotTeamBinding: Equatable, Codable, Sendable {
    let uid: String
    let teamID: String
    let generation: Int
    let projectID: String
    let profileRevision: Int
    let sharedBotID: String
    let deploymentID: String
    let hostID: String
    let revision: Int
    var accountEpoch: Int
    let role: String
    let model: String
    let definitionDigest: String
    let resourceID: String
    let roleDigest: String
    let documentRevision: Int
    let grantIDs: [String]
    let delegateTo: [String]
    let consentDigest: String
    let consentEpoch: String
    var pending = true
    var enabled = false
    // Optional for publications written before durable waits and background
    // hosting. Neither capability is granted by decoding an older record.
    var durableWait: Bool? = nil
    var backgroundEnabled: Bool? = nil
    var friendUID: String? = nil
    var autoReply: BotReplyPolicy? = nil
    var replyVoice: BotVoice? = nil
    // Older, role-only publications have no extra inputs.
    var documents: [TeamBotDocument]? = nil
    var materials: [TeamBotDocument] { documents ?? [] }
    var instructions: String { TeamBotDocument.instructions(role, materials) }

    func covers(_ market: PersonalBotMarketInfo?) -> Bool {
        TeamBotDocument.covers(materials, required: PersonalBotTeamPublication.missingTeamResources(market))
    }

    func verifyDocuments() throws {
        guard grantIDs.count == 1 + materials.count else { throw TeamMessageFailure(code: "INVALID_DATA") }
        if materials.isEmpty { return }
        guard TeamBotDocument.valid(materials, role: role), !materials.contains(where: { $0.id == resourceID }),
              try PersonalBotTeamPublication.definition(model, roleDigest, profileRevision, materials) == definitionDigest,
              try PersonalBotTeamPublication.grants(sharedBotID, revision, resourceID, materials) == grantIDs
        else { throw TeamMessageFailure(code: "INVALID_DATA") }
    }

    func membership(teamGeneration: Int?, friends: [String: PersonalBotFriend]) -> Int? {
        guard teamID.hasPrefix("f_") else { return friendUID == nil ? teamGeneration : nil }
        guard let friendUID, !friendUID.isEmpty, friendUID != uid,
              friends[teamID] == PersonalBotFriend(uid: friendUID, generation: generation),
              delegateTo.isEmpty, durableWait != true, autoReply == nil, replyVoice == nil else { return nil }
        return generation
    }

    func allowsRequest(_ requester: TeamMemberRef, conversation: String?, delegated: Bool) -> Bool {
        guard let friendUID else { return !teamID.hasPrefix("f_") }
        return teamID.hasPrefix("f_") && conversation == "bot_dm" && !delegated &&
            requester.generation == generation && (requester.uid == uid || requester.uid == friendUID)
    }

    var hostsInBackground: Bool { enabled && !pending && backgroundEnabled == true }

    func matches(uid: String, teamID: String, generation: Int, projectID: String) -> Bool {
        self.uid == uid && self.teamID == teamID && self.generation == generation && self.projectID == projectID
    }

    func permits(uid: String, hostID: String, generation: Int?, profileRevision: Int?, model: String?,
                 consentDigest: String, consentEpoch: String) -> Bool {
        enabled && !pending && replyVoice?.teamEligible != false && autoReply?.valid != false && self.uid == uid && self.hostID == hostID && self.generation == generation
            && self.profileRevision == profileRevision && self.model == model && self.consentDigest == consentDigest
            && self.consentEpoch == consentEpoch && grantIDs.count == 1 + materials.count
    }

    func canReadTriage(_ card: TeamBotCard) -> Bool {
        !pending && friendUID == nil && !teamID.hasPrefix("f_") && ["published", "paused"].contains(card.state)
            && mayEdit(card)
    }

    /// Only this host's publication may be edited. A pending write can have
    /// reached the server or failed before commit. Either way a retry must use
    /// the same Bot identity and the revision freshly read from the server.
    func mayEdit(_ card: TeamBotCard) -> Bool {
        guard revision > 0, card.revision > 0, card.sharedBotId == sharedBotID, card.instanceId == projectID,
              card.sharedList == nil, (pending || card.autoReply?.daily == autoReply.flatMap { Int($0.daily) }), card.scope?.isEmpty != false,
              card.maintainer == TeamMemberRef(uid: uid, generation: generation) else { return false }
        return card.revision == revision
            || (card.state == "paused" && card.revision - 1 == revision)
            || (pending && card.revision == revision - 1)
    }
}

struct PersonalBotTeamReceipt: Decodable {
    let sharedBotId: String
    let revision: Int
    let grantIds: [String]?

    func confirms(_ binding: PersonalBotTeamBinding) -> Bool {
        sharedBotId == binding.sharedBotID && revision == binding.revision && grantIds == binding.grantIDs
    }
}

struct PersonalBotTeamDraft: Equatable {
    static let maxMembers = 200
    var role = ""
    var everyone = false
    /// Preserve wire order and duplicates for validation. A later generation
    /// of the same account must never inherit a previous selection.
    var members: [TeamMemberRef] = [] {
        didSet { selectedMembers = Set(members) }
    }
    private(set) var selectedMembers = Set<TeamMemberRef>()
    var acceptDelegation = "none"
    var acceptFrom = Set<String>()
    var delegateTo = Set<String>()
    var delegationDaily = "10"
    var teamDaily = "100"
    var memberDaily = "20"
    var botDaily = "100"
    var examples = ["", "", ""]
    var autoReply: BotReplyPolicy?
    var replyVoice: BotVoice?
    var documents: [TeamBotDocument] = []
    var publicExamples: [String] { examples.map { JSText.trim($0) }.filter { !$0.isEmpty } }

    init(card: TeamBotCard? = nil, role: String = "", friend: Bool = false) {
        self.role = role
        everyone = friend
        guard let card else { return }
        for (index, example) in (card.examples ?? []).prefix(3).enumerated() { examples[index] = example }
        teamDaily = String(card.quotas.team)
        memberDaily = String(card.quotas.member)
        botDaily = String(card.quotas.bot)
        guard !friend else { return }
        everyone = card.usePolicy.mode == "all"
        members = card.usePolicy.members ?? []
        selectedMembers = Set(members)
        acceptDelegation = card.acceptDelegation ?? "none"
        acceptFrom = Set(card.acceptFrom ?? [])
        delegateTo = Set(card.delegateTo ?? [])
        delegationDaily = String(card.delegation?.daily ?? 10)
    }

    static func validModel(_ model: String) -> Bool {
        let parts = model.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        return parts.count == 2 && parts.allSatisfy { !$0.isEmpty && !$0.contains(where: \.isWhitespace) }
    }

    static func quota(_ text: String) -> Int? {
        guard let number = Int(text), (1...10000).contains(number) else { return nil }
        return number
    }

    mutating func setMember(_ member: TeamMemberRef, selected: Bool) {
        var next = members.filter { $0.uid != member.uid }
        if selected {
            guard next.count < Self.maxMembers else { return }
            next.append(member)
        }
        members = next
    }

    func valid(roster: Set<TeamMemberRef>, peers: Set<String>) -> Bool {
        guard replyVoice?.teamEligible != false, autoReply?.valid != false, !JSText.isBlank(role), !role.utf8.contains(0), role.utf16.count <= 12000,
              TeamBotDocument.valid(documents, role: role), examples.count <= 3, publicExamples.allSatisfy({ !$0.utf8.contains(0) && $0.utf8.count <= 2000 }),
              everyone || (!members.isEmpty && members.count <= Self.maxMembers &&
                  Set(members.map(\.uid)).count == members.count && selectedMembers.isSubset(of: roster)),
              ["none", "listed", "team_bots"].contains(acceptDelegation),
              acceptDelegation != "listed" || ((1...20).contains(acceptFrom.count) && acceptFrom.isSubset(of: peers)),
              delegateTo.count <= 20, delegateTo.isSubset(of: peers),
              delegateTo.isEmpty || Self.quota(delegationDaily) != nil else { return false }
        return [teamDaily, memberDaily, botDaily].allSatisfy { Self.quota($0) != nil }
    }
}

/// Mirrors the server's revisioned publishSharedBot command. The receipt
/// covers every approved input before any host is allowed to claim work.
struct PersonalBotTeamPublication {
    let binding: PersonalBotTeamBinding
    let payload: [String: Any]

    static func missingTeamResources(_ market: PersonalBotMarketInfo?) -> [String] {
        market?.resources.filter(\.required).map(\.id) ?? []
    }

    private static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func digest(_ fields: [Any]) throws -> String {
        try digest(JSONSerialization.data(withJSONObject: fields, options: [.withoutEscapingSlashes]))
    }

    fileprivate static func definition(_ model: String, _ roleDigest: String, _ profile: Int,
                                       _ documents: [TeamBotDocument]) throws -> String {
        var fields: [Any] = [model, roleDigest, profile]
        for doc in documents {
            fields.append([doc.id, doc.revision, doc.kind, doc.name, doc.slot as Any, doc.digest] as [Any])
        }
        return try digest(fields)
    }

    fileprivate static func grants(_ bot: String, _ revision: Int, _ roleID: String,
                                   _ documents: [TeamBotDocument]) throws -> [String] {
        try ([roleID] + documents.map(\.id)).map { try digest([bot, revision, $0]) }
    }

    init(uid: String, teamID: String, generation: Int, projectID: String, name: String, description: String,
         model: String, profileRevision: Int, hostID: String, hostSession: String, sharedBotID: String,
         expectedRevision: Int, prior: TeamBotCard?, previousEpoch: Int = 0, draft: PersonalBotTeamDraft, roster: Set<TeamMemberRef>,
         peers: Set<String>, consentDigest: String, consentEpoch: String, market: PersonalBotMarketInfo?,
         friendUID: String? = nil, previousDocuments: [TeamBotDocument] = []) throws {
        guard TeamBotDocument.covers(draft.documents, required: Self.missingTeamResources(market))
        else { throw TeamMessageFailure(code: "RESOURCE_BINDING_REQUIRED") }
        let pair = teamID.hasPrefix("f_")
        guard pair == (friendUID != nil), !pair || draft.autoReply == nil && draft.replyVoice == nil else { throw TeamMessageFailure(code: "STALE_MEMBERSHIP") }
        if let friendUID {
            guard PersonalBotFriend(uid: friendUID, generation: generation).matches(owner: uid, roster: roster),
                  draft.everyone, draft.members.isEmpty, draft.acceptDelegation == "none",
                  draft.acceptFrom.isEmpty, draft.delegateTo.isEmpty else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        }
        guard expectedRevision == (prior?.revision ?? 0), expectedRevision >= 0, expectedRevision < 9_007_199_254_740_991,
              generation > 0, profileRevision > 0, (0..<9_007_199_254_740_990).contains(previousEpoch),
              PersonalBotTeamDraft.validModel(model),
              draft.valid(roster: roster, peers: peers.subtracting([sharedBotID])),
              let teamQuota = Int(draft.teamDaily), let memberQuota = Int(draft.memberDaily), let botQuota = Int(draft.botDaily)
        else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        if let prior {
            guard prior.maintainer == TeamMemberRef(uid: uid, generation: generation), prior.instanceId == projectID,
                  prior.sharedBotId == sharedBotID, ["published", "paused"].contains(prior.state),
                  let persona = prior.persona, (1..<9_007_199_254_740_991).contains(persona.revision)
            else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        }

        let revision = expectedRevision + 1
        let roleDigest = Self.digest(Data(draft.role.utf8))
        let resourceID = try prior?.persona?.resourceId ?? Self.digest([teamID, sharedBotID, "persona"])
        let documentRevision = prior?.persona.map { $0.revision + ($0.digest == roleDigest ? 0 : 1) } ?? 1
        let documents = try draft.documents.map { try $0.published(over: prior == nil ? [] : previousDocuments) }
        let grants = try Self.grants(sharedBotID, revision, resourceID, documents)
        let definition = try Self.definition(model, roleDigest, profileRevision, documents)
        let deploymentID = UUID().uuidString.lowercased()
        let accountEpoch = previousEpoch + 1
        binding = PersonalBotTeamBinding(uid: uid, teamID: teamID, generation: generation,
            projectID: projectID, profileRevision: profileRevision, sharedBotID: sharedBotID,
            deploymentID: deploymentID, hostID: hostID, revision: revision, accountEpoch: accountEpoch,
            role: draft.role, model: model, definitionDigest: definition,
            resourceID: resourceID, roleDigest: roleDigest, documentRevision: documentRevision, grantIDs: grants,
            delegateTo: draft.delegateTo.sorted(), consentDigest: consentDigest, consentEpoch: consentEpoch,
            durableWait: !pair, friendUID: friendUID, autoReply: draft.autoReply, replyVoice: draft.replyVoice,
            documents: documents.isEmpty ? nil : documents)
        try binding.verifyDocuments()
        let capabilities = ["durableWait": !pair, "writeOperations": false, "delegation": !pair]
        let deployment: [String: Any] = [
            "deploymentId": deploymentID, "sharedBotId": sharedBotID, "revision": revision, "hostId": hostID,
            "owner": ["uid": uid, "generation": generation], "instanceId": projectID, "definitionDigest": definition,
            "capabilitySnapshotDigest": try Self.digest(JSONSerialization.data(withJSONObject: capabilities, options: .sortedKeys)),
            "executionVersion": 2, "accountEpoch": accountEpoch, "enabled": true,
            "capabilities": capabilities
        ]
        let input: [String: Any] = [
            "resourceId": resourceID, "revision": documentRevision, "digest": roleDigest,
            "kind": "persona", "sourceAudience": ["mode": "team"]
        ]
        var audience: [String: Any] = ["mode": draft.everyone ? "all" : "listed"]
        if !draft.everyone {
            audience["members"] = draft.members.map { ["uid": $0.uid, "generation": $0.generation] as [String: Any] }
        }
        var body: [String: Any] = [
            "sharedBotId": sharedBotID, "expectedRevision": expectedRevision, "name": name, "description": description,
            "deployment": deployment, "hostSession": hostSession, "inputs": [input] + documents.map(\.input), "usePolicy": audience,
            "quotas": ["team": teamQuota, "member": memberQuota, "bot": botQuota],
            "examples": draft.publicExamples, "acceptDelegation": draft.acceptDelegation
        ]
        if let daily = draft.autoReply.flatMap({ Int($0.daily) }) { body["autoReply"] = ["daily": daily] }
        if draft.acceptDelegation == "listed" { body["acceptFrom"] = draft.acceptFrom.sorted() }
        if !draft.delegateTo.isEmpty, let daily = Int(draft.delegationDaily) {
            body["delegateTo"] = binding.delegateTo
            body["delegation"] = ["daily": daily]
        }
        payload = body
    }
}

/// Journal the approved operation separately from the last confirmed host.
/// A directory refresh never creates a publication. It can replay the original
/// command to retrieve its receipt only after the server shows the new revision.
struct PersonalBotTeamMutation: Equatable, Codable {
    enum Operation: String, Codable {
        case publish = "publishSharedBot"
        case pause = "pauseSharedBot"
        case revoke = "deleteSharedBot"
    }
    let id: String
    let action: Operation
    let binding: PersonalBotTeamBinding
    let expectedRevision: Int
    private let encodedPayload: Data

    init(publishing publication: PersonalBotTeamPublication) throws {
        id = UUID().uuidString
        action = .publish
        binding = publication.binding
        expectedRevision = binding.revision - 1
        encodedPayload = try JSONSerialization.data(withJSONObject: publication.payload, options: .sortedKeys)
    }

    init(stopping binding: PersonalBotTeamBinding, revision: Int, revoke: Bool) throws {
        guard !revoke || !binding.teamID.hasPrefix("f_") else { throw TeamMessageFailure(code: "PAIR_TEAM") }
        id = UUID().uuidString
        action = revoke ? .revoke : .pause
        self.binding = binding
        expectedRevision = revision
        encodedPayload = try JSONSerialization.data(withJSONObject: [
            "sharedBotId": binding.sharedBotID, "expectedRevision": revision
        ], options: .sortedKeys)
    }

    func payload() throws -> [String: Any] {
        guard let body = try JSONSerialization.jsonObject(with: encodedPayload) as? [String: Any],
              body["sharedBotId"] as? String == binding.sharedBotID, body["expectedRevision"] as? Int == expectedRevision
        else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return body
    }

    func canRecover(from remote: TeamBotCard?) -> Bool {
        guard let remote else { return action == .revoke }
        guard remote.revision == expectedRevision + 1, remote.sharedBotId == binding.sharedBotID,
              remote.maintainer == TeamMemberRef(uid: binding.uid, generation: binding.generation),
              remote.instanceId == binding.projectID else { return false }
        switch action {
        case .publish: return remote.state == "published" && remote.persona?.digest == binding.roleDigest
        case .pause: return remote.state == "paused"
        case .revoke: return false
        }
    }
}

struct PersonalBotTeamDirectory: Codable {
    let hostID: String
    var serial: Int64 = 0
    var entries: [PersonalBotTeamBinding] = []
    // Optional so directories written before journaling retain their grants.
    private(set) var pending: [PersonalBotTeamMutation]?

    func pendingChange(for key: PersonalBotTeamBinding) -> PersonalBotTeamMutation? {
        pending?.first { $0.binding.matches(uid: key.uid, teamID: key.teamID, generation: key.generation, projectID: key.projectID) }
    }

    func stopping(_ entry: PersonalBotTeamBinding) -> Bool {
        guard let change = pendingChange(for: entry) else { return false }
        return change.action != .publish && change.binding.deploymentID == entry.deploymentID
    }

    private func index(for key: PersonalBotTeamBinding) -> Int? {
        entries.firstIndex { $0.matches(uid: key.uid, teamID: key.teamID, generation: key.generation, projectID: key.projectID) }
    }

    mutating func stage(_ change: PersonalBotTeamMutation, replacing expected: PersonalBotTeamBinding?) throws {
        let key = change.binding
        guard hostID == key.hostID, pendingChange(for: key) == nil, index(for: key).map({ entries[$0] }) == expected,
              change.action == .publish ? (key.pending && !key.enabled) : (expected == key)
        else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        pending = (pending ?? []) + [change]
    }

    /// No receipt means the operation was rejected, or a fresh read proved
    /// the candidate was not committed. Preserve local edits to the old grant.
    mutating func resolve(_ change: PersonalBotTeamMutation, receipt: PersonalBotTeamReceipt?) throws
        -> (previous: PersonalBotTeamBinding?, next: PersonalBotTeamBinding?) {
        let key = change.binding
        guard pendingChange(for: key) == change else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        let position = index(for: key)
        let previous = position.map { entries[$0] }
        var next = previous
        if let receipt {
            guard receipt.sharedBotId == key.sharedBotID, receipt.revision == change.expectedRevision + 1
            else { throw TeamMessageFailure(code: "INVALID_DATA") }
            switch change.action {
            case .publish:
                guard receipt.confirms(key) else { throw TeamMessageFailure(code: "INVALID_DATA") }
                next = key
                next?.pending = false
                next?.enabled = true
            case .pause, .revoke:
                guard previous?.deploymentID == key.deploymentID else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
                next?.enabled = false
                next?.backgroundEnabled = false
                if change.action == .revoke { next = nil }
            }
            if let position { entries.remove(at: position) }
            if let next { entries.append(next) }
        }
        pending?.removeAll { $0.id == change.id }
        return (previous, next)
    }

    func backgroundHosts(uid: String, projectID: String) -> [PersonalBotTeamBinding] {
        entries.filter { $0.uid == uid && $0.projectID == projectID && $0.hostID == hostID && $0.hostsInBackground }
    }

    /// Called only for a complete server snapshot, never cached/offline cards.
    /// Also remove pending writes so a late receipt cannot revive a lost pair.
    mutating func removeEndedFriendships(uid: String, friends: [String: PersonalBotFriend]) -> [PersonalBotTeamBinding] {
        func ended(_ binding: PersonalBotTeamBinding) -> Bool {
            binding.uid == uid && binding.teamID.hasPrefix("f_") &&
                binding.membership(teamGeneration: nil, friends: friends) == nil
        }
        let removed = entries.filter(ended)
        entries.removeAll(where: ended)
        pending?.removeAll { ended($0.binding) }
        return removed
    }

    mutating func disableBackground(uid: String, projectID: String) -> [PersonalBotTeamBinding] {
        let matches = backgroundHosts(uid: uid, projectID: projectID)
        for index in entries.indices where matches.contains(entries[index]) {
            entries[index].backgroundEnabled = false
        }
        return matches
    }
}
