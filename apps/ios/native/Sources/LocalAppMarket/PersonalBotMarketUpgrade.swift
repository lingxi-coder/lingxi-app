import Foundation

/// Legacy installs have no original role hash. Ask about every difference instead
/// of guessing which edits came from the owner. Skill consent follows exact bytes.
struct PersonalBotMarketUpgrade: Sendable {
    let current: PersonalBotProfile
    let old: PersonalBotMarketInfo
    let next: PersonalBotMarketInfo
    let incomingRole: String
    let added, changed, removed: [String]
    let addedResources, required, removedResources, retainedGrants: [String]
    let needsAccessReview: Bool
    private let retainedCommands: Set<String>

    var chooseRole: Bool { !current.persona.utf8.elementsEqual(incomingRole.utf8) }

    init(current: PersonalBotProfile, incoming: PersonalBotProfile, capabilities: [String]) throws {
        guard let old = current.market, let next = incoming.market, old.validationError() == nil,
              next.validationError() == nil, old.listingId == next.listingId, old.versionId != next.versionId,
              old.releaseDigest != next.releaseDigest, next == next.unbound else {
            throw MarketFailure("INVALID_BOT_UPGRADE")
        }
        self.current = current
        self.old = old
        self.next = next
        incomingRole = incoming.persona
        let previousSkills = Dictionary(uniqueKeysWithValues: old.skills.map { ($0.name.lowercased(), $0) })
        let newNames = Set(next.skills.map { $0.name.lowercased() })
        added = next.skills.filter { previousSkills[$0.name.lowercased()] == nil }.map(\.command)
        changed = next.skills.filter { item in
            previousSkills[item.name.lowercased()].map { $0 != item } ?? false
        }.map(\.command)
        removed = old.skills.filter { !newNames.contains($0.name.lowercased()) }.map(\.command)
        retainedCommands = Set(next.skills.filter { previousSkills[$0.name.lowercased()] == $0 }.map(\.command))
        let resources = Dictionary(uniqueKeysWithValues: old.resources.map { ($0.id, $0) })
        let newIDs = Set(next.resources.map(\.id))
        addedResources = next.resources.filter { resources[$0.id] == nil }.map(\.id)
        required = next.resources.filter { $0.required && resources[$0.id]?.required == false }.map(\.id)
        removedResources = old.resources.filter { !newIDs.contains($0.id) }.map(\.id)
        retainedGrants = next.resources.filter { resources[$0.id]?.text != nil }.map(\.id)
        needsAccessReview = !capabilities.isEmpty || !addedResources.isEmpty || !required.isEmpty || !retainedGrants.isEmpty
    }

    func ready(useReleaseRole: Bool?, access: Bool) -> Bool {
        (!chooseRole || useReleaseRole != nil) && (!needsAccessReview || access)
    }

    func merge(useReleaseRole: Bool?, access: Bool) throws -> PersonalBotProfile {
        guard ready(useReleaseRole: useReleaseRole, access: access) else { throw MarketFailure("REVIEW_REQUIRED") }
        var result = current
        if useReleaseRole == true { result.persona = incomingRole }
        if let names = current.skillNames {
            result.skillNames = names.filter { !$0.hasPrefix("market:") || retainedCommands.contains($0) }
        } else if !next.skills.isEmpty {
            result.skillNames = []
        }
        let resources = Dictionary(uniqueKeysWithValues: old.resources.map { ($0.id, $0) })
        var market = next
        for i in market.resources.indices {
            let id = market.resources[i].id
            market.resources[i].text = resources[id]?.text
        }
        result.market = market
        return result
    }
}
