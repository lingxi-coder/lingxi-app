import Foundation
import Security

/// Snapshots carry private publication data. A pending mutation may need
/// its exact directory until settlement. The durable identity and serial
/// remain on disk, so a later login can safely issue a new host session.
struct PersonalBotTeamAccountCache {
    struct Snapshot {
        let directory: PersonalBotTeamDirectory
        let deployments: [String: PersonalBotTeamBinding]

        init(_ directory: PersonalBotTeamDirectory) {
            self.directory = directory
            var live = MobileTeamBotWork.uniqueIndex(directory.entries, by: \.deploymentID)
            for change in directory.pending ?? [] where change.action != .publish {
                live.removeValue(forKey: change.binding.deploymentID)
            }
            deployments = live
        }
    }

    var directories: [String: Snapshot] = [:]
    var sessions: [String: String] = [:]
    var inFlight: [String: String] = [:]

    mutating func retain(active uid: String?) {
        let busy = Set(inFlight.values)
        directories = directories.filter { $0.key == uid || busy.contains($0.key) }
        sessions = sessions.filter { $0.key == uid || busy.contains($0.key) }
    }
}

/// Only this installation may activate a publication. Keep the device key
/// outside project workspaces and backups. An interrupted publish or stop is
/// never treated as authorization to perform work.
@MainActor
enum PersonalBotTeamBindings {
    private typealias Directory = PersonalBotTeamDirectory
    private static var cache = PersonalBotTeamAccountCache()

    static func accountChanged(to uid: String?) {
        cache.retain(active: uid)
    }

    static func route(model: String) -> AISharingRoute {
        route(model: model, snapshot: ProviderRepository.shared.makeLaunchSnapshot())
    }

    private static func route(model: String, snapshot: ProviderLaunchSnapshot) -> AISharingRoute {
        return AISharingRoute(model: model, profiles: snapshot.providerProfilesJSON, routing: snapshot.routingJSON,
                              vision: false, apiBase: "https://api.anthropic.com", scheduled: true)
    }

    static func hostSession(uid: String) throws -> String {
        guard FirebaseAccount.shared.user?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        if let session = cache.sessions[uid] { return session }
        var current = try directory(uid)
        guard current.serial < 9_007_199_254_740_991 else { throw TeamMessageFailure(code: "STORAGE_ERROR") }
        current.serial = max(current.serial + 1, Int64(Date().timeIntervalSince1970 * 1000))
        try save(current, uid: uid)
        let session = "v2_\(current.serial)_\(UUID().uuidString.lowercased())"
        cache.sessions[uid] = session
        return session
    }

    static func active(uid: String, projects: [ProjectSnapshot], teams: [TeamSummary],
                       friends: [String: PersonalBotFriend] = [:]) -> [PersonalBotTeamBinding] {
        guard !teams.isEmpty || !friends.isEmpty, projects.contains(where: { $0.record.personalBot != nil }),
              FirebaseAccount.shared.user?.uid == uid, let stored = try? snapshot(uid),
              !stored.deployments.isEmpty else { return [] }
        let byProject = MobileTeamBotWork.uniqueIndex(projects, by: \.id)
        let byTeam = MobileTeamBotWork.uniqueIndex(teams, by: \.id)
        var launch: ProviderLaunchSnapshot?
        var digests: [String: String] = [:]
        return stored.directory.entries.filter { binding in
            guard stored.deployments[binding.deploymentID] == binding else { return false }
            return permits(binding, uid: uid, hostID: stored.directory.hostID, project: byProject[binding.projectID],
                           team: byTeam[binding.teamID], friends: friends) {
                if let digest = digests[binding.model] { return digest }
                let current = launch ?? ProviderRepository.shared.makeLaunchSnapshot()
                launch = current
                let digest = route(model: binding.model, snapshot: current).digest
                digests[binding.model] = digest
                return digest
            }
        }
    }

    /// The scheduler is only a wake-up hint. A launch still needs a fresh
    /// membership, current project and the exact provider grant below.
    static func needsWake(uid: String, projects: [ProjectSnapshot]? = nil) throws -> Bool {
        guard FirebaseAccount.shared.user?.uid == uid, SafetyConsent.shared.termsAccepted else { return false }
        if cache.directories[uid] == nil, !FileManager.default.fileExists(atPath: try location(uid).path) { return false }
        let stored = try snapshot(uid)
        let byProject = projects.map { MobileTeamBotWork.uniqueIndex($0, by: \.id) }
        return stored.deployments.values.contains { binding in
            guard binding.uid == uid, binding.hostID == stored.directory.hostID, binding.hostsInBackground,
                  SafetyConsent.shared.permitsQueued(digest: binding.consentDigest, epoch: binding.consentEpoch),
                  route(model: binding.model).digest == binding.consentDigest else { return false }
            guard let byProject else { return true }
            guard let project = byProject[binding.projectID], let profile = project.record.personalBot else { return false }
            return project.record.storageKind == .internal && profile.revision == binding.profileRevision &&
                profile.model == binding.model && PersonalBotTeamPublication.missingTeamResources(profile.market).isEmpty
        }
    }

    static func authorized(_ binding: PersonalBotTeamBinding, projects: [ProjectSnapshot], teams: [TeamSummary],
                           friends: [String: PersonalBotFriend] = [:]) -> Bool {
        guard let uid = FirebaseAccount.shared.user?.uid, uid == binding.uid,
              let stored = try? snapshot(uid), stored.deployments[binding.deploymentID] == binding else { return false }
        return permits(binding, uid: uid, hostID: stored.directory.hostID,
                       project: MobileTeamBotWork.unique(projects, id: binding.projectID),
                       team: MobileTeamBotWork.unique(teams, id: binding.teamID), friends: friends) { route(model: binding.model).digest }
    }

    private static func permits(_ binding: PersonalBotTeamBinding, uid: String, hostID: String,
                                project: ProjectSnapshot?, team: TeamSummary?, friends: [String: PersonalBotFriend],
                                digest: () -> String) -> Bool {
        guard binding.enabled, binding.uid == uid, let project,
              let generation = binding.membership(teamGeneration: team?.generation, friends: friends),
              let profile = project.record.personalBot, project.record.storageKind == .internal,
              PersonalBotTeamPublication.missingTeamResources(profile.market).isEmpty,
              SafetyConsent.shared.permitsQueued(digest: binding.consentDigest, epoch: binding.consentEpoch)
        else { return false }
        return binding.permits(uid: uid, hostID: hostID, generation: generation,
            profileRevision: profile.revision, model: profile.model,
            consentDigest: digest(), consentEpoch: SafetyConsent.shared.outboxEpoch)
    }

    static func backgroundPairIDs(uid: String) throws -> Set<String> {
        guard FirebaseAccount.shared.user?.uid == uid else { return [] }
        return try Set(snapshot(uid).deployments.values.compactMap {
            $0.uid == uid && $0.hostsInBackground && $0.friendUID != nil ? $0.teamID : nil
        })
    }

    static func reconcileFriends(uid: String, friends: [String: PersonalBotFriend]) throws {
        guard FirebaseAccount.shared.user?.uid == uid else { return }
        if cache.directories[uid] == nil, !FileManager.default.fileExists(atPath: try location(uid).path) { return }
        var current = try directory(uid)
        let pendingCount = current.pending?.count
        let removed = current.removeEndedFriendships(uid: uid, friends: friends)
        guard !removed.isEmpty || current.pending?.count != pendingCount else { return }
        try save(current, uid: uid)
        for entry in removed { didCommit(entry, nil) }
    }

    static func activate(_ binding: PersonalBotTeamBinding, accountEpoch: Int) throws -> PersonalBotTeamBinding {
        guard binding.enabled, binding.accountEpoch < accountEpoch else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        var next = binding
        next.accountEpoch = accountEpoch
        try replace(binding, with: next)
        return next
    }

    static func hostID(uid: String) throws -> String { try directory(uid).hostID }

    static func lookup(uid: String, team: TeamSummary, projectID: String) throws -> PersonalBotTeamBinding? {
        try directory(uid).entries.first {
            $0.matches(uid: uid, teamID: team.id, generation: team.generation, projectID: projectID)
        }
    }

    static func pending(uid: String, team: TeamSummary, projectID: String) throws -> PersonalBotTeamMutation? {
        try directory(uid).pending?.first {
            $0.binding.matches(uid: uid, teamID: team.id, generation: team.generation, projectID: projectID)
        }
    }

    /// The existing Friends stop command is queued by the messaging layer.
    /// Stop this device immediately even if its network acknowledgement is lost.
    static func stopFriendHost(uid: String, team: TeamSummary, card: TeamBotCard) throws {
        guard team.id.hasPrefix("f_"), let projectID = card.instanceId,
              let current = try lookup(uid: uid, team: team, projectID: projectID),
              current.friendUID != nil, current.mayEdit(card), current.revision == card.revision else { return }
        var paused = current
        paused.enabled = false
        paused.backgroundEnabled = false
        try replace(current, with: paused)
    }

    static func stage(_ change: PersonalBotTeamMutation, replacing previous: PersonalBotTeamBinding?) throws {
        let uid = change.binding.uid
        guard FirebaseAccount.shared.user?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        var current = try directory(uid)
        try current.stage(change, replacing: previous)
        try save(current, uid: uid)
    }

    static func submit(_ change: PersonalBotTeamMutation, replay: Bool,
                       send: () async throws -> PersonalBotTeamReceipt) async throws {
        let uid = change.binding.uid
        guard FirebaseAccount.shared.user?.uid == uid, try directory(uid).pendingChange(for: change.binding) == change,
              cache.inFlight[change.id] == nil else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        cache.inFlight[change.id] = uid
        defer {
            cache.inFlight.removeValue(forKey: change.id)
            cache.retain(active: FirebaseAccount.shared.user?.uid)
        }
        let receipt: PersonalBotTeamReceipt
        do {
            receipt = try await send()
        } catch {
            // A timeout, cancellation, bad response or lost receipt can mean
            // the server committed. A failed replay cannot disprove it either.
            if !replay, let failure = error as? TeamMessageFailure,
               let status = failure.statusCode, (400..<500).contains(status), status != 408 {
                try resolve(change, receipt: nil)
            }
            throw error
        }
        try resolve(change, receipt: receipt)
    }

    static func rejectUncommitted(_ change: PersonalBotTeamMutation) throws {
        guard cache.inFlight[change.id] == nil else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        try resolve(change, receipt: nil)
    }

    private static func resolve(_ change: PersonalBotTeamMutation, receipt: PersonalBotTeamReceipt?) throws {
        let uid = change.binding.uid
        guard FirebaseAccount.shared.user?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        var current = try directory(uid)
        let result = try current.resolve(change, receipt: receipt)
        try save(current, uid: uid)
        if receipt != nil { didCommit(result.previous, result.next) }
    }

    #if canImport(harness_runtimeFFI)
    static func hasBackgroundHost(uid: String, projectID: String) throws -> Bool {
        guard FirebaseAccount.shared.user?.uid == uid else { return false }
        return try !directory(uid).backgroundHosts(uid: uid, projectID: projectID).isEmpty
    }

    /// Revocation needs only local ownership. Do not wait for the network,
    /// a current team directory or the model provider to come back online.
    static func disableBackground(uid: String, projectID: String) throws {
        guard FirebaseAccount.shared.user?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        var current = try directory(uid)
        let previous = current.disableBackground(uid: uid, projectID: projectID)
        guard !previous.isEmpty else { return }
        try save(current, uid: uid)
        for entry in previous {
            var next = entry
            next.backgroundEnabled = false
            MobileTeamBotHost.shared.backgroundGrantChanged(from: entry, to: next)
        }
        MobileTeamBotBackground.shared.updateSchedule()
    }
    #endif

    /// Compare the exact local grant as well as the server's expectedRevision.
    /// A delayed response cannot revive a paused or replaced deployment.
    static func replace(_ expected: PersonalBotTeamBinding?, with next: PersonalBotTeamBinding?) throws {
        guard let key = next ?? expected else { return }
        let uid = key.uid
        guard FirebaseAccount.shared.user?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        var current = try directory(uid)
        let index = current.entries.firstIndex {
            $0.matches(uid: uid, teamID: key.teamID, generation: key.generation, projectID: key.projectID)
        }
        guard key.hostID == current.hostID, index.map({ current.entries[$0] }) == expected else {
            throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT")
        }
        if let index { current.entries.remove(at: index) }
        if let next { current.entries.append(next) }
        try save(current, uid: uid)
        didCommit(expected, next)
    }

    private static func didCommit(_ expected: PersonalBotTeamBinding?, _ next: PersonalBotTeamBinding?) {
        #if canImport(harness_runtimeFFI)
        if let previous = expected, next?.deploymentID != previous.deploymentID || next?.enabled != true {
            MobileTeamBotWait.Journal.discard(for: previous)
        }
        if expected?.hostsInBackground != next?.hostsInBackground {
            if let previous = expected, let next {
                MobileTeamBotHost.shared.backgroundGrantChanged(from: previous, to: next)
            }
            MobileTeamBotBackground.shared.updateSchedule()
        }
        #endif
    }

    private static func location(_ uid: String) throws -> URL {
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var folder = support.appendingPathComponent("PersonalBotPublications", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try folder.setResourceValues(attributes)
        return folder.appendingPathComponent(AISharingRoute.hash([TeamsApiOrigin.url.absoluteString, uid]) + ".json")
    }

    private static func directory(_ uid: String) throws -> Directory {
        try snapshot(uid).directory
    }

    private static func snapshot(_ uid: String) throws -> PersonalBotTeamAccountCache.Snapshot {
        guard FirebaseAccount.shared.user?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        if let cached = cache.directories[uid] { return cached }
        let url = try location(uid)
        let id = try deviceID(account: url.lastPathComponent)
        var current = Directory(hostID: id)
        if FileManager.default.fileExists(atPath: url.path) {
            let stored = try JSONDecoder().decode(Directory.self, from: Data(contentsOf: url))
            if stored.hostID == id { current = stored }
        }
        let stored = PersonalBotTeamAccountCache.Snapshot(current)
        cache.directories[uid] = stored
        return stored
    }

    private static func save(_ current: Directory, uid: String) throws {
        try JSONEncoder().encode(current).write(to: location(uid), options: [.atomic, .completeFileProtection])
        cache.directories[uid] = .init(current)
    }

    private static func deviceID(account: String) throws -> String {
        let service = (Bundle.main.bundleIdentifier ?? "com.lingxi.code") + ".personal-bot-host"
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service, kSecAttrAccount as String: account, kSecAttrSynchronizable as String: false]
        var query = base
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound {
            let id = UUID().uuidString.lowercased()
            var item = base
            item[kSecValueData as String] = Data(id.utf8)
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw TeamMessageFailure(code: "STORAGE_ERROR") }
            return id
        }
        guard status == errSecSuccess, let data = value as? Data, let id = String(data: data, encoding: .utf8),
              UUID(uuidString: id)?.uuidString.lowercased() == id else { throw TeamMessageFailure(code: "STORAGE_ERROR") }
        return id
    }
}
