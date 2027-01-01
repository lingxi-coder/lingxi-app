import Foundation

enum ProjectStorageKind: String, Codable, Equatable, Sendable {
    case `internal`
    case externalBookmarkMirror = "external-bookmark-mirror"
}

enum ProjectSyncState: String, Codable, Equatable, Sendable {
    case localOnly
    case synced
    case changesPending
    case conflict
    case authorizationLost
    case syncing
    case error

    var label: String {
        switch self {
        case .localOnly: return String(localized: "project_sync_state_local")
        case .synced: return String(localized: "project_sync_state_synced")
        case .changesPending: return String(localized: "project_sync_state_pending")
        case .conflict: return String(localized: "project_sync_state_conflict")
        case .authorizationLost: return String(localized: "project_sync_state_auth_lost")
        case .syncing: return String(localized: "project_sync_state_syncing")
        case .error: return String(localized: "project_sync_state_error")
        }
    }
}

struct ProjectExternalBookmark: Codable, Equatable, Sendable {
    var data: Data
    var displayName: String?
    var pathHint: String?
    var isStale: Bool = false
    // Remains set across a restart if a renewed import did not commit.
    var pendingReimport: Bool?
}

enum LocalAppSourceRequestOperation: String, Codable, Sendable {
    case create
    case restore
    case bind
    case marketRemix
}

/// The exact source operation is saved before invoking the native service.
/// A retry uses the same request ID and payload, not a guessed source path.
struct LocalAppSourceCreateIntent: Codable, Equatable, Sendable, Identifiable {
    let version: Int
    let requestId: String
    let projectId: String
    let mode: SessionMode
    let name: String
    let prompt: String
    let operation: LocalAppSourceRequestOperation
    let appId: String?
    let revision: Int?
    let sourceId: String?
    let sourceDirectory: String?
    /// Digest of the immutable, privately staged Market release description.
    let remixInputDigest: String?
    var completed: Bool
    var id: String { requestId }

    init(requestId: String, projectId: String, mode: SessionMode, name: String, prompt: String,
         operation: LocalAppSourceRequestOperation = .create, appId: String? = nil, revision: Int? = nil,
         sourceId: String? = nil, sourceDirectory: String? = nil, remixInputDigest: String? = nil) {
        self.version = 1
        self.requestId = requestId
        self.projectId = projectId
        self.mode = mode
        self.name = name
        self.prompt = prompt
        self.operation = operation
        self.appId = appId
        self.revision = revision
        self.sourceId = sourceId
        self.sourceDirectory = sourceDirectory
        self.remixInputDigest = remixInputDigest
        self.completed = false
    }
}

/// Durable handoff from a service-created source to its eventual Code owner.
/// The native source receipt must still be verified before this can grant a
/// mount or register a session.
struct LocalAppAuthoringIntent: Codable, Equatable, Sendable {
    let version: Int
    let intentId: String
    let sourceId: String
    let sourceRequestId: String
    let sourceDirectory: String
    let projectId: String
    let mode: SessionMode
    var authoringSessionId: String?
    var transcriptPath: String?
    let appId: String?

    init(intentId: String, sourceId: String, sourceRequestId: String, sourceDirectory: String, projectId: String,
         authoringSessionId: String? = nil, transcriptPath: String? = nil, appId: String? = nil) {
        self.version = 1
        self.intentId = intentId
        self.sourceId = sourceId
        self.sourceRequestId = sourceRequestId
        self.sourceDirectory = sourceDirectory
        self.projectId = projectId
        self.mode = .code
        self.authoringSessionId = authoringSessionId
        self.transcriptPath = transcriptPath
        self.appId = appId
    }

    /// An existing native receipt can stand alone. When this exact owner has a
    /// durable intent, it must agree before its source ID is used to check the receipt.
    static func recoveryCandidate(in intents: [Self], projectID: String, sessionID: String,
                                  sourceDirectories: [String]) throws -> Self? {
        let matches = intents.filter {
            $0.projectId == projectID && $0.authoringSessionId == canonicalSessionID(sessionID)
        }
        guard matches.count <= 1,
              matches.first.map({ $0.transcriptPath != nil && sourceDirectories == [$0.sourceDirectory] }) ?? true else {
            throw LocalAppServiceFailure("AUTHORING_CHANGED", "The saved app authoring intent is ambiguous or incomplete.")
        }
        return matches.first
    }

    func matchesRetainedOwner(scope: ConversationScope, mode: SessionMode, sessionID: String,
                              workspace: SessionWorkspaceState) -> Bool {
        mode == .code && self.mode == .code && scope == .project(projectId)
            && authoringSessionId == canonicalSessionID(sessionID)
            && canonicalSessionID(workspace.sessionId) == canonicalSessionID(sessionID)
            && workspace.cwd == sourceDirectory && workspace.transcriptPath == transcriptPath
    }

    /// The durable update can commit before its awaiting task resumes on the
    /// main actor. Match only the same immutable request across that window.
    func matchesInFlightAttempt(_ other: LocalAppAuthoringIntent) -> Bool {
        guard intentId == other.intentId, sourceId == other.sourceId, sourceRequestId == other.sourceRequestId,
              sourceDirectory == other.sourceDirectory, projectId == other.projectId,
              mode == other.mode, appId == other.appId else { return false }
        if let session = authoringSessionId, let otherSession = other.authoringSessionId, session != otherSession { return false }
        if let path = transcriptPath, let otherPath = other.transcriptPath, path != otherPath { return false }
        return true
    }
}

struct LocalAppAuthoringSelection: Codable, Equatable, Sendable {
    let version: Int
    let projectId: String
    let intentId: String

    init(projectId: String, intentId: String) {
        self.version = 1
        self.projectId = projectId
        self.intentId = intentId
    }
}

/// The catalog supplies resource *requirements*. Only text entered by the
/// installer is a binding. It is never taken from a release or a proposal.
struct PersonalBotMarketInfo: Codable, Equatable, Sendable {
    struct Skill: Codable, Equatable, Sendable {
        let name: String
        let sha256: String
        var command: String { "market:" + name }
    }
    struct Resource: Codable, Equatable, Sendable, Identifiable {
        let id: String
        let required: Bool
        var text: String?
    }

    let listingId: String
    let versionId: String
    let releaseDigest: String
    let version: String
    let license: String
    let skills: [Skill]
    var resources: [Resource]
    let examples: [String]

    var unbound: Self {
        var result = self
        result.resources = resources.map { .init(id: $0.id, required: $0.required) }
        return result
    }

    private func manifestError() -> String? {
        func matches(_ value: String, _ pattern: String) -> Bool {
            value.range(of: pattern, options: .regularExpression) != nil
        }
        func validID(_ value: String) -> Bool { matches(value, #"^[A-Za-z0-9_-]{1,128}\z"#) }
        func validHash(_ value: String) -> Bool { matches(value, #"^[a-f0-9]{64}\z"#) }
        guard validID(listingId), validID(versionId), validHash(releaseDigest),
              version.utf8.count <= 128, matches(version, #"^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?\z"#),
              !license.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, license.utf8.count <= 128, !license.utf8.contains(0),
              skills.count <= 100, Set(skills.map { $0.name.lowercased() }).count == skills.count,
              skills.allSatisfy({ matches($0.name, #"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z"#)
                  && !$0.name.contains("..") && validHash($0.sha256) }),
              resources.count <= 100, Set(resources.map(\.id)).count == resources.count,
              resources.allSatisfy({ validID($0.id) }), examples.count <= 20,
              examples.allSatisfy({ $0.utf16.count <= 2000 && !$0.utf8.contains(0) }) else {
            return String(localized: "local_bot_market_verify_failed")
        }
        return nil
    }

    private static let maxGrantBytes = 65536

    private struct Grant {
        let text: String?
        let bytes: Int
        let invalid: Bool

        init(_ value: String?, editing: Bool = false) {
            // Only the editor turns a cleared field into a revoked grant.
            // Persisted non-nil blank values must still fail verification.
            let length = value?.utf8.count ?? 0
            let tooLong = length > 16384
            let blank = (editing || !tooLong) && value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true
            text = editing && blank ? nil : value
            bytes = text == nil ? 0 : length
            invalid = text != nil && (blank || tooLong || text?.utf8.contains(0) == true)
        }
    }

    /// An editor owns one immutable manifest and can only change grant text.
    /// These counters are for feedback. Persistence and use revalidate the full value.
    struct GrantDraft {
        private let original: [Resource]
        private let manifestError: String?
        private var checks: [Grant]
        private var invalidCount = 0
        private var changed = Set<Int>()
        private(set) var resources: [Resource]
        private(set) var totalBytes = 0

        init(_ market: PersonalBotMarketInfo?) {
            manifestError = market?.manifestError()
            original = market?.resources ?? []
            resources = original
            checks = original.map { Grant($0.text) }
            for check in checks {
                totalBytes += check.bytes
                if check.invalid { invalidCount += 1 }
            }
        }

        var dirty: Bool { !changed.isEmpty }

        var validationError: String? {
            if let manifestError { return manifestError }
            if invalidCount > 0 || totalBytes > maxGrantBytes {
                return String(localized: "local_bot_market_invalid_resources")
            }
            return nil
        }

        mutating func setText(_ value: String, at index: Int) {
            let next = Grant(value, editing: true)
            let previous = checks[index]
            totalBytes += next.bytes - previous.bytes
            if previous.invalid { invalidCount -= 1 }
            if next.invalid { invalidCount += 1 }
            checks[index] = next
            resources[index].text = next.text
            // Canonically equivalent strings can have different byte counts.
            let same: Bool
            switch (next.text, original[index].text) {
            case (nil, nil): same = true
            case let (next?, initial?): same = next.utf8.elementsEqual(initial.utf8)
            default: same = false
            }
            if same { changed.remove(index) } else { changed.insert(index) }
        }
    }

    func validationError() -> String? {
        if let failure = manifestError() { return failure }
        var total = 0
        for resource in resources {
            let grant = Grant(resource.text)
            total += grant.bytes
            if grant.invalid || total > Self.maxGrantBytes {
                return String(localized: "local_bot_market_invalid_resources")
            }
        }
        return nil
    }
}

struct BotPrivateSkill: Codable, Equatable, Sendable, Identifiable {
    var name: String
    var text: String
    var bundle: String? = nil
    var command: String { "private:" + name }
    var id: String { name }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.name == rhs.name && lhs.bundle == rhs.bundle && lhs.text.utf8.elementsEqual(rhs.text.utf8)
    }

    var valid: Bool {
        (bundle == nil || bundle?.wholeMatch(of: #/[0-9a-f]{64}/#) != nil) &&
            name.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9._-]{0,63}/#) != nil && !name.contains("..")
            && text.utf8.count <= 128 * 1024 && !text.utf8.contains { $0 < 32 && ![9, 10, 13].contains($0) }
            && !text.drop(while: { $0 == "\u{feff}" }).allSatisfy(\.isWhitespace)
    }

    static func validCatalog(_ entries: [Self]) -> Bool {
        entries.count <= 64 && Set(entries.map { $0.name.lowercased() }).count == entries.count &&
            entries.allSatisfy(\.valid) && entries.reduce(0) { $0 + $1.text.utf8.count } <= 256 * 1024
    }
}

/// A personal Bot owns a dedicated internal project. Its identity and display
/// name are the project's, so one manifest commit publishes the entire edit.
struct PersonalBotProfile: Codable, Equatable, Sendable {
    var description = ""
    var persona = ""
    var memory = ""
    var model = ""
    var permissionMode = "default"
    /// nil uses Code's catalog. An explicit empty list disables model-invoked skills.
    var skillNames: [String]? = nil
    var market: PersonalBotMarketInfo? = nil
    var revision = 1
    var privateSkills: [BotPrivateSkill] = []
    var delegationSources: [String]? = nil
    var voice: BotVoice? = nil
    var botAccess: BotAccess? = nil

    func permitsDelegation(from id: String) -> Bool { delegationSources?.contains(id) ?? true }

    mutating func changePrivateSkill(_ original: BotPrivateSkill?, to updated: BotPrivateSkill?) throws {
        guard original != nil || updated != nil,
              original.map({ privateSkills.contains($0) }) ?? true else { throw ProjectRepositoryError.invalidProjectData }
        guard original != updated else { return }
        var next = privateSkills.filter { $0 != original }
        if let updated { next.append(updated) }
        guard BotPrivateSkill.validCatalog(next) else { throw ProjectRepositoryError.invalidProjectData }
        privateSkills = next
        skillNames?.removeAll { $0 == original?.command || $0 == updated?.command }
    }

    static let maxSkills = 128
    static func validSkillName(_ name: String) -> Bool {
        !name.isEmpty && name.utf16.count <= 256 && !name.unicodeScalars.contains {
            $0.value < 32 || $0.value == 127 || $0.properties.isWhitespace
        }
    }

    func validationError(name: String) -> String? {
        fieldsValidationError(name: name) ?? market?.validationError()
    }

    func fieldsValidationError(name: String) -> String? {
        if botAccess?.valid == false { return String(localized: "bot_scope_invalid") }
        func singleLine(_ text: String, limit: Int) -> Bool {
            text.utf16.count <= limit && !text.utf8.contains { $0 < 32 || $0 == 127 }
        }
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return String(localized: "local_bot_name_required") }
        if !singleLine(name, limit: 80) { return String(localized: "local_bot_invalid_name") }
        if description.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 500 || description.utf8.contains(0) {
            return String(localized: "local_bot_invalid_description")
        }
        if persona.utf8.count > 64 * 1024 || persona.utf8.contains(0) { return String(localized: "local_bot_invalid_persona") }
        if memory.utf8.count > 128 * 1024 || memory.utf8.contains(0) { return String(localized: "local_bot_invalid_memory") }
        if !singleLine(model.trimmingCharacters(in: .whitespacesAndNewlines), limit: 256) {
            return String(localized: "local_bot_invalid_model")
        }
        if !["default", "auto", "acceptEdits"].contains(permissionMode) {
            return String(localized: "local_bot_invalid_permission")
        }
        if let skillNames,
           skillNames.count > Self.maxSkills || !skillNames.allSatisfy(Self.validSkillName)
            || Set(skillNames).count != skillNames.count {
            return String(localized: "local_bot_invalid_skills")
        }
        guard voice?.valid != false, BotPrivateSkill.validCatalog(privateSkills),
              !(skillNames ?? []).contains(where: { key in key.hasPrefix("private:") && !privateSkills.contains { $0.command == key } })
        else { return String(localized: "local_bot_invalid_skills") }
        if let ids = delegationSources, ids.count > 128 || Set(ids).count != ids.count ||
            !ids.allSatisfy({ UUID(uuidString: $0)?.uuidString.lowercased() == $0 }) {
            return String(localized: "local_bot_invalid_skills")
        }
        if market?.skills.isEmpty == false && skillNames == nil {
            return String(localized: "local_bot_invalid_skills")
        }
        if let skillNames, skillNames.contains(where: { name in
            name.hasPrefix("market:") && market?.skills.contains(where: { $0.command == name }) != true
        }) {
            return String(localized: "local_bot_invalid_skills")
        }
        return nil
    }

    func normalized(name: String, nextRevision: Int) throws -> Self {
        guard validationError(name: name) == nil, nextRevision > 0 else { throw ProjectRepositoryError.invalidProjectData }
        var result = self
        result.description = description.trimmingCharacters(in: .whitespacesAndNewlines)
        result.model = model.trimmingCharacters(in: .whitespacesAndNewlines)
        result.revision = nextRevision
        return result
    }
}

extension PersonalBotProfile {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        description = try values.decode(String.self, forKey: .description)
        persona = try values.decode(String.self, forKey: .persona)
        memory = try values.decode(String.self, forKey: .memory)
        model = try values.decode(String.self, forKey: .model)
        permissionMode = try values.decode(String.self, forKey: .permissionMode)
        // An explicit null must not turn a damaged restriction into unrestricted access.
        if values.contains(.skillNames) { skillNames = try values.decode([String].self, forKey: .skillNames) }
        voice = try values.decodeIfPresent(BotVoice.self, forKey: .voice)
        if values.contains(.botAccess) {
            let scope = try values.decode(BotAccess.self, forKey: .botAccess)
            guard scope.valid else { throw ProjectRepositoryError.invalidProjectData }
            botAccess = scope
        }
        if values.contains(.privateSkills) { privateSkills = try values.decode([BotPrivateSkill].self, forKey: .privateSkills) }
        if values.contains(.delegationSources) { delegationSources = try values.decode([String].self, forKey: .delegationSources) }
        if values.contains(.market) { market = try values.decode(PersonalBotMarketInfo.self, forKey: .market) }
        revision = try values.decode(Int.self, forKey: .revision)
    }
}

struct ProjectRecord: Identifiable, Codable, Equatable, Sendable {
    var id: String
    var name: String
    var storageKind: ProjectStorageKind
    var createdAt: Date
    var updatedAt: Date
    var sourceBookmark: ProjectExternalBookmark? = nil
    var lastSyncAt: Date? = nil
    var syncState: ProjectSyncState
    // Publish the review and state in the same atomic project manifest.
    var syncConflicts: [ProjectSyncConflict]?
    var directory: String
    var activeDirectory: String
    var additionalDirectories: [String]
    var modeMembership: Set<SessionMode>
    var personalBot: PersonalBotProfile?
    var visibleModes: Set<SessionMode> { modeMembership }

    init(
        id: String,
        name: String,
        storageKind: ProjectStorageKind,
        createdAt: Date,
        updatedAt: Date,
        sourceBookmark: ProjectExternalBookmark? = nil,
        lastSyncAt: Date? = nil,
        syncState: ProjectSyncState? = nil,
        directory: String? = nil,
        activeDirectory: String? = nil,
        additionalDirectories: [String] = [],
        modeMembership: Set<SessionMode> = [.code]
    ) {
        self.id = id
        self.directory = directory ?? "\(LXISHGuestPaths.workspace("projects"))/\(id)/workspace"
        self.activeDirectory = activeDirectory ?? self.directory
        self.additionalDirectories = additionalDirectories
        self.modeMembership = modeMembership
        self.name = name
        self.storageKind = storageKind
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.sourceBookmark = sourceBookmark
        self.lastSyncAt = lastSyncAt
        self.syncState = syncState ?? (storageKind == .internal ? .localOnly : .changesPending)
    }
}

struct SessionWorkspaceState: Codable, Equatable, Sendable {
    let sessionId: String
    let cwd: String
    let projectRoot: String
    let additionalDirectories: [String]
    let transcriptPath: String
}

struct ProjectWorkspace: Equatable, Sendable {
    let projectId: String
    let hostURL: URL
    let guestPath: String

    init(projectId: String, hostURL: URL, guestPath: String? = nil) {
        self.projectId = projectId
        self.hostURL = hostURL
        self.guestPath = guestPath ?? "\(LXISHGuestPaths.workspace("projects"))/\(projectId)/workspace"
    }
}

enum SessionDraftPolicy {
    // The engine stores a Chinese anchor, while the native index can still
    // contain a localized provisional title from a previous app language.
    static func isPlaceholder(_ title: String) -> Bool {
        switch title.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "", "新对话", "新對話", "New Conversation", "New conversation", "新しい会話", "새 대화": true
        default: false
        }
    }

    /// A catalog refresh can acknowledge a send while still reporting the
    /// engine's empty-session label. Keep the submitted title in that case.
    static func titleFallback(for title: String, hasUserTitle: Bool,
                              cached: ProjectSessionSummary?) -> ProjectSessionSummary? {
        guard !hasUserTitle, isPlaceholder(title), let cached,
              cached.hasUserTitle || (cached.messageCount > 0 && !isPlaceholder(cached.title)) else { return nil }
        return cached
    }
}

struct ProjectSessionSummary: Identifiable, Codable, Equatable, Sendable {
    var sessionId: String
    var title: String
    var hasUserTitle: Bool
    var messageCount: Int
    var relativeTime: String
    var updatedAt: Date
    var mode: SessionMode
    var isArchived: Bool
    var pendingCatalogConfirmation: Bool
    var workspaceDirectory: String?
    var originalProjectDirectory: String?
    var transcriptPath: String?

    init(
        sessionId: String,
        title: String,
        hasUserTitle: Bool = false,
        messageCount: Int,
        relativeTime: String,
        updatedAt: Date,
        mode: SessionMode = .code,
        isArchived: Bool = false,
        pendingCatalogConfirmation: Bool = false,
        workspaceDirectory: String? = nil,
        originalProjectDirectory: String? = nil,
        transcriptPath: String? = nil
    ) {
        self.sessionId = sessionId
        self.title = title
        self.hasUserTitle = hasUserTitle
        self.messageCount = messageCount
        self.relativeTime = relativeTime
        self.updatedAt = updatedAt
        self.mode = mode
        self.isArchived = isArchived
        self.pendingCatalogConfirmation = pendingCatalogConfirmation
        self.workspaceDirectory = workspaceDirectory
        self.originalProjectDirectory = originalProjectDirectory
        self.transcriptPath = transcriptPath
    }

    enum CodingKeys: String, CodingKey {
        case sessionId
        case title
        case hasUserTitle
        case messageCount
        case relativeTime
        case updatedAt
        case mode
        case isArchived
        case pendingCatalogConfirmation
        case workspaceDirectory, originalProjectDirectory, transcriptPath
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        title = try container.decode(String.self, forKey: .title)
        hasUserTitle = try container.decodeIfPresent(Bool.self, forKey: .hasUserTitle) ?? false
        messageCount = try container.decode(Int.self, forKey: .messageCount)
        relativeTime = try container.decode(String.self, forKey: .relativeTime)
        updatedAt = try container.decode(Date.self, forKey: .updatedAt)
        mode = try container.decode(SessionMode.self, forKey: .mode)
        isArchived = try container.decode(Bool.self, forKey: .isArchived)
        pendingCatalogConfirmation = try container.decode(Bool.self, forKey: .pendingCatalogConfirmation)
        workspaceDirectory = try container.decodeIfPresent(String.self, forKey: .workspaceDirectory)
        originalProjectDirectory = try container.decodeIfPresent(String.self, forKey: .originalProjectDirectory)
        transcriptPath = try container.decodeIfPresent(String.self, forKey: .transcriptPath)
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(sessionId, forKey: .sessionId)
        try container.encode(title, forKey: .title)
        if hasUserTitle { try container.encode(true, forKey: .hasUserTitle) }
        try container.encode(messageCount, forKey: .messageCount)
        try container.encode(relativeTime, forKey: .relativeTime)
        try container.encode(updatedAt, forKey: .updatedAt)
        try container.encode(mode, forKey: .mode)
        try container.encode(isArchived, forKey: .isArchived)
        try container.encode(pendingCatalogConfirmation, forKey: .pendingCatalogConfirmation)
        try container.encodeIfPresent(workspaceDirectory, forKey: .workspaceDirectory)
        try container.encodeIfPresent(originalProjectDirectory, forKey: .originalProjectDirectory)
        try container.encodeIfPresent(transcriptPath, forKey: .transcriptPath)
    }

    var id: String { sessionId }
    var modifiedAt: Date { updatedAt }
}

struct ProjectSyncFile: Codable, Equatable, Sendable {
    var relativePath: String
    var sha256: String
    var sizeBytes: Int64
}

struct ProjectSyncBaseline: Codable, Equatable, Sendable {
    var files: [String: ProjectSyncFile] = [:]
    var directoryIdentity: String?
    var workspaceIdentity: String?
    var pendingPaths: Set<String>?
}

struct ProjectSyncConflict: Identifiable, Codable, Equatable, Sendable {
    var projectId: String
    var relativePath: String
    var internalSha256: String?
    var externalSha256: String?
    var baselineSha256: String?
    var reviewID: UUID?

    var id: String { "\(projectId):\(relativePath)" }
}

struct ProjectSnapshot: Identifiable, Equatable, Sendable {
    var record: ProjectRecord
    var workspace: ProjectWorkspace
    var sourceWorkspace: ProjectWorkspace
    var sessions: [ProjectSessionSummary]

    init(record: ProjectRecord, workspace: ProjectWorkspace, sourceWorkspace: ProjectWorkspace? = nil, sessions: [ProjectSessionSummary]) {
        self.record = record
        self.workspace = workspace
        self.sourceWorkspace = sourceWorkspace ?? workspace
        self.sessions = sessions
    }

    var id: String { record.id }

    /// A session's current working directory can change without changing its Bot.
    var personalBotProjectID: String? { record.personalBot == nil ? nil : record.id }

    static func visible(_ projects: [ProjectSnapshot], in mode: SessionMode) -> [ProjectSnapshot] {
        projects.filter { $0.record.visibleModes.contains(mode) }
    }
}

enum ProjectOperationKind: String, Equatable, Sendable {
    case create
    case savePersonalBot
    case `import`
    case `switch`
    case refreshSessions
    case reimport
    case export
    case resolveConflicts
}

struct ProjectOperation: Equatable, Sendable {
    var kind: ProjectOperationKind
    var projectId: String? = nil
    var message: String
}

struct ProjectRepositoryState: Equatable, Sendable {
    var projects: [ProjectSnapshot] = []
    var activeProjectId: String? = nil
    var globalSessions: [ProjectSessionSummary] = []
    var projectIndexPresent = false
    var globalIndexPresent = false
    var loading: Bool = false
    var errorMessage: String? = nil

    var activeProject: ProjectSnapshot? {
        projects.first(where: { $0.record.id == activeProjectId })
    }
}

struct ProjectActiveSelectionRollback: Equatable, Sendable {
    var previousProjectId: String?
}

enum ProjectConflictResolution: String, Equatable, Sendable {
    case keepInternal
    case keepExternal
}

struct ProjectSyncResult: Equatable, Sendable {
    var project: ProjectSnapshot
    var conflicts: [ProjectSyncConflict]
    var copiedFiles: Int
    var skippedFiles: Int
}

enum ProjectSyncDirection: Sendable {
    case externalToInternal
    case internalToExternal
}

enum ProjectSyncAction: Sendable {
    case conflict
    case copyExternal
    case copyInternal
    case deleteExternal
    case deleteInternal
    case updateBaseline
    case removeBaseline
    case skip
}

func decideProjectSyncAction(
    direction: ProjectSyncDirection,
    resolution: ProjectConflictResolution?,
    baselineSha256: String?,
    externalSha256: String?,
    internalSha256: String?,
    uncertain: Bool = false
) -> ProjectSyncAction {
    let hasBaseline = baselineSha256 != nil
    let externalChanged = externalSha256 != baselineSha256
    let internalChanged = internalSha256 != baselineSha256
    let bothChangedConflict =
        externalSha256 != nil &&
        internalSha256 != nil &&
        externalChanged &&
        internalChanged &&
        externalSha256 != internalSha256
    let deleteConflict =
        hasBaseline &&
        ((externalSha256 == nil && internalSha256 != nil && internalChanged) ||
         (internalSha256 == nil && externalSha256 != nil && externalChanged))

    if bothChangedConflict || deleteConflict || (uncertain && externalSha256 != internalSha256) {
        return switch (direction, resolution) {
        case (.externalToInternal, .some(.keepExternal)):
            externalSha256 == nil ? .deleteInternal : .copyExternal
        case (.internalToExternal, .some(.keepInternal)):
            internalSha256 == nil ? .deleteExternal : .copyInternal
        case (_, .none): .conflict
        default: .skip
        }
    }

    if externalSha256 != nil, externalSha256 == internalSha256 {
        return .updateBaseline
    }

    switch direction {
    case .externalToInternal:
        switch (externalSha256, internalSha256, baselineSha256, externalChanged, internalChanged) {
        case (.none, .none, .some, _, _):
            return .removeBaseline
        case (.none, .some, .some, _, false):
            return .deleteInternal
        case (.none, .some, .none, _, _):
            return .skip
        case (.none, .none, .none, _, _):
            return .skip
        case (.some, .none, _, _, _):
            return .copyExternal
        case (.some, .some, _, true, false):
            return .copyExternal
        case (.some, .some, _, false, true):
            return .skip
        default:
            return externalSha256 == internalSha256 ? .updateBaseline : .skip
        }
    case .internalToExternal:
        switch (internalSha256, externalSha256, baselineSha256, internalChanged, externalChanged) {
        case (.none, .none, .some, _, _):
            return .removeBaseline
        case (.none, .some, .some, _, false):
            return .deleteExternal
        case (.none, .some, .none, _, _):
            return .skip
        case (.none, .none, .none, _, _):
            return .skip
        case (.some, .none, _, _, _):
            return .copyInternal
        case (.some, .some, _, true, false):
            return .copyInternal
        case (.some, .some, _, false, true):
            return .skip
        default:
            return externalSha256 == internalSha256 ? .updateBaseline : .skip
        }
    }
}
