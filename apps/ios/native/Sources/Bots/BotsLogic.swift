import Foundation

/// The snapshot uses app-owned values so its logic and storage can run without the engine bindings.
enum BotsStatus: String, Codable, Sendable { case idle, running, requiresAction, dormant }
enum BotsPendingAction: String, Codable, Sendable { case permission, question, computerAccess }

struct BotsChat: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var title: String = ""
    var status: BotsStatus = .idle
    var pendingAction: BotsPendingAction?
}

struct BotsItem: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var name: String = ""
    var description: String = ""
    var status: BotsStatus = .idle
    var waitingThreads: Int = 0
    var lastActivityAtMs: UInt64?
    var chats: [BotsChat]?
}

struct BotsSnapshot: Codable, Equatable, Sendable {
    var uid: String
    var hostID: String
    var savedAtMs: UInt64
    var bots: [BotsItem]
}

enum BotsLogic {
    static let firstChats = 5
    static let maxHosts = 20
    static let maxBots = 100
    static let maxChats = 50
    static let connectionGrace: Duration = .seconds(60)

    struct Host: Equatable, Sendable {
        var id: String
        var name: String = ""
        var online = false
        var paired = false
        var lastSeenMs: UInt64 = 0
    }
    struct ChatWindow: Equatable {
        var shown: Int
        var hidden: Int
        var showMore: Bool
        var showLess: Bool
    }
    enum Live: Equatable { case unknown, unavailable, bots(Int) }
    enum Kind: String { case loading, unavailable, noBots, bots, connectToLoad, offlineNoSnapshot, notPaired }
    enum Source: String { case live, cached, none }
    enum Note: String { case savedNote, offlineChatsNote }
    struct HostBody: Equatable {
        var kind: Kind
        var source: Source
        var dimmed = false
        var actionable = false
        var notes: [Note] = []
    }

    static func chatWindow(total: Int, expanded: Bool, first: Int = firstChats) -> ChatWindow {
        let total = max(0, total), first = max(0, first)
        let shown = expanded ? total : min(total, first)
        return ChatWindow(shown: shown, hidden: total - shown,
                          showMore: !expanded && total > shown, showLess: expanded && total > first)
    }

    static func compareNames(_ a: String, _ b: String) -> ComparisonResult {
        a.compare(b, options: [.numeric, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    }
    static func sortBots(_ bots: [BotsItem]) -> [BotsItem] {
        bots.sorted { a, b in
            if a.lastActivityAtMs != b.lastActivityAtMs, (a.lastActivityAtMs ?? 0) != (b.lastActivityAtMs ?? 0) {
                return (a.lastActivityAtMs ?? 0) > (b.lastActivityAtMs ?? 0)
            }
            let name = compareNames(a.name, b.name)
            return name == .orderedSame ? a.id < b.id : name == .orderedAscending
        }
    }
    /// Desktop BotsSidebar searches names and the loaded titles of expanded Bots.
    /// A name match keeps every conversation. Searching never expands or dials a host.
    static func searched(_ bots: [BotsItem], query: String, untitled: String, expanded: (String) -> Bool) -> [BotsItem] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return bots }
        return bots.compactMap { bot in
            if bot.name.localizedCaseInsensitiveContains(term) { return bot }
            guard expanded(bot.id), let chats = bot.chats else { return nil }
            let hits = chats.filter { chat in
                let title = chat.title.trimmingCharacters(in: .whitespacesAndNewlines)
                return (title.isEmpty ? untitled : title).localizedCaseInsensitiveContains(term)
            }
            guard !hits.isEmpty else { return nil }
            var result = bot
            result.chats = hits
            return result
        }
    }
    static func sortHosts(_ hosts: [Host], connectedHostID: String?) -> [Host] {
        hosts.sorted { a, b in
            if (a.id == connectedHostID) != (b.id == connectedHostID) { return a.id == connectedHostID }
            if a.online != b.online { return a.online }
            if a.lastSeenMs != b.lastSeenMs { return a.lastSeenMs > b.lastSeenMs }
            let name = compareNames(a.name, b.name)
            return name == .orderedSame ? a.id < b.id : name == .orderedAscending
        }
    }
    static func hostBody(connected: Bool, online: Bool, paired: Bool, live: Live, snapshotBots: Int?) -> HostBody {
        if connected {
            let kind: Kind
            switch live {
            case .unknown: kind = .loading
            case .unavailable: kind = .unavailable
            case .bots(let n): kind = n > 0 ? .bots : .noBots
            }
            return HostBody(kind: kind, source: .live, actionable: true)
        }
        if paired, let count = snapshotBots {
            let rows = count > 0
            return HostBody(kind: rows ? .bots : .noBots, source: .cached, dimmed: rows, actionable: online,
                            notes: [.savedNote] + (rows && !online ? [.offlineChatsNote] : []))
        }
        return HostBody(kind: !online ? .offlineNoSnapshot : !paired ? .notPaired : .connectToLoad,
                        source: .none, actionable: online)
    }
    static func applyBots(prior: BotsSnapshot?, uid: String, hostID: String, bots: [BotsItem], nowMs: UInt64) -> BotsSnapshot {
        let previous = prior.flatMap { $0.uid == uid && $0.hostID == hostID ? $0 : nil }
        let chats = Dictionary(previous?.bots.map { ($0.id, $0.chats) } ?? [], uniquingKeysWith: { _, b in b })
        let items = bots.prefix(maxBots).map { bot in
            var item = bot
            item.chats = chats[bot.id] ?? nil
            return item
        }
        return BotsSnapshot(uid: uid, hostID: hostID, savedAtMs: nowMs, bots: items)
    }
    static func applyChats(prior: BotsSnapshot?, botID: String, chats: [BotsChat], nowMs: UInt64) -> BotsSnapshot? {
        guard var snapshot = prior, let index = snapshot.bots.firstIndex(where: { $0.id == botID }) else { return prior }
        snapshot.bots[index].chats = Array(chats.prefix(maxChats))
        snapshot.savedAtMs = nowMs
        return snapshot
    }
    static func evictHosts(_ snapshots: [BotsSnapshot]) -> [BotsSnapshot] {
        Array(snapshots.sorted {
            $0.savedAtMs == $1.savedAtMs ? $0.hostID < $1.hostID : $0.savedAtMs > $1.savedAtMs
        }.prefix(maxHosts))
    }
    static func autoConnectTarget(signedIn: Bool, connectedHostID: String?, lastHostID: String?, hosts: [Host]) -> String? {
        guard signedIn, connectedHostID == nil, let lastHostID,
              hosts.contains(where: { $0.id == lastHostID && $0.online && $0.paired }) else { return nil }
        return lastHostID
    }
}

#if canImport(harness_runtimeFFI)
extension BotsLogic.Host {
    init(_ host: RemoteHostFfi) {
        self.init(id: host.hostId, name: host.name, online: host.online, paired: host.paired, lastSeenMs: host.lastSeenMs)
    }
}
extension BotsItem {
    init(_ bot: RemoteBotSummaryFfi) {
        self.init(id: bot.botId, name: bot.name, description: bot.description,
                  status: bot.status == .running ? .running : bot.status == .requiresAction ? .requiresAction : .idle,
                  waitingThreads: Int(bot.waitingThreads), lastActivityAtMs: bot.lastActivityAtMs)
    }
}
extension BotsChat {
    init(_ chat: RemoteSessionSummaryFfi) {
        let status: BotsStatus = switch chat.status {
        case .running: .running
        case .requiresAction: .requiresAction
        case .dormant: .dormant
        case .idle: .idle
        }
        let pending: BotsPendingAction? = switch chat.pendingAction {
        case .permission: .permission
        case .question: .question
        case .computerAccess: .computerAccess
        case nil: nil
        }
        self.init(id: chat.sessionId, title: chat.title, status: status, pendingAction: pending)
    }
}
#endif

/// The directory owner observes project, ownership and presentation changes.
/// Search only sees the resulting display rows, never a store or admission index.
struct PersonalBotDirectorySnapshot {
    let ready: Bool
    let rows: [PersonalBotRow]

    @MainActor
    init(store: ProjectStore, presentation: SessionListPresentation? = nil) {
        let index = store.sessionListingIndex()
        ready = index != nil
        rows = PersonalBotRow.list(store.projects, index: index, presentation: presentation)
    }

    func matching(_ query: String) -> [PersonalBotRow] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return rows }
        return rows.filter { row in
            row.project.record.name.localizedStandardContains(term)
                || row.profile.description.localizedStandardContains(term)
                || row.chats.contains { $0.title.localizedStandardContains(term) }
        }
    }
}

/// Project ownership is checked before a title can be shown or found by search.
struct PersonalBotRow: Identifiable {
    let project: ProjectSnapshot
    let profile: PersonalBotProfile
    let chats: [ProjectSessionSummary]
    let statuses: [String: RecentStatus]
    let status: RecentStatus
    var id: String { project.id }

    @MainActor
    static func list(_ projects: [ProjectSnapshot], index: SessionCatalogOwnership.ListingIndex?,
                     presentation: SessionListPresentation? = nil) -> [Self] {
        guard let index else { return [] }
        return projects.compactMap { project -> Self? in
            guard let profile = project.record.personalBot, project.record.storageKind == .internal else { return nil }
            let scope = ConversationScope.project(project.id)
            let cached = project.sessions.filter { row in
                guard !row.isArchived, let path = row.transcriptPath, (path as NSString).isAbsolutePath else { return false }
                return index.allows(row.id, in: scope, mode: row.mode)
            }
            let history = Dictionary(grouping: cached, by: \.mode).flatMap { mode, sessions in
                presentation?.rows(live: [], cached: sessions, scope: scope, mode: mode)
                    ?? WorkspaceGroupBuilder.visibleRows(WorkspaceGroupBuilder.mergedSessionRows(live: [], cached: sessions),
                                                          mode: mode, keep: { _ in false }, preview: { _ in nil })
            }
            let titles = Dictionary(history.map { ($0.id, $0.displayTitle) }, uniquingKeysWith: { first, _ in first })
            var statuses: [String: RecentStatus] = [:]
            var status = RecentStatus.idle
            let chats = cached.compactMap { row -> ProjectSessionSummary? in
                guard let title = titles[row.id] else { return nil }
                var visible = row
                visible.title = title
                if let activity = presentation?.host.status(sessionID: row.id) {
                    statuses[row.id] = activity
                    if activity == .awaitingConfirmation || status == .idle { status = activity }
                }
                return visible
            }.sorted { $0.updatedAt == $1.updatedAt ? $0.id < $1.id : $0.updatedAt > $1.updatedAt }
            return Self(project: project, profile: profile, chats: chats, statuses: statuses, status: status)
        }.sorted {
            let left = $0.chats.first?.updatedAt ?? $0.project.record.createdAt
            let right = $1.chats.first?.updatedAt ?? $1.project.record.createdAt
            if left != right { return left > right }
            let order = $0.project.record.name.localizedStandardCompare($1.project.record.name)
            return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
        }
    }
}

/// Desktop /create-bot proposals can supply only text. Permission, account,
/// model and workspace choices always start with the native form's defaults.
struct PersonalBotProposal: Equatable, Sendable {
    let name: String
    let description: String
    let persona: String
    var profile: PersonalBotProfile { PersonalBotProfile(description: description, persona: persona) }

    static func parse(_ source: String) -> Self? {
        guard source.utf16.count <= 100_000,
              let object = try? JSONSerialization.jsonObject(with: Data(source.utf8)) as? [String: Any],
              object.count == 4, let version = object["schemaVersion"] as? NSNumber,
              CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
              let name = object["name"] as? String, let description = object["description"] as? String,
              let persona = object["persona"] as? String else { return nil }
        // Foundation tolerates a trailing comma in an object. Desktop JSON.parse rejects it.
        let whitespace = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{feff}"))
        guard source.trimmingCharacters(in: whitespace).dropLast().last(where: { !$0.isWhitespace }) != ",",
              !persona.trimmingCharacters(in: whitespace).isEmpty else { return nil }
        let proposal = Self(name: name.trimmingCharacters(in: whitespace),
                            description: description.trimmingCharacters(in: whitespace), persona: persona)
        return proposal.profile.validationError(name: proposal.name) == nil ? proposal : nil
    }
}

/// A project-only skill in the current conversation does not belong to a new Bot.
/// Unavailable selections remain removable without silently changing the profile.
enum BotSkillFilter: String, CaseIterable {
    case all, selected, available, missing, `private`, market, user, bundled, managed, plugin

    var label: String {
        switch self {
        case .all: String(localized: "bot_tasks_all")
        case .selected: String(localized: "bot_catalog_selected")
        case .available: String(localized: "bot_catalog_available")
        case .missing: String(localized: "skills_unavailable")
        case .private: String(localized: "local_bot_private_skills")
        case .market: String(localized: "bot_catalog_market")
        case .user: String(localized: "skills_source_user")
        case .bundled: String(localized: "skills_source_bundled")
        case .managed: String(localized: "skills_source_managed")
        case .plugin: String(localized: "skills_source_plugin")
        }
    }
}

struct PersonalBotSkills {
    let available: Set<String>
    let selected: Set<String>
    let names: [String]
    private let metadata: [String: (source: BotSkillFilter, description: String)]

    init(commands: some Sequence<ConversationSlashCommand>, selected: [String], marketSkills: [String] = []) {
        let sources: Set<String> = ["user", "managed", "bundled", "plugin"]
        var details: [String: (source: BotSkillFilter, description: String)] = [:]
        for command in commands {
            guard !command.hidden, sources.contains(command.source), let source = BotSkillFilter(rawValue: command.source),
                  !command.name.hasPrefix("market:"), !command.name.hasPrefix("private:"),
                  PersonalBotProfile.validSkillName(command.name), details[command.name] == nil,
                  command.sourceNameCodeUnits.map({ command.name.utf16.elementsEqual($0) }) ?? true
            else { continue }
            let menu = command.menuDescription?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            details[command.name] = (source, String((menu.isEmpty ? command.description : menu).prefix(300)))
        }
        metadata = details
        available = Set(details.keys).union(marketSkills)
        self.selected = Set(selected)
        names = available.union(self.selected).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }

    func source(_ name: String) -> BotSkillFilter {
        guard available.contains(name) else { return .missing }
        if name.hasPrefix("private:") { return .private }
        if name.hasPrefix("market:") { return .market }
        return metadata[name]?.source ?? .available
    }

    func detail(_ name: String) -> String {
        let label = source(name).label
        guard let text = metadata[name]?.description, !text.isEmpty else { return label }
        return label + " · " + text
    }

    func matching(_ query: String, filter: BotSkillFilter = .all) -> [String] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if term.isEmpty && filter == .all { return names }
        let labels = Dictionary(uniqueKeysWithValues: BotSkillFilter.allCases.map { ($0, $0.label) })
        return names.filter { name in
            let origin = source(name)
            switch filter {
            case .all: break
            case .selected: guard selected.contains(name) else { return false }
            case .available: guard available.contains(name) else { return false }
            default: guard filter == origin else { return false }
            }
            return term.isEmpty || name.localizedStandardContains(term) || origin.rawValue.localizedStandardContains(term)
                || labels[origin]?.localizedStandardContains(term) == true
                || metadata[name]?.description.localizedStandardContains(term) == true
        }
    }

    /// Private and imported market commands still require individual owner review.
    func additions(_ visible: [String]) -> [String] {
        visible.filter { metadata[$0] != nil && !selected.contains($0) }
    }
}
