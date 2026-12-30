import CoreGraphics
import FirebaseAuth
import FirebaseFirestore
import Foundation
import Observation

private struct TeamBotList: Decodable {
    let bots: [TeamBotCard]
    let nextCursor: String?
}
private struct TeamBotAck: Decodable {}
private struct TeamUploadedPartsAck: Decodable { let index: Int }
private struct TeamTaskList: Decodable, Sendable { let tasks: [TeamTask]; let next: String? }
private struct TeamTaskCancellation: Decodable, Sendable { let taskId: String; let state: String }
private struct TeamAutoReplyAck: Decodable, Sendable { let revision: Int }
private struct TeamBotScopeAck: Decodable, Sendable { let revision: Int }
private struct TeamMessageAck: Decodable, Sendable { let lastReadSeq: Int?; let conversationId: String? }
private struct TeamDirectoryReads: Decodable, Sendable { let states: [TeamDirectoryReadState] }
struct TeamPostPage: Decodable, Sendable {
    let root: TeamMessage
    let replies: [TeamMessage]
    let next: Int?

    /// A refreshed first page may be disjoint from previously loaded replies after a reconnect.
    func continuation(previousIDs: Set<String>, previousNext: Int?, loadingOlder: Bool) -> Int? {
        guard let next else { return nil }
        if loadingOlder || previousIDs.isDisjoint(with: replies.map(\.id)) { return next }
        return previousNext
    }
}

enum TeamNotificationDestination: Equatable {
    case post(String)
    case timeline(first: Int?)

    init?(message: TeamMessage, kind: String, alreadyLoaded: Bool) {
        guard message.recalled != true else { return nil }
        if kind == "channel", let root = message.discussionRoot { self = .post(root) }
        else { self = .timeline(first: alreadyLoaded ? nil : TeamNotificationWindow.firstSequence(around: message.seq)) }
    }
}

struct TeamNotificationWindow: Equatable {
    static let width = 50
    let first: Int
    let messages: [TeamMessage]

    static func firstSequence(around seq: Int) -> Int { max(1, seq - width / 2) }
}

final class TeamMessageRedirectPolicy: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

struct TeamOutboxRow: Identifiable {
    let intent: TeamMessageIntent
    let acknowledged: Bool
    var id: String { intent.id }
}

struct TeamMessageEchoes {
    private var byConversation: [String: [TeamMessageIntent]] = [:]

    mutating func accept(_ intent: TeamMessageIntent, messages: [TeamMessage], uid: String) {
        guard intent.operation == "create",
              !messages.contains(where: { $0.id == intent.messageId && $0.author.isUser(uid) }) else { return }
        byConversation[intent.conversationId, default: []].append(intent)
    }

    mutating func confirm(_ conversationId: String, messages: [TeamMessage], uid: String) {
        guard let waiting = byConversation[conversationId] else { return }
        let confirmed = Self.ownIDs(messages, uid: uid)
        let remaining = waiting.filter { !confirmed.contains($0.messageId) }
        if remaining.isEmpty { byConversation.removeValue(forKey: conversationId) }
        else if remaining.count != waiting.count { byConversation[conversationId] = remaining }
    }

    mutating func retain(_ conversationIDs: Set<String>) {
        byConversation = byConversation.filter { conversationIDs.contains($0.key) }
    }

    func visible(_ conversationId: String, pending: [TeamMessageIntent], messages: [TeamMessage], uid: String) -> [TeamOutboxRow] {
        let waiting = byConversation[conversationId] ?? []
        let queued = pending.filter { $0.conversationId == conversationId }
        guard !waiting.isEmpty || !queued.isEmpty else { return [] }
        let confirmed = Self.ownIDs(messages, uid: uid)
        let accepted = Set(waiting.map(\.id))
        return waiting.filter { !confirmed.contains($0.messageId) }.map { TeamOutboxRow(intent: $0, acknowledged: true) } +
            queued.filter { !accepted.contains($0.id) && ($0.error != nil || $0.operation != "create" || !confirmed.contains($0.messageId)) }
                .map { TeamOutboxRow(intent: $0, acknowledged: false) }
    }

    private static func ownIDs(_ messages: [TeamMessage], uid: String) -> Set<String> {
        Set(messages.lazy.filter { $0.author.isUser(uid) }.map(\.id))
    }
}

struct TeamDirectoryIndex {
    let members: [TeamMember]
    let bots: [TeamBotCard]
    let memberNames: [Data: String]
    let botsByID: [String: TeamBotCard]

    init(members: [TeamMember], bots: [TeamBotCard]) {
        self.members = members
        self.bots = bots
        memberNames = Dictionary(members.lazy.map { ($0.uidBytes, $0.displayName) }, uniquingKeysWith: { first, _ in first })
        botsByID = Dictionary(bots.lazy.map { ($0.sharedBotId, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

struct TeamTaskIndex {
    let tasks: [TeamTask]
    let outbox: [TeamMessageIntent]
    let tasksByID: [String: TeamTask]
    let pendingWaits: Set<String>

    init(tasks: [TeamTask], outbox: [TeamMessageIntent]) {
        self.tasks = tasks
        self.outbox = outbox
        tasksByID = Dictionary(tasks.lazy.map { ($0.taskId, $0) }, uniquingKeysWith: { first, _ in first })
        pendingWaits = Set(outbox.lazy.compactMap(\.waitId))
    }
}

struct TeamTranscriptIndex {
    let messages: [TeamMessage]
    let messagesByID: [String: TeamMessage]
    let messagesByWait: [String: [TeamMessage]]
    let streamMessages: [StreamMessage]

    init(_ messages: [TeamMessage]) {
        self.messages = messages
        var byID = [String: TeamMessage](minimumCapacity: messages.count)
        var byWait: [String: [TeamMessage]] = [:]
        var stream: [StreamMessage] = []
        stream.reserveCapacity(messages.count)
        for message in messages {
            if byID[message.id] == nil { byID[message.id] = message }
            if let waitID = message.waitId { byWait[waitID, default: []].append(message) }
            stream.append(StreamMessage(message))
        }
        messagesByID = byID
        messagesByWait = byWait
        streamMessages = stream
    }
}

/// The ID pages include empty conversations. The activity window can overlap
/// them, and an exact membership query owns the currently open thread.
struct TeamConversationDirectory {
    static let limit = 50
    enum Window: Hashable {
        case ids(Int), recent, exact(String)
    }
    struct Page {
        let rows: [TeamMessageConversation]
        let documentIDs: [String] // Includes DMs hidden by the Teams UI.
        let cached: Bool
        var cursor: String? { documentIDs.count == limit ? documentIDs.last : nil }
    }

    private(set) var pages: [Window: Page] = [:]
    var recentAvailable = true
    var needsRecent: Bool { recentAvailable && pages[.ids(0)]?.cursor != nil }
    var ready: Bool { pages[.ids(0)] != nil }
    var fromServer: Bool {
        pages[.ids(0)]?.cached == false && (!needsRecent || pages[.recent]?.cached == false)
    }
    var pageCount: Int {
        var count = 0
        while pages[.ids(count)] != nil { count += 1 }
        return count
    }
    var nextCursor: String? { pages[.ids(pageCount - 1)]?.cursor }
    var complete: Bool {
        ready && nextCursor == nil && (0..<pageCount).allSatisfy { pages[.ids($0)]?.cached == false }
    }

    var confirmedIDs: Set<String> {
        var ids = Set<String>()
        for page in pages.values where !page.cached {
            for row in page.rows where !denied(row.id) { ids.insert(row.id) }
        }
        return ids
    }

    /// A live insertion or deletion changes every subsequent startAfter boundary.
    /// Retire those listeners before requesting the new cursor chain.
    mutating func receive(_ page: Page, for window: Window) -> [Window] {
        let previous = pages.updateValue(page, forKey: window)
        guard case .ids(let index) = window else { return [] }
        let obsolete = pages.keys.filter {
            if case .ids(let later) = $0 { return later > index && previous?.cursor != page.cursor }
            return $0 == .recent && !needsRecent
        }
        for key in obsolete { pages.removeValue(forKey: key) }
        return Array(obsolete)
    }

    mutating func remove(_ key: Window) { pages.removeValue(forKey: key) }

    func resolved(_ id: String) -> Bool { pages[.exact(id)]?.cached == false }
    func denied(_ id: String) -> Bool { resolved(id) && pages[.exact(id)]?.rows.isEmpty == true }

    func rows(previous: [TeamMessageConversation], selected: String, uid: String) -> [TeamMessageConversation] {
        let old = Dictionary(uniqueKeysWithValues: previous.map { ($0.id, $0) })
        var rows: [TeamMessageConversation] = []
        var seen = Set<String>()
        // Exact server answers override both lists. An empty cached query proves nothing.
        let exact = pages.keys.filter { if case .exact = $0 { return true }; return false }
        let windows = Array(exact) + [.recent] + (0..<pageCount).map(Window.ids)
        for cached in [false, true] {
            for key in windows {
                guard let page = pages[key], page.cached == cached else { continue }
                for row in page.rows where !denied(row.id) && seen.insert(row.id).inserted {
                    let previous = old[row.id]
                    let sameAdmission = previous?.channelGeneration(for: uid) == row.channelGeneration(for: uid)
                    rows.append(row.merging(sameAdmission ? previous : nil))
                }
            }
        }
        if !selected.isEmpty, !seen.contains(selected), !resolved(selected), let retained = old[selected] {
            rows.append(retained)
        }
        return rows
    }
}

@MainActor @Observable
final class TeamMessagingModel {
    private struct VisualizationCard: Hashable, Sendable {
        let conversation: String
        let message: String
        let version: String
    }
    @ObservationIgnored private var visibleVisualizations: [VisualizationCard: Int] = [:]
    let visualizationBundles = TeamVisualizationTransfer.BundleCache()
    @ObservationIgnored private var visualizationChecks: [String: Task<[VisualizationCard: Bool], Error>] = [:]
    @ObservationIgnored private var visualizationLeases: [String: (until: ContinuousClock.Instant, results: [VisualizationCard: Bool])] = [:]

    static let conversationFields: Set<String> = ["kind", "title", "participants", "lastSeq", "lastChangeSeq", "lastMessage", "sharedBotId", "autoReply", "botScopes",
                                                   "memberUids", "description", "channelGrants", "posting", "channelMemberGenerations", "inviteRevision", "applicationRevision"]
    private static let messageFields: Set<String> = ["seq", "author", "kind", "text", "replyTo", "createdAt", "editedAt", "recalled", "changeSeq", "changeId", "mentions", "mentionEntities", "formats", "targets", "taskId", "taskIds", "artifactId", "waitId", "approval", "decision", "resourceRef", "resourceGrant", "visualization", "attachments", "readFiles", "voiceReply", "channelPost", "postId", "postStats", "chatScheduleId"]
    private var deniedThreads: [String: Int] = [:]
    @ObservationIgnored var onThreadDenied: ((String) -> Void)?
    private(set) var cache: TeamMessageProjection?
    private var messageEchoes = TeamMessageEchoes()
    @ObservationIgnored private var acceptedOutbox = Set<String>()
    @ObservationIgnored private var indexedDirectory: TeamDirectoryIndex?
    @ObservationIgnored private var indexedTasks: TeamTaskIndex?
    @ObservationIgnored private var indexedTranscript: TeamTranscriptIndex?
    @ObservationIgnored private var indexedDestinations: (source: [TeamMessageConversation], targets: [TeamMessageConversation])?
    private(set) var offline = true
    private(set) var error = ""
    private(set) var revoked = false
    private(set) var bots: [TeamBotCard] = []
    /// The Bot list has been fetched at least once for this team.
    private(set) var botsLoaded = false
    /// The last fetch of the Bot list failed, so Bot availability is unknown.
    private(set) var botsUnverified = false
    private(set) var tasks: [TeamTask] = []
    private(set) var artifact: TeamArtifact?
    /// Why the Bot of a Bot DM stayed silent, by task: the rows of the Bot's auto-reply log, read for the person who maintains the Bot and for nobody else (`loadTriageReasons`).
    private(set) var triageReasons: [String: TeamTriageItem] = [:]
    /// The tasks whose reason was already looked for, found or not: a task is looked for once.
    @ObservationIgnored private var triageLooked: Set<String> = []
    var selected = ""
    private(set) var conversationDataRevision = 0
    /// Called once when access to this team is lost (revoked membership, rejected session): the owner of the
    /// model re-reads the team list, which is the authority on what is left.
    @ObservationIgnored var onRevoked: (() -> Void)?
    @ObservationIgnored private var lifecycle = 0
    @ObservationIgnored private var running = false
    @ObservationIgnored private var again = false
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    private var retryDelay = 1.0
    private var retryViewerRefresh = false
    @ObservationIgnored private var deadline: Task<Void, Never>?
    @ObservationIgnored private var directory = TeamConversationDirectory()
    @ObservationIgnored private var directoryListeners: [TeamConversationDirectory.Window: (token: UUID, registration: ListenerRegistration)] = [:]
    @ObservationIgnored private var pageCursors: [Int: String] = [:]
    @ObservationIgnored private var requestedPages = 1
    @ObservationIgnored private var lookup: String?
    private(set) var directoryRevision = 0
    private(set) var hasMoreConversations = false
    private(set) var loadingMoreConversations = false
    @ObservationIgnored private var messageListener: ListenerRegistration?
    @ObservationIgnored private var memberListener: ListenerRegistration?
    @ObservationIgnored private var signalListener: ListenerRegistration?
    @ObservationIgnored private var readListener: ListenerRegistration?
    private let directoryReads = TeamDirectoryReadCache()
    @ObservationIgnored private var directoryReadAuthority: Int?
    @ObservationIgnored private var directoryReadTask: Task<Void, Never>?
    @ObservationIgnored private var directoryReadsUnsupported = false
    @ObservationIgnored private var directoryReadSignal = 0
    @ObservationIgnored private var changesListener: ListenerRegistration?
    @ObservationIgnored private var applyingChanges: Task<Void, Never>?
    @ObservationIgnored private var window = TeamMessageWindow()
    @ObservationIgnored private var historyUpdates: [String: TeamMessage] = [:]
    @ObservationIgnored private var consumedChanges: (conversation: String, sequence: Int)?
    @ObservationIgnored private var selectedRevision = 0
    @ObservationIgnored private var chatScheduleCommands = TeamChatScheduleCommands()
    private(set) var loadingOlder = false
    private(set) var hasOlderMessages = false
    private(set) var hasLaterMessages = false
    private static let messagePageSize = 50
    @ObservationIgnored private var directoryCached = true
    @ObservationIgnored private var messagesCached = true
    @ObservationIgnored private var verifyRecovery = false
    @ObservationIgnored private var recoveryTask: Task<Void, Never>?
    @ObservationIgnored private var recoveryListener: ListenerRegistration?
    @ObservationIgnored private var recoveryTicket: UUID?
    private var membershipReady = false
    /// The first directory snapshot of this run has arrived.
    private(set) var directoryReady = false
    /// The initial directory windows came from the server. Only an exact query can revoke a selected chat.
    private(set) var directoryFromServer = false
    /// Counts the service's Bot change signals (a Bot, its tasks or its shared list changed). An open list reads itself again on each.
    private(set) var botSignals = 0
    /// The selected conversation waits for its server-backed read document before placing the divider.
    private(set) var readsPending: Set<String> = []
    /// Bumped whenever the listeners are torn down or re-created, so a callback already queued by a removed
    /// listener can tell it is stale.
    @ObservationIgnored private var watchGeneration = 0
    @ObservationIgnored private var listenerRetryTask: Task<Void, Never>?
    @ObservationIgnored private var listenerRetry = TeamsWorkspace.ListenerRetry()
    private var botsDirty = true
    /// The listeners were stopped by a failure; a good refresh must not hide the error until `reconnect()`.
    @ObservationIgnored private var listenersFailed = false
    @ObservationIgnored private var authListener: AuthStateDidChangeListenerHandle?
    private(set) var uid = ""
    private var teamId = ""
    private var generation = 0
    private var active = false
    @ObservationIgnored private var pathMonitor: ConnectivityMonitor?
    private var viewing = false
    private var viewEpoch = 0
    private var managedOutbox = false
    @ObservationIgnored var onIdle: (() -> Void)?
    @ObservationIgnored var onQueueChanged: (() -> Void)?
    @ObservationIgnored var onDelivery: ((TeamMessageIntent) -> Void)?
    @ObservationIgnored var onConversationCreated: ((String) -> Void)?
    @ObservationIgnored var onConversationDenied: ((TeamMessageIntent) -> Void)?
    private var artifactNeedsValidation = false
    private let auth: Auth
    private let originalDB: Firestore
    private var db: Firestore { AccountFirestoreCache.resolve(originalDB) }
    private let apiRoot: URL
    private let session = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)
    /// Small copies of the pictures shown in the stream, by attachment id. In memory only, emptied when the team is closed or lost.
    @ObservationIgnored private let pictures = TeamThumbnailCache()
    @ObservationIgnored private let thumbnailBudget = TeamThumbnailBudget()

    init(apiRoot: URL = TeamsApiOrigin.endpoint("v1/teams/messages"), auth: Auth = Auth.auth(), db: Firestore = Firestore.firestore()) {
        self.apiRoot = apiRoot; self.auth = auth; self.originalDB = db
        AccountFirestoreCache.observe(db, self) { $0.reconnect() }
    }

    func start(uid: String, team: TeamSummary) {
        start(uid: uid, scope: .init(teamId: team.id, generation: team.generation))
        resumeViewing()
    }

    func start(uid: String, scope: TeamCommandScope, trackAccount: Bool = true, managedOutbox: Bool = false) {
        stop(); active = true; lifecycle += 1
        self.managedOutbox = managedOutbox
        self.uid = uid; teamId = scope.teamId; generation = scope.generation; revoked = false; offline = true; error = ""; listenersFailed = false
        cache = nil; deniedThreads = [:]; selected = ""; directoryCached = true; messagesCached = true; botsDirty = true; bots = []; botsLoaded = false; botsUnverified = false; tasks = []; artifact = nil; triageReasons = [:]; triageLooked = []
        directoryReady = false; directoryFromServer = false; readsPending = []
        let life = lifecycle
        if trackAccount { authListener = auth.addStateDidChangeListener { [weak self] _, user in
            let current = user?.uid
            Task { @MainActor in guard let self, self.active, self.lifecycle == life else { return }; if current != uid {
                self.cache = nil
                self.selected = ""
                self.stop()
            } }
        } }
        cache = TeamMessageProjection(version: 1, uid: uid, teamId: teamId, generation: generation)
        refresh()
    }
    func resumeViewing() {
        guard active, !viewing, !revoked else { return }
        viewing = true
        // Re-arm the bounded recovery after a long outage. A path change
        // alone never confirms a server snapshot or membership.
        let monitor = ConnectivityMonitor()
        monitor.onRestored = { [weak self] in
            guard let self, self.awaitingNetwork else { return }
            AccountFirestoreCache.recover(self.db, reader: self)
        }
        pathMonitor = monitor
        viewEpoch += 1
        observeInboxSignals(life: lifecycle, viewingEpoch: viewEpoch)
        watchMembers(life: lifecycle)
        refresh()
    }

    /// The membership check: the viewer's `members` document must carry this team generation before the
    /// directory is read, and a different one afterwards revokes the team.
    private func watchMembers(life: Int) {
        guard viewing else { return }
        watchGeneration += 1
        let watch = watchGeneration, uid = self.uid
        memberListener = db.collection("teams").document(teamId).collection("members").document(uid).addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
            Task { @MainActor in
                guard let self, self.active, self.lifecycle == life, self.watchGeneration == watch, self.auth.currentUser?.uid == self.uid else { return }
                if let error { self.listenerFailed(error); return }
                if (snapshot?.data()?["generation"] as? NSNumber)?.intValue == self.generation {
                    if !self.membershipReady { self.membershipReady = true; self.listenDirectory(life: life) }
                } else if self.membershipReady || snapshot?.metadata.isFromCache == false { self.invalidate() }
            }
        }
    }
    private func observeDirectory(_ key: TeamConversationDirectory.Window, after cursor: String? = nil) {
        guard active, viewing, membershipReady, directoryListeners[key] == nil else { return }
        let life = lifecycle, watch = watchGeneration, token = UUID()
        let member = db.collection("teams").document(teamId).collection("conversations")
            .whereField("memberUids", arrayContains: uid)
        let query: Query
        switch key {
        case .ids:
            let byID = member.order(by: FieldPath.documentID())
            query = (cursor.map { byID.start(after: [$0]) } ?? byID).limit(to: TeamConversationDirectory.limit)
        case .recent:
            query = member.order(by: "lastMessage.at", descending: true).limit(to: TeamConversationDirectory.limit)
        case .exact(let id):
            guard !id.isEmpty, !id.contains("/") else { return }
            query = member.order(by: FieldPath.documentID()).start(at: [id]).end(at: [id]).limit(to: 1)
        }
        let registration = query.addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
            Task { @MainActor in
                guard let self, self.active, self.lifecycle == life, self.watchGeneration == watch,
                      self.directoryListeners[key]?.token == token, self.auth.currentUser?.uid == self.uid else { return }
                if let error {
                    if key == .recent, (error as NSError).code == FirestoreErrorCode.failedPrecondition.rawValue {
                        // A building activity index must not make the ID directory unusable.
                        self.directory.recentAvailable = false
                        self.removeDirectoryWindow(key)
                        self.publishDirectory()
                    } else { self.listenerFailed(error) }
                    return
                }
                guard let snapshot else { return }
                do { try self.receiveDirectory(snapshot, for: key) }
                catch { self.invalidData() }
            }
        }
        directoryListeners[key] = (token, registration)
    }

    private func removeDirectoryWindow(_ key: TeamConversationDirectory.Window) {
        directoryListeners.removeValue(forKey: key)?.registration.remove()
        directory.remove(key)
        // An off-page row is no longer observed once the exact listener closes.
        // It can be rediscovered by paging, without keeping a stale list entry.
        if case .exact(let id) = key, !directory.pages.values.contains(where: { $0.documentIDs.contains(id) }) {
            cache?.conversations.removeAll { $0.id == id }
        }
    }

    private func receiveDirectory(_ snapshot: QuerySnapshot, for key: TeamConversationDirectory.Window) throws {
        let documents = snapshot.documents
        let previous = Dictionary(uniqueKeysWithValues: (directory.pages[key]?.rows ?? []).map { ($0.id, $0) })
        let changed = Set(snapshot.documentChanges.map { $0.document.documentID })
        let rows = try documents.compactMap { doc -> TeamMessageConversation? in
            if !changed.contains(doc.documentID), let row = previous[doc.documentID] { return row }
            let data = doc.data().filter { Self.conversationFields.contains($0.key) }
            let row = try TeamsPointerParser.parseConversation(id: doc.documentID, data: data, lastReadSeq: 0, millis: Self.milliseconds)
            return row.kind != "dm" || teamId.hasPrefix("f_") && row.id == FriendsLogic.chatConversationID ? row : nil
        }
        let page = TeamConversationDirectory.Page(rows: rows, documentIDs: documents.map(\.documentID),
                                                  cached: snapshot.metadata.isFromCache)
        for obsolete in directory.receive(page, for: key) { removeDirectoryWindow(obsolete) }
        if case .ids(let index) = key {
            // Include listeners still waiting for their first callback.
            for (later, start) in pageCursors where later > index && (later > directory.pageCount || start != directory.pages[.ids(later - 1)]?.cursor) {
                removeDirectoryWindow(.ids(later))
                pageCursors[later] = nil
            }
            if directory.needsRecent { observeDirectory(.recent) }
            else { removeDirectoryWindow(.recent) }
            if directory.pageCount < requestedPages { loadMoreConversations() }
            loadingMoreConversations = directoryListeners[.ids(directory.pageCount)] != nil
        }
        if case .exact(let id) = key, id == selected, directory.denied(id), cache?.creation?.conversationId != id {
            denyThread(id)
            select("")
        }
        if !page.cached {
            for row in rows where row.kind == "channel" {
                if let previous = deniedThreads[row.id], row.channelGeneration(for: uid) > previous {
                    deniedThreads[row.id] = nil
                }
            }
        }
        publishDirectory()
    }

    private func publishDirectory() {
        guard directory.ready else { return }
        let old = cache?.conversations ?? []
        let rows = directory.rows(previous: old, selected: selected, uid: uid)
        let previousSelected = old.first { $0.id == selected }
        cache?.conversations = rows
        directoryReady = true
        directoryFromServer = directory.fromServer
        directoryCached = !directoryFromServer
        directoryRevision &+= 1
        hasMoreConversations = directory.nextCursor != nil
        if !selected.isEmpty, let current = rows.first(where: { $0.id == selected }), deniedThreads[selected] == nil {
            let changed = previousSelected.map { $0.channelGeneration(for: uid) != current.channelGeneration(for: uid) } ?? false
            if changed { cache?.threads.removeValue(forKey: selected) }
            if messageListener == nil || changed { select(selected) }
        }
        let ids = Set(rows.map(\.id))
        readsPending.formIntersection(ids)
        updateOffline()
        directoryReads.updateDirectory(directoryFromServer ? directory.confirmedIDs : [])
        if directoryFromServer {
            if directory.complete { messageEchoes.retain(ids) }
            refreshDirectoryReads()
            refresh()
        }
    }

    func loadMoreConversations() {
        guard let cursor = directory.nextCursor, membershipReady else { return }
        let next = directory.pageCount
        guard directoryListeners[.ids(next)] == nil else { return }
        requestedPages = max(requestedPages, next + 1)
        pageCursors[next] = cursor
        loadingMoreConversations = true
        observeDirectory(.ids(next), after: cursor)
    }

    /// A shared link or accepted invitation can be outside all loaded windows.
    /// Keep a separate lookup so it does not close the currently open chat.
    func resolveConversation(_ id: String) -> Bool {
        guard !id.isEmpty, !id.contains("/") else { return true }
        if let lookup, lookup != id, lookup != selected { removeDirectoryWindow(.exact(lookup)) }
        lookup = id
        observeDirectory(.exact(id))
        return directory.resolved(id)
    }

    var completeDirectory: Bool { directory.complete }

    private func listenDirectory(life: Int) {
        let root = db.collection("teams").document(teamId), watch = watchGeneration
        observeDirectory(.ids(0))
        if !selected.isEmpty { observeDirectory(.exact(selected)) }
        if let lookup { observeDirectory(.exact(lookup)) }
        signalListener = root.collection("signals").addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
            Task { @MainActor in
                guard let self, self.active, self.lifecycle == life, self.watchGeneration == watch, self.auth.currentUser?.uid == self.uid else { return }
                if let error { self.listenerFailed(error); return }
                if snapshot?.metadata.isFromCache == false { self.artifactNeedsValidation = true; self.botsDirty = true; self.botSignals += 1; self.refresh() }
            }
        }
    }
    /// Epoch milliseconds of a Firestore `Timestamp`; `nil` for anything else (the pointer parser's `millis`).
    nonisolated static func milliseconds(_ value: Any) -> Int64? {
        guard let stamp = value as? Timestamp else { return nil }
        return stamp.seconds * 1000 + Int64(stamp.nanoseconds / 1_000_000)
    }
    private func listenerFailed(_ error: Error, thread: String? = nil) {
        let code = (error as NSError).code
        if let thread, code == FirestoreErrorCode.permissionDenied.rawValue {
            denyThread(thread)
            return
        }
        if code == FirestoreErrorCode.permissionDenied.rawValue || code == FirestoreErrorCode.unauthenticated.rawValue {
            invalidate()
            return
        }
        stopListening("MESSAGE_LISTENER_FAILED")
        guard TeamsWorkspace.ListenerRetry.allows(error) else { return }
        let life = lifecycle, watch = watchGeneration, uid = self.uid
        let delay = listenerRetry.failed().delay
        listenerRetryTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, !Task.isCancelled, self.active, !self.revoked, self.lifecycle == life,
                  self.watchGeneration == watch, self.auth.currentUser?.uid == uid else { return }
            self.listenerRetryTask = nil
            self.restartListeners()
        }
    }
    private func denyThread(_ id: String) {
        guard deniedThreads[id] == nil else { return }
        AccountFirestoreCache.revoke(db, uid: uid)
        visualizationBundles.removeAll()
        let row = cache?.conversations.first(where: { $0.id == id })
        deniedThreads[id] = row?.channelGeneration(for: uid) ?? 0
        cache?.threads.removeValue(forKey: id)
        indexedTranscript = nil
        pictures.removeAll()
        if selected == id {
            closeSelectedListeners()
            tasks = []; artifact = nil; triageReasons = [:]; triageLooked = []
        }
        onThreadDenied?(id)
    }

    func mayDisplayConversation(_ id: String) -> Bool {
        !revoked && deniedThreads[id] == nil && !directoryReads.denied.contains(id)
    }

    func writingChannelGeneration(_ id: String) throws -> Int? {
        guard mayDisplayConversation(id), let conversation = cache?.conversations.first(where: { $0.id == id })
        else { throw TeamMessageFailure(code: "CONVERSATION_REQUIRED") }
        guard conversation.kind == "channel" else { return nil }
        let current = conversation.channelGeneration(for: uid)
        guard current > 0 else { throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP") }
        return current
    }

    /// A stored conversation document broke the contract (`TeamsPointerParser`): stop and say so.
    private func invalidData() { stopListening(TeamsPointerParser.invalidDataCode) }
    /// Stop this team's listeners while retaining the saved view and queued commands.
    private func stopListening(_ code: String) {
        listenerRetryTask?.cancel(); listenerRetryTask = nil
        removeListeners(); listenersFailed = true; offline = true; error = code
    }
    private func removeListeners() {
        watchGeneration += 1
        directoryFromServer = false
        directoryReadTask?.cancel(); directoryReadTask = nil
        directoryReadsUnsupported = false
        directoryReads.updateDirectory([])
        for listener in directoryListeners.values { listener.registration.remove() }
        directoryListeners.removeAll()
        directory = TeamConversationDirectory()
        pageCursors = [:]
        hasMoreConversations = false
        loadingMoreConversations = false
        memberListener?.remove(); signalListener?.remove()
        memberListener = nil; signalListener = nil
        closeSelectedListeners()
        membershipReady = false
    }
    /// Opens the listeners again after they stopped (invalid data, a failed listener, a lost connection) and
    /// retries what is pending.
    func reconnect() {
        guard active, viewing, !revoked, auth.currentUser?.uid == uid else { return }
        listenerRetryTask?.cancel(); listenerRetryTask = nil
        restartListeners()
    }
    private func restartListeners() {
        error = ""; listenersFailed = false; botsDirty = true
        removeListeners()
        directoryReady = false; directoryFromServer = false; readsPending = []
        directoryCached = true; messagesCached = true; updateOffline()
        watchMembers(life: lifecycle)
        refresh()
    }
    private func cancelRecoveryCheck() {
        recoveryTicket = nil
        recoveryTask?.cancel(); recoveryTask = nil
        recoveryListener?.remove(); recoveryListener = nil
    }

    // A second connection loss just after a recovery can leave the watch
    // reporting online until gRPC's next ping. Verify this transition once
    // with a distinct, bounded query; never promote a cached snapshot.
    private func checkRecoveredStream() {
        guard viewing, !selected.isEmpty else { return }
        cancelRecoveryCheck()
        let ticket = UUID(), id = selected, revision = selectedRevision
        recoveryTicket = ticket
        recoveryTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, self.recoveryTicket == ticket, self.viewing, !self.offline,
                  self.admitsThread(id, revision: revision) else { return }
            self.recoveryListener = self.selectedThread(id).collection("messages")
                .order(by: "seq", descending: true).limit(to: 1)
                .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                    guard error != nil || snapshot?.metadata.isFromCache == false else { return }
                    Task { @MainActor in
                        guard let self, self.recoveryTicket == ticket,
                              self.admitsThread(id, revision: revision) else { return }
                        self.cancelRecoveryCheck()
                        if let error { self.listenerFailed(error, thread: id) }
                    }
                }
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            guard self.recoveryTicket == ticket, self.viewing, self.admitsThread(id, revision: revision) else { return }
            // Reattach only this screen. Other Firestore consumers stay live.
            self.reconnect()
            AccountFirestoreCache.recover(self.db, reader: self)
        }
    }

    var awaitingNetwork: Bool {
        active && viewing && !revoked && !listenersFailed && offline && membershipReady &&
            !selected.isEmpty && auth.currentUser?.uid == uid
    }

    private func updateOffline() {
        offline = listenersFailed || directoryCached || (!selected.isEmpty && messagesCached)
        if !offline {
            listenerRetry.reset()
            if verifyRecovery {
                verifyRecovery = false
                checkRecoveredStream()
            }
        }
    }
    /// Message times reach the views as ISO-8601 with milliseconds (`TeamsStreamLogic.parseInstant` reads them back).
    private static let isoFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    static func decodeMessage(documentID: String, data: [String: Any]) throws -> TeamMessage {
        var value = data.filter { messageFields.contains($0.key) }
        value["id"] = documentID
        for key in ["createdAt", "editedAt"] { if let time = value[key] as? Timestamp { value[key] = Self.isoFormatter.string(from: time.dateValue()) } }
        guard JSONSerialization.isValidJSONObject(value) else { throw TeamMessageFailure(code: "INVALID_MESSAGE_SNAPSHOT") }
        return try JSONDecoder().decode(TeamMessage.self, from: JSONSerialization.data(withJSONObject: value))
    }
    func stop() {
        // A retained card must retire even when auth changes before the parent unmounts.
        offline = true
        retryViewerRefresh = false
        requestedPages = 1
        lookup = nil
        visualizationBundles.removeAll()
        pathMonitor = nil
        active = false; viewing = false; lifecycle += 1; task?.cancel(); retry?.cancel(); deadline?.cancel(); deadline = nil; task = nil; retry = nil
        chatScheduleCommands = TeamChatScheduleCommands()
        listenerRetryTask?.cancel(); listenerRetryTask = nil; listenerRetry.reset()
        pictures.removeAll()
        indexedDirectory = nil; indexedTasks = nil; indexedTranscript = nil; indexedDestinations = nil
        removeListeners()
        if let authListener { auth.removeStateDidChangeListener(authListener) }; authListener = nil
        messageEchoes = TeamMessageEchoes(); acceptedOutbox.removeAll()
        running = false; again = false; bots = []; tasks = []; artifact = nil; triageReasons = [:]; triageLooked = []
    }
    private func invalidate() {
        guard !revoked else { return }
        AccountFirestoreCache.revoke(db, uid: uid)
        revoked = true; selected = ""; error = "MEMBERSHIP_REQUIRED"
        pictures.removeAll()
        cache = nil
        let owner = uid, team = teamId, epoch = generation
        stop()
        onRevoked?()
        Task { _ = try? await TeamCommandFiles.shared.update(uid: owner, teamId: team, generation: epoch) { $0.conversations = []; $0.threads = [:]; $0.outbox = []; $0.creation = nil; $0.commands = nil } }
    }
    private func commit(_ reduce: @Sendable (inout TeamMessageProjection) throws -> Void) async throws {
        let life = lifecycle
        guard active else { throw CancellationError() }
        var value = try await TeamCommandFiles.shared.update(uid: uid, teamId: teamId, generation: generation, reduce)
        guard active, life == lifecycle, auth.currentUser?.uid == uid else { throw CancellationError() }
        value.conversations = cache?.conversations ?? []; value.threads = cache?.threads ?? [:]; cache = value
        onQueueChanged?()
    }

    func acceptBackgroundDelivery(_ intent: TeamMessageIntent) {
        guard active, viewing, !revoked else { return }
        messageEchoes.accept(intent, messages: cache?.threads[intent.conversationId]?.messages ?? [], uid: uid)
        refresh()
    }

    func acceptBackgroundDenial(_ intent: TeamMessageIntent) {
        guard active, viewing, selected == intent.conversationId,
              let row = cache?.conversations.first(where: { $0.id == intent.conversationId }) else { return }
        let admission = row.kind == "channel" ? row.channelGeneration(for: uid) : nil
        if admission == intent.channelGeneration { denyThread(intent.conversationId) }
    }

    func backgroundConversationCreated(_ id: String) {
        guard active, viewing, cache?.creation?.conversationId == id else { return }
        if selected.isEmpty { select(id) }
    }
    func visibleOutbox(_ conversationId: String) -> [TeamOutboxRow] {
        messageEchoes.visible(conversationId, pending: cache?.outbox ?? [], messages: cache?.threads[conversationId]?.messages ?? [], uid: uid)
    }

    // These projections stay valid across typing, scrolling and other renders with the same source values.
    func directoryIndex(members: [TeamMember]) -> TeamDirectoryIndex {
        let bots = self.bots
        if let indexedDirectory, indexedDirectory.members == members, indexedDirectory.bots == bots { return indexedDirectory }
        let result = TeamDirectoryIndex(members: members, bots: bots)
        indexedDirectory = result
        return result
    }

    func taskIndex() -> TeamTaskIndex {
        let tasks = self.tasks, outbox = cache?.outbox ?? []
        if let indexedTasks, indexedTasks.tasks == tasks, indexedTasks.outbox == outbox { return indexedTasks }
        let result = TeamTaskIndex(tasks: tasks, outbox: outbox)
        indexedTasks = result
        return result
    }

    func transcriptIndex(_ conversationID: String) -> TeamTranscriptIndex {
        let messages = cache?.threads[conversationID]?.messages ?? []
        if let indexedTranscript, indexedTranscript.messages == messages { return indexedTranscript }
        let result = TeamTranscriptIndex(messages)
        indexedTranscript = result
        return result
    }

    func visualizationDestinations() -> [TeamMessageConversation] {
        let conversations = listedConversations
        if let indexedDestinations, indexedDestinations.source == conversations { return indexedDestinations.targets }
        let principal = "user:\(uid)"
        let targets = conversations.filter { ["channel", "dm", "bot_dm"].contains($0.kind) && $0.participants.contains(principal) }
        indexedDestinations = (conversations, targets)
        return targets
    }

    private func retireAcceptedOutbox(_ id: String) async throws {
        try await commit { $0.outbox.removeAll { $0.id == id } }
        acceptedOutbox.remove(id)
    }
    private func reload() async throws {
        let life = lifecycle
        guard active else { throw CancellationError() }
        var value = try await TeamCommandFiles.shared.load(uid: uid, teamId: teamId, generation: generation)
        guard active, life == lifecycle, auth.currentUser?.uid == uid else { throw CancellationError() }
        value.conversations = cache?.conversations ?? []; value.threads = cache?.threads ?? [:]; cache = value
    }
    private func closeSelectedListeners() {
        verifyRecovery = false
        cancelRecoveryCheck()
        selectedRevision &+= 1
        visualizationChecks.values.forEach { $0.cancel() }
        visualizationChecks.removeAll()
        visualizationLeases.removeAll()
        visibleVisualizations.removeAll()
        readListener?.remove(); readListener = nil
        changesListener?.remove(); changesListener = nil
        messageListener?.remove(); messageListener = nil
        applyingChanges?.cancel(); applyingChanges = nil
        readsPending = []
        window = TeamMessageWindow()
        historyUpdates = [:]
        loadingOlder = false
        hasOlderMessages = false; hasLaterMessages = false
    }

    private func selectedThread(_ id: String) -> DocumentReference {
        db.collection("teams").document(teamId).collection("conversations").document(id)
    }

    func select(_ id: String) {
        if !selected.isEmpty, selected != id, lookup != selected {
            removeDirectoryWindow(.exact(selected))
        }
        if lookup == id { lookup = nil }
        if !id.isEmpty { observeDirectory(.exact(id)) }
        let retained = cache?.threads.filter { $0.key == id } ?? [:]
        if retained.isEmpty || consumedChanges?.conversation != id { consumedChanges = nil }
        closeSelectedListeners()
        indexedTranscript = nil; indexedTasks = nil
        selected = id; messagesCached = true; updateOffline(); cache?.threads = retained; tasks = []; artifact = nil
        guard !listenersFailed, deniedThreads[id] == nil, !id.isEmpty, let conversation = cache?.conversations.first(where: { $0.id == id }) else { refresh(); return }
        let revision = selectedRevision, thread = selectedThread(id)
        readsPending.insert(id)
        readListener = thread.collection("reads").document(uid).addSnapshotListener(includeMetadataChanges: true) { [weak self] mark, error in
            Task { @MainActor in
                guard let self, self.admitsThread(id, revision: revision) else { return }
                if let error { self.listenerFailed(error, thread: id); return }
                guard let mark else { return }
                if !mark.metadata.isFromCache { self.readsPending.remove(id) }
                let data = mark.data()
                let seq = (data?["generation"] as? NSNumber)?.intValue == self.generation
                    ? (data?["lastReadSeq"] as? NSNumber)?.intValue ?? 0 : 0
                if let index = self.cache?.conversations.firstIndex(where: { $0.id == id }),
                   let current = self.cache?.conversations[index] {
                    if seq > current.lastReadSeq { self.cache?.conversations[index].lastReadSeq = seq }
                    if !mark.metadata.isFromCache && !mark.metadata.hasPendingWrites && seq > current.confirmedReadSeq {
                        self.cache?.conversations[index].confirmedReadSeq = seq
                    }
                }
            }
        }
        // The first server snapshot can be followed immediately by a silent
        // disconnect too, before any previous cache transition was seen.
        verifyRecovery = true
        messageListener = thread.collection("messages").order(by: "seq", descending: true).limit(to: Self.messagePageSize)
            .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                Task { @MainActor in
                    guard let self, self.admitsThread(id, revision: revision) else { return }
                    if let error { self.listenerFailed(error, thread: id); return }
                    guard let snapshot else { return }
                    do {
                        let page = try snapshot.documents.map { try self.decodeMessage($0) }
                        self.window.receive(page, fromCache: snapshot.metadata.isFromCache, paging: self.loadingOlder)
                        self.showWindow(id)
                        if !self.messagesCached && snapshot.metadata.isFromCache {
                            self.cancelRecoveryCheck()
                            self.verifyRecovery = true
                            AccountFirestoreCache.recover(self.db, reader: self)
                        }
                        self.messagesCached = snapshot.metadata.isFromCache
                        self.updateOffline()
                        if !snapshot.metadata.isFromCache {
                            self.messageEchoes.confirm(id, messages: page, uid: self.uid)
                            self.error = ""; self.refresh()
                        }
                    } catch { self.error = "INVALID_MESSAGE_SNAPSHOT" }
                }
            }
        let changeCursor = consumedChanges?.sequence ?? conversation.lastChangeSeq
        consumedChanges = (id, changeCursor)
        watchChanges(id, after: changeCursor, revision: revision)
        refresh()
    }

    private func decodeMessage(_ document: DocumentSnapshot) throws -> TeamMessage {
        guard let data = document.data() else {
            throw TeamMessageFailure(code: "INVALID_MESSAGE_SNAPSHOT")
        }
        return try Self.decodeMessage(documentID: document.documentID, data: data)
    }

    private func admitsThread(_ id: String, revision: Int) -> Bool {
        active && mayDisplayConversation(id) && selectedRevision == revision && selected == id && auth.currentUser?.uid == uid
    }

    private func showWindow(_ id: String) {
        cache?.threads[id] = TeamMessageProjection.Thread(messages: window.messages)
        hasOlderMessages = window.hasOlder
        hasLaterMessages = window.hasLater
    }

    func jumpToLatest() {
        guard !loadingOlder, admitsThread(selected, revision: selectedRevision) else { return }
        window.jumpToLatest()
        showWindow(selected)
    }

    func loadOlder() async -> String? { await loadAdjacent(older: true) }
    func loadLater() async -> String? { await loadAdjacent(older: false) }

    private func loadAdjacent(older: Bool) async -> String? {
        guard !loadingOlder, older ? hasOlderMessages : hasLaterMessages, !selected.isEmpty,
              let anchor = older ? window.messages.first : window.messages.last else { return nil }
        let id = selected, revision = selectedRevision
        loadingOlder = true
        defer { if admitsThread(id, revision: revision) { loadingOlder = false; historyUpdates = [:] } }
        do {
            let collection = selectedThread(id).collection("messages")
            let query = older ? collection.whereField("seq", isLessThan: anchor.seq)
                              : collection.whereField("seq", isGreaterThan: anchor.seq)
            let snapshot = try await query.order(by: "seq", descending: older).limit(to: Self.messagePageSize).getDocuments(source: .server)
            guard admitsThread(id, revision: revision), !Task.isCancelled else { return nil }
            let page = try snapshot.documents.map(decodeMessage)
            try window.extend(page.map { historyUpdates[$0.id].map($0.newerVersion) ?? $0 }, older: older)
            showWindow(id)
            return anchor.id
        } catch {
            if admitsThread(id, revision: revision) {
                if (error as NSError).code == FirestoreErrorCode.permissionDenied.rawValue { denyThread(id) }
                else { self.error = "SERVICE_UNAVAILABLE" }
            }
            return nil
        }
    }

    /// A 50-change page needs at most two server reads. Wait for the complete page before advancing its cursor.
    static func readChangedMessages(_ changed: Set<String>,
                                    read: @MainActor @Sendable ([String]) async throws -> [TeamMessage]) async throws -> [TeamMessage] {
        let ids = changed.sorted()
        guard !ids.isEmpty else { return [] }
        let batchSize = 30
        if ids.count <= batchSize { return try await read(ids) }
        async let first = read(Array(ids.prefix(batchSize)))
        var remaining: [TeamMessage] = []
        for start in stride(from: batchSize, to: ids.count, by: batchSize) {
            try Task.checkCancellation()
            remaining += try await read(Array(ids[start..<min(start + batchSize, ids.count)]))
        }
        var updates = try await first
        try Task.checkCancellation()
        updates += remaining
        return updates
    }

    private func watchChanges(_ id: String, after cursor: Int, revision: Int) {
        changesListener?.remove()
        let root = selectedThread(id)
        changesListener = root.collection("changes").whereField("seq", isGreaterThan: cursor)
            .order(by: "seq").limit(to: Self.messagePageSize).addSnapshotListener { [weak self] snapshot, error in
                Task { @MainActor in
                    guard let self, self.admitsThread(id, revision: revision), self.applyingChanges == nil else { return }
                    if let error { self.listenerFailed(error, thread: id); return }
                    guard let docs = snapshot?.documents, !docs.isEmpty else { return }
                    self.applyingChanges = Task { [weak self] in
                        guard let self else { return }
                        defer { if self.admitsThread(id, revision: revision) { self.applyingChanges = nil } }
                        let loaded = Set((self.cache?.threads[id]?.messages ?? []).map(\.id))
                        var changed = Set<String>()
                        var next = cursor
                        for doc in docs {
                            guard self.admitsThread(id, revision: revision), !Task.isCancelled else { return }
                            let data = doc.data()
                            guard let seq = (data["seq"] as? NSNumber)?.intValue, seq == next + 1,
                                  let messageID = data["messageId"] as? String, InboxRef.safe(messageID) else { break }
                            if loaded.contains(messageID) || (self.loadingOlder && data["operation"] as? String != "create") {
                                changed.insert(messageID)
                            }
                            next = seq
                        }
                        guard next > cursor else { return }
                        do {
                            let collection = root.collection("messages")
                            let updates = try await Self.readChangedMessages(changed) { ids in
                                guard self.admitsThread(id, revision: revision), !Task.isCancelled else { throw CancellationError() }
                                let page = try await collection.whereField(FieldPath.documentID(), in: ids).getDocuments(source: .server)
                                guard self.admitsThread(id, revision: revision), !Task.isCancelled else { throw CancellationError() }
                                return try page.documents.map(self.decodeMessage)
                            }
                            guard self.admitsThread(id, revision: revision), !Task.isCancelled else { return }
                            let current = Set((self.cache?.threads[id]?.messages ?? []).map(\.id))
                            if self.loadingOlder {
                                for update in updates {
                                    self.historyUpdates[update.id] = self.historyUpdates[update.id]?.newerVersion(update) ?? update
                                }
                            }
                            let visibleUpdates = updates.filter { current.contains($0.id) }
                            if !visibleUpdates.isEmpty { self.window.update(visibleUpdates); self.showWindow(id) }
                            self.consumedChanges = (id, next)
                            self.watchChanges(id, after: next, revision: revision)
                        } catch {
                            if self.admitsThread(id, revision: revision), !Task.isCancelled { self.listenerFailed(error, thread: id) }
                        }
                    }
                }
            }
    }
    func refreshTasks() { refresh() }
    func refresh() {
        guard active, !revoked else { return }
        if running { again = true; return }
        running = true; let life = lifecycle
        task = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.lifecycle == life {
                    self.running = false
                    self.scheduleRetry()
                    self.scheduleDeadline()
                    if self.again { self.again = false; self.refresh() }
                    else if !self.viewing && self.retry == nil { self.onIdle?() }
                }
            }
            do {
                try await reload()
                if !managedOutbox { try await drainCommands(life: life) }
                guard active, lifecycle == life else { return }
                guard viewing else { return }
                if botsDirty {
                    botsDirty = false
                    do {
                        var cards: [TeamBotCard] = []
                        var after: String?
                        repeat {
                            let page: TeamBotList = try await execute("listSharedBots", payload: after.map { ["after": $0] } ?? [:], life: life)
                            guard page.bots.count <= 100,
                                  page.nextCursor.map({ next in next == page.bots.last?.sharedBotId && (after.map { next > $0 } ?? true) }) ?? true
                            else { throw TeamMessageFailure(code: "INVALID_DATA") }
                            cards.append(contentsOf: page.bots)
                            after = page.nextCursor
                        } while after != nil
                        bots = TeamBotMemberRules.validatedCards(cards, previous: bots, now: Date().timeIntervalSince1970 * 1000)
                        botsLoaded = true
                        botsUnverified = false
                    }
                    catch { botsDirty = true; botsUnverified = true; throw error }
                }
                if artifactNeedsValidation {
                    artifactNeedsValidation = false
                    if let current = artifact {
                        do { let _: TeamArtifact = try await execute("readArtifact", payload: ["artifactId": current.artifactId], life: life) }
                        catch is CancellationError { throw CancellationError() }
                        catch { artifact = nil }
                    }
                }
                let id = selected
                do { try await observeTasks(conversationId: cache?.conversations.contains(where: { $0.id == id }) == true ? id : nil, life: life) }
                catch let failure as TeamMessageFailure where failure.code == "CONVERSATION_REQUIRED" {
                    if selected == id { tasks = [] }
                }
                if retryViewerRefresh { updateOffline() }
                retryViewerRefresh = false
                if !listenersFailed { error = cache?.commands?.first(where: { $0.error != nil })?.error ?? "" }
                retryDelay = 1
            } catch {
                guard active, life == lifecycle else { return }
                retryViewerRefresh = viewing && (TeamVisualizationTransfer.transientNetworkFailure(error)
                    || (error as? TeamMessageFailure)?.code == "SERVICE_UNAVAILABLE")
                // Without the card list Bot availability is unknown, not "unavailable".
                again = false; offline = true; bots = TeamBotMemberRules.failedValidation(bots); botsUnverified = true; tasks = []; artifact = nil; self.error = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                if TeamsErrors.isMembershipLoss(self.error) { invalidate() }
            }
        }
    }
    private func botSharingRoute(_ intent: TeamMessageIntent) -> AISharingRoute? {
        guard intent.operation != "recall" else { return nil }
        let automatic = intent.approvedAutoReplyBotIds ?? []
        var targets = Set(intent.targets ?? []).union(automatic)
        if let wait = intent.waitId { targets.insert("wait/" + wait) }
        guard !targets.isEmpty else { return nil }
        let scope = AISharingRoute.hash([teamId, intent.conversationId] + automatic)
        return AISharingRoute(bots: Array(targets), scope: scope, purpose: automatic.isEmpty ? "bots" : "autoReply")
    }

    private func authorizeBots(_ intent: TeamMessageIntent) async throws -> TeamMessageIntent {
        var authorized = intent
        if intent.operation == "create", intent.waitId == nil, (intent.targets ?? []).isEmpty,
           intent.recoveryFiles?.contains(where: { $0.voiceMessage == true }) != true,
           let policy = cache?.conversations.first(where: { $0.id == intent.conversationId })?.autoReply,
           !policy.targets.isEmpty {
            guard TeamExecutionContract.validAutoReplyApprovals(policy.targets) else {
                throw TeamMessageFailure(code: "INVALID_INPUT")
            }
            authorized.approvedAutoReplyBotIds = policy.targets.sorted()
        }
        guard let route = botSharingRoute(authorized) else { return intent }
        let revision = selectedRevision
        guard await SafetyConsent.shared.request(route), admitsThread(intent.conversationId, revision: revision)
        else { throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED") }
        authorized.sharingDigest = route.digest
        authorized.sharingEpoch = SafetyConsent.shared.outboxEpoch
        return authorized
    }

    private func validateQueuedConsent(_ intent: TeamMessageIntent) throws {
        guard let route = botSharingRoute(intent) else { return }
        guard let digest = intent.sharingDigest, digest == route.digest,
              SafetyConsent.shared.permitsQueued(digest: digest, epoch: intent.sharingEpoch) else {
            throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED")
        }
    }

    private func drainCommands(life: Int) async throws {
        guard SafetyConsent.shared.termsAccepted, FirebaseAccount.shared.user?.uid == uid else { return }
        let creationLease = Date().timeIntervalSince1970 * 1000 + 30000
        if cache?.creation != nil { try await commit { value in if value.creation?.error == nil, (value.creation?.leaseUntil ?? 0) <= Date().timeIntervalSince1970 * 1000 { value.creation?.leaseUntil = creationLease; value.creation?.attempted = true } } }
        if let creation = cache?.creation, creation.leaseUntil == creationLease {
            do {
                let ack: TeamMessageAck = try await call(creation.body, life: life)
                if creation.kind == "dm", ack.conversationId != creation.conversationId {
                    throw TeamMessageFailure(code: "CONVERSATION_REJECTED")
                }
                try await commit { $0.creation = nil }
                if viewing && selected.isEmpty { select(creation.conversationId) }
                onConversationCreated?(creation.conversationId)
            } catch {
                let code = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                if creation.invalidatesPair(after: code) { invalidate(); return }
                if TeamsErrors.isMembershipLoss(code) { throw error }
                let permanent = TeamsErrors.isSafetyRefusal(code) || ["CONVERSATION_REQUIRED", "CONVERSATION_REJECTED", "PARTICIPANT_REQUIRED", "BOT_USE_REQUIRED", "INVALID_INPUT"].contains(code)
                try await commit { value in value.creation?.leaseUntil = nil; if permanent { value.creation?.error = code } }
                if !permanent { throw error }
            }
        }
        try await reload()
        var deferredConversations = Set<String>()
        for pending in cache?.outbox ?? [] where pending.error == nil {
            let intentID = pending.id
            guard !deferredConversations.contains(pending.conversationId) else { continue }
            if acceptedOutbox.contains(intentID) {
                try await retireAcceptedOutbox(intentID)
                continue
            }
            let lease = Date().timeIntervalSince1970 * 1000 + 30000
            try await commit { value in
                if let index = value.outbox.firstIndex(where: { $0.id == intentID }), value.outbox[index].error == nil, (value.outbox[index].leaseUntil ?? 0) <= Date().timeIntervalSince1970 * 1000 { value.outbox[index].leaseUntil = lease; value.outbox[index].attempted = true }
            }
            guard let intent = cache?.outbox.first(where: { $0.id == intentID && $0.leaseUntil == lease }) else {
                if cache?.outbox.contains(where: { $0.id == intentID && $0.error == nil }) == true {
                    deferredConversations.insert(pending.conversationId)
                }
                continue
            }
            do {
                try validateQueuedConsent(intent)
                let _: TeamMessageAck = try await call(intent.body, life: life, sharing: botSharingRoute(intent))
            } catch {
                let code = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                if code == "CONVERSATION_REQUIRED" { onConversationDenied?(intent) }
                let permanent = TeamsErrors.isSafetyRefusal(code) || ["CONVERSATION_REQUIRED", "MESSAGE_ID_CONFLICT", "MESSAGE_RECALLED", "MESSAGE_AUTHOR_REQUIRED", "REPLY_REQUIRED", "CHANNEL_POSTING_DENIED", "CHANNEL_POST_REQUIRED", "CHANNEL_MODE_CHANGED", "MENTION_TARGET_REQUIRED", "REQUEST_QUOTA_EXCEEDED", "CONVERSATION_POLICY_REQUIRED", "INPUT_GRANT_REQUIRED", "COMMAND_ID_CONFLICT", "BOT_USE_REQUIRED", "BOT_PARTICIPANT_REQUIRED", "BOT_MAINTAINER_CHANGED", "STALE_CHANNEL_MEMBERSHIP", "INVALID_BOT_TARGET", "INVALID_INPUT", "WAIT_REQUIRED", "WAIT_RECIPIENT_REQUIRED", "WAIT_CLOSED", "WAIT_KIND_MISMATCH", "TASK_REVOKED", "ARTIFACT_READ_REQUIRED", "ATTACHMENT_REQUIRED", "ATTACHMENT_LIMIT", "ATTACHMENT_TYPE", "UPLOAD_EXPIRED"].contains(code)
                try await commit { $0.recordSendFailure(intent.id, code: code, terminal: permanent) }
                if TeamsErrors.isMembershipLoss(code) { throw error }
                if !permanent { deferredConversations.insert(intent.conversationId) }
                continue
            }
            acceptedOutbox.insert(intentID)
            messageEchoes.accept(intent, messages: cache?.threads[intent.conversationId]?.messages ?? [], uid: uid)
            onDelivery?(intent)
            try await retireAcceptedOutbox(intentID)
        }
        for pending in cache?.commands ?? [] where pending.error == nil {
            let intentID = pending.id, lease = Date().timeIntervalSince1970 * 1000 + 30000
            try await commit { value in
                if let index = value.commands?.firstIndex(where: { $0.id == intentID }), (value.commands?[index].leaseUntil ?? 0) <= Date().timeIntervalSince1970 * 1000 {
                    value.commands?[index].leaseUntil = lease; value.commands?[index].attempted = true
                }
            }
            guard let intent = cache?.commands?.first(where: { $0.id == intentID && $0.leaseUntil == lease }) else { continue }
            do {
                let _: TeamBotAck = try await execute(intent.action, payload: intent.payload, commandId: intent.commandId, life: life)
                try await commit { $0.commands?.removeAll { $0.id == intentID } }
                botsDirty = true
            } catch {
                let code = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                let permanent = TeamsErrors.isSafetyRefusal(code) || ["INVALID_INPUT", "COMMAND_ID_CONFLICT", "BOT_REVISION_CONFLICT", "MAINTAINER_REQUIRED"].contains(code)
                try await commit { value in if let index = value.commands?.firstIndex(where: { $0.id == intentID }) {
                    value.commands?[index].leaseUntil = nil; if permanent { value.commands?[index].error = code }
                } }
                if !permanent { throw error }
            }
        }
    }

    /// Scope is the requesting member, even when a conversation is open in another pane.
    func taskReport(team: TeamSummary, viewer: String, csv: Bool) async throws -> Data {
        let life = lifecycle
        func checkOwner() throws {
            try checkSession(life)
            guard viewing, membershipReady, !revoked, !listenersFailed, uid == viewer,
                  teamId == team.id, generation == team.generation else { throw TeamMessageFailure(code: "STALE_MEMBERSHIP") }
        }
        var report = TeamTaskReport(viewer: .init(uid: viewer, generation: team.generation),
                                    generatedAt: Int64(Date().timeIntervalSince1970 * 1000))
        var after: String?
        repeat {
            try checkOwner()
            let payload: [String: Any] = after.map { ["after": $0] } ?? [:]
            let page: TeamTaskList = try await execute("listTasks", payload: payload, life: life)
            try checkOwner()
            try report.add(page.tasks, next: page.next)
            after = page.next
        } while after != nil
        let bytes = try await Task.detached(priority: .userInitiated) { [report] in try report.bytes(csv: csv) }.value
        try checkOwner()
        return bytes
    }

    private func observeTasks(conversationId: String?, life: Int) async throws {
        let payload: [String: Any] = conversationId.map { ["conversationId": $0] } ?? [:]
        let selection = selected
        let result: TeamTaskList = try await execute("listTasks", payload: payload, life: life)
        if selected == selection { tasks = result.tasks }
    }
    func refreshTask(_ taskId: String) async throws {
        let selection = selected
        let result: TeamTask = try await execute("getTask", payload: ["taskId": taskId], life: lifecycle)
        guard selected == selection else { return }
        if let index = tasks.firstIndex(where: { $0.taskId == taskId }) { tasks[index] = result } else { tasks.append(result) }
    }
    /// Sets which Bots of a Chat judge for themselves whether to answer it, and, when given, how many of them answer one message nobody asked them about (1 to 5)
    /// and whether a message that mentions only people is judged like any other (`judge`) or is for them alone (`quiet`); what is left out is left as it is.
    /// The listener brings the new setting.
    func setConversationAutoReply(_ conversationId: String, channelGeneration: Int?, expectedRevision: Int, targets: [String], maxReplies: Int? = nil, humanMentions: String? = nil) async throws {
        let current = cache?.conversations.first { $0.id == conversationId }?.autoReply
        var sharing: AISharingRoute?
        if AISharingRoute.expandsAutoReply(previous: current?.targets ?? [], next: targets,
                                           moreReplies: (maxReplies ?? 0) > (current?.maxReplies ?? 1),
                                           newMentions: humanMentions == "judge" && current?.humanMentions != "judge") {
            let route = AISharingRoute(bots: targets, scope: teamId + "/" + conversationId, purpose: "autoReply")
            let life = lifecycle
            guard await SafetyConsent.shared.request(route) else { throw CancellationError() }
            try checkSession(life)
            sharing = route
        }
        var payload: [String: Any] = ["conversationId": conversationId, "expectedRevision": expectedRevision, "targets": targets]
        payload["channelGeneration"] = try checkedAdmission(conversationId, expected: channelGeneration)
        if let maxReplies { payload["maxReplies"] = maxReplies }
        if let humanMentions { payload["humanMentions"] = humanMentions }
        let _: TeamAutoReplyAck = try await execute("setConversationAutoReply", payload: payload, life: lifecycle, sharing: sharing)
    }
    /// Sets what one Bot of a Chat may use here, within what it published: `scope` is the whole narrowing, `nil` lifts it. `expectedRevision` is the revision
    /// of that Bot's entry in the Chat (0 when it has none), so a change someone else made meanwhile is not written over. The listener brings the new setting.
    /// Returns the revision of the Bot's entry that the write made: the Chat's listener has brought it once its entry has reached it.
    @discardableResult
    func setConversationBotScope(_ conversationId: String, channelGeneration: Int?, sharedBotId: String, expectedRevision: Int, scope: TeamBotScopeNarrowing?) async throws -> Int {
        var payload: [String: Any] = ["conversationId": conversationId, "sharedBotId": sharedBotId,
                                      "expectedRevision": expectedRevision, "scope": scope?.payload ?? NSNull()]
        payload["channelGeneration"] = try checkedAdmission(conversationId, expected: channelGeneration)
        let ack: TeamBotScopeAck = try await execute("setConversationBotScope", payload: payload, life: lifecycle)
        return ack.revision
    }
    /// Reads the Bot cards again: what a Bot shares may have changed under the person looking at it.
    func refreshBots() { botsDirty = true; refresh() }
    /// Stops a task: at once while it is queued or waiting, at the worker's next check while the Bot is working. A task that has already ended stays as it is.
    func cancelTask(_ taskId: String) async throws {
        do { let _: TeamTaskCancellation = try await execute("cancelTask", payload: ["taskId": taskId], life: lifecycle) }
        catch let failure as TeamMessageFailure where failure.code == "TASK_FINISHED" {}
        try await refreshTask(taskId)
    }
    /// Approves or declines the list change a task waits on. `ids` are made once per decision by the caller: sending them again after a lost
    /// answer repeats the same command, so the reply is never posted twice.
    func decideWait(_ waitId: String, taskId: String, approve: Bool, ids: TeamDecisionIds,
                    conversationId: String, expectedChannelGeneration: Int?) async throws {
        guard selected == conversationId else { throw CancellationError() }
        let life = lifecycle
        var sharing: AISharingRoute?
        if approve {
            let revision = selectedRevision
            guard let task = taskIndex().tasksByID[taskId], task.conversationId == conversationId,
                  task.wait?.waitId == waitId, !task.sharedBotId.isEmpty else { throw TeamMessageFailure(code: "WAIT_CLOSED") }
            let scope = AISharingRoute.hash([teamId, String(generation), conversationId, taskId, waitId])
            let route = AISharingRoute(bots: [task.sharedBotId], scope: scope)
            guard await SafetyConsent.shared.request(route) else { throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED") }
            guard admitsThread(conversationId, revision: revision),
                  let current = taskIndex().tasksByID[taskId], current.sharedBotId == task.sharedBotId,
                  current.wait?.waitId == waitId else { throw TeamMessageFailure(code: "WAIT_CLOSED") }
            sharing = route
        }
        let admission = try writingChannelGeneration(conversationId)
        guard admission == expectedChannelGeneration else { throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP") }
        var payload: [String: Any] = ["conversationId": selected, "waitId": waitId, "messageId": ids.messageId,
                                      "changeId": ids.changeId, "decision": approve ? "approve" : "deny"]
        payload["channelGeneration"] = admission
        let _: TeamBotAck = try await execute("decideWait", payload: payload, commandId: ids.commandId, life: life,
                                                sourceConversation: conversationId, sharing: sharing)
        try await refreshTask(taskId)
    }
    /// What a task did outside the Chat. Only its requester and the Bot's maintainer may ask.
    func listOperations(_ taskId: String) async throws -> [TeamTaskOperation] {
        let result: TeamTaskOperations = try await execute("listOperations", payload: ["taskId": taskId], life: lifecycle)
        return result.operations
    }

    func listChatSchedules(conversationId: String, channelGeneration: Int?, after: String?) async throws -> TeamChatSchedulesResult {
        let result = try await readChatSchedules(conversationId: conversationId, channelGeneration: channelGeneration, after: after)
        guard result.schedules.count <= TeamChatSchedulesResult.pageSize,
              Set(result.schedules.map(\.id)).count == result.schedules.count,
              result.nextCursor.map({ $0 != after && TeamChatSchedulesResult.validCursor($0) }) ?? true else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        return result
    }

    func chatSchedule(_ id: String, conversationId: String, channelGeneration: Int?) async throws -> TeamChatSchedule? {
        let result = try await readChatSchedules(conversationId: conversationId, channelGeneration: channelGeneration, scheduleId: id)
        guard result.nextCursor == nil, result.schedules.count <= 1,
              result.schedules.allSatisfy({ $0.isDetail(id: id, conversationId: conversationId) })
        else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return result.schedules.first
    }

    private func readChatSchedules(conversationId: String, channelGeneration: Int?, after: String? = nil,
                                   scheduleId: String? = nil) async throws -> TeamChatSchedulesResult {
        let revision = selectedRevision
        var payload = try chatSchedulePayload(conversationId, channelGeneration: channelGeneration, revision: revision)
        payload["after"] = after
        payload["scheduleId"] = scheduleId
        if scheduleId == nil { payload["summary"] = true }
        let result: TeamChatSchedulesResult = try await execute("listChatSchedules", payload: payload, life: lifecycle,
                                                               sourceConversation: conversationId)
        _ = try chatSchedulePayload(conversationId, channelGeneration: channelGeneration, revision: revision)
        guard result.schedules.allSatisfy({ $0.conversationId == conversationId }) else { throw TeamMessageFailure(code: "INVALID_DATA") }
        return result
    }

    func changeChatSchedule(_ schedule: TeamChatSchedule, action: TeamChatScheduleChange, changes: [String: String],
                            channelGeneration: Int?) async throws -> TeamChatSchedule {
        let revision = selectedRevision
        var payload = try chatSchedulePayload(schedule.conversationId, channelGeneration: channelGeneration, revision: revision)
        let life = lifecycle
        var sharing: AISharingRoute?
        if action == .update || action == .resume {
            guard !schedule.sharedBotId.isEmpty else { throw TeamMessageFailure(code: "INVALID_DATA") }
            let scope = AISharingRoute.hash([teamId, String(generation), schedule.conversationId, schedule.id])
            let route = AISharingRoute(bots: [schedule.sharedBotId], scope: scope, scheduled: true)
            guard await SafetyConsent.shared.request(route) else { throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED") }
            try checkSession(life)
            payload = try chatSchedulePayload(schedule.conversationId, channelGeneration: channelGeneration, revision: revision)
            sharing = route
        }
        let fields = changes.filter { ["title", "prompt", "cron", "timeZone"].contains($0.key) }
        let change = TeamChatScheduleCommands.Change(conversationId: schedule.conversationId, channelGeneration: channelGeneration,
                                                     scheduleId: schedule.id, revision: schedule.revision, action: action, fields: fields)
        let commandId = chatScheduleCommands.id(for: change)
        payload["scheduleId"] = schedule.id
        payload["expectedRevision"] = schedule.revision
        payload["action"] = action.rawValue
        for (key, value) in fields { payload[key] = value }
        do {
            let result: TeamChatScheduleResult = try await execute("changeChatSchedule", payload: payload, commandId: commandId, life: life,
                                                                  sourceConversation: schedule.conversationId, sharing: sharing)
            guard result.schedule.isDetail(id: schedule.id, conversationId: schedule.conversationId, afterRevision: schedule.revision) else {
                throw TeamMessageFailure(code: "INVALID_DATA")
            }
            chatScheduleCommands.resolve(change, id: commandId)
            _ = try chatSchedulePayload(schedule.conversationId, channelGeneration: channelGeneration, revision: revision)
            return result.schedule
        } catch {
            // A dropped response, malformed acknowledgement or server error may follow a committed change.
            if life == lifecycle, let failure = error as? TeamMessageFailure,
               (400..<500).contains(failure.statusCode ?? 0), failure.code != "SERVICE_UNAVAILABLE" {
                chatScheduleCommands.resolve(change, id: commandId)
            }
            throw error
        }
    }

    private func chatSchedulePayload(_ id: String, channelGeneration: Int?, revision: Int) throws -> [String: Any] {
        guard admitsThread(id, revision: revision) else { throw CancellationError() }
        guard let conversation = cache?.conversations.first(where: { $0.id == id }), TeamChatSchedule.supports(kind: conversation.kind),
              conversation.participants.contains("user:\(uid)") else { throw TeamMessageFailure(code: "SCHEDULE_MANAGEMENT_DENIED") }
        let current = try writingChannelGeneration(id)
        guard current == channelGeneration else { throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP") }
        var payload: [String: Any] = ["conversationId": id]
        payload["channelGeneration"] = channelGeneration
        return payload
    }
    /// The maintainer states what happened to an action nobody could verify. The task is read again either way: a refusal often means it has moved.
    func resolveOperation(_ taskId: String, operationId: String, happened: Bool) async throws {
        do { let _: TeamOperationResolved = try await execute("resolveOperation", payload: ["taskId": taskId, "operationId": operationId, "resolution": happened ? "succeeded" : "failed"], life: lifecycle) }
        catch { try? await refreshTask(taskId); throw error }
        try await refreshTask(taskId)
    }
    func openArtifact(_ artifactId: String) async throws {
        let selection = selected
        let result: TeamArtifact = try await execute("readArtifact", payload: ["artifactId": artifactId], life: lifecycle)
        if selected == selection { artifact = result }
    }
    func closeArtifact() { artifact = nil }
    /// One revision of a shared document: the latest, or the one named.
    func readArtifact(_ artifactId: String, revision: Int? = nil) async throws -> TeamArtifact {
        var payload: [String: Any] = ["artifactId": artifactId]
        if let revision { payload["revision"] = revision }
        return try await execute("readArtifact", payload: payload, life: lifecycle)
    }
    func listArtifactRevisions(_ artifactId: String) async throws -> TeamArtifactRevisions {
        try await execute("listArtifactRevisions", payload: ["artifactId": artifactId], life: lifecycle)
    }
    /// Saves `draft` as the revision after `expectedRevision`, or saves nothing when someone saved first (`ARTIFACT_REVISION_CONFLICT`).
    func reviseArtifact(_ artifactId: String, expectedRevision: Int, operationId: String, draft: TeamDocumentDraft) async throws {
        let _: TeamArtifactRevised = try await execute("reviseArtifact", payload: ["artifactId": artifactId, "expectedRevision": expectedRevision,
                                                                                  "operationId": operationId, "document": draft.payload], life: lifecycle)
    }
    /// A Bot's shared list as it is now. It is read on demand: the list is not part of the message stream.
    func readList(_ sharedBotId: String) async throws -> TeamSharedList {
        try await execute("readList", payload: ["sharedBotId": sharedBotId], life: lifecycle)
    }
    /// Saves `changes` on top of `expectedDataRevision`, or saves nothing. Sending the same `operationId` again repeats the same
    /// request, so a save whose answer was lost is not applied twice.
    /// A page of the list's history, newest first; `beforeRevision` is the oldest revision of the page before.
    func listHistory(_ sharedBotId: String, beforeRevision: Int? = nil) async throws -> TeamSharedListHistory {
        var payload: [String: Any] = ["sharedBotId": sharedBotId]
        if let beforeRevision { payload["beforeRevision"] = beforeRevision }
        return try await execute("listHistory", payload: payload, life: lifecycle)
    }
    /// A page of a Bot's auto-reply log, newest verdict first, for the person who maintains the Bot (anyone else is refused: `MAINTAINER_REQUIRED`). `conversationId`
    /// asks for one Chat; `cursor` is the `nextCursor` of the page before; the service gives at most `TeamExecutionContract.triageLimit` rows.
    func listTriage(_ sharedBotId: String, conversationId: String? = nil, cursor: String? = nil, limit: Int = TeamTriageRules.page) async throws -> TeamTriagePage {
        var payload: [String: Any] = ["sharedBotId": sharedBotId, "limit": limit]
        if let conversationId { payload["conversationId"] = conversationId }
        if let cursor { payload["cursor"] = cursor }
        do { return try await execute("listTriage", payload: payload, life: lifecycle) } catch is DecodingError { throw TeamMessageFailure(code: "INVALID_DATA") }
    }
    /// Looks the verdicts of these tasks of a Bot DM up in the Bot's log, once each, for `triageReasons`. The reason of a silence is a courtesy: a log that cannot be
    /// read, or a task with no row in it, leaves the line that says the Bot did not reply as it was. Only ever asked for by the Bot's maintainer.
    func loadTriageReasons(sharedBotId: String, conversationId: String, taskIds: [String]) async {
        var seen = Set<String>()
        let fresh = taskIds.filter { !triageLooked.contains($0) && triageReasons[$0] == nil && seen.insert($0).inserted }
        guard active, !revoked, !fresh.isEmpty else { return }
        triageLooked.formUnion(fresh)
        let life = lifecycle
        var found: [String: TeamTriageItem] = [:]
        do {
            let limit = TeamExecutionContract.triageLimit
            for start in stride(from: 0, to: fresh.count, by: limit) {
                try Task.checkCancellation()
                guard life == lifecycle, active else { return }
                let ids = Array(fresh[start..<min(start + limit, fresh.count)])
                let page: TeamTriagePage = try await execute("listTriage", payload: [
                    "sharedBotId": sharedBotId, "conversationId": conversationId, "taskIds": ids
                ], life: life)
                let requested = Set(ids)
                for item in page.items where item.conversationId == conversationId && requested.contains(item.taskId) {
                    found[item.taskId] = item
                }
            }
        } catch {
            // Lookup is best effort. Keep any batches that already arrived.
        }
        guard life == lifecycle else { return }
        // A search that was cut short by the screen asking again is not a look: what it did not find is looked for by the next one.
        if Task.isCancelled { triageLooked.subtract(fresh.filter { found[$0] == nil }) }
        guard active, life == lifecycle, !found.isEmpty else { return }
        triageReasons.merge(found) { _, new in new }
    }
    // MARK: Held replies (Bot v3 B6)

    /// The replies of these Bots that wait for this person to let them go, newest first, each tagged with its Bot: in one Chat, or in every one. A Bot the service says is not
    /// theirs adds nothing; if that is every Bot the answer is `MAINTAINER_REQUIRED`. The service keeps a held reply where only the Bot's maintainer can read it.
    func listHeldReplies(_ sharedBotIds: [String], conversationId: String? = nil) async throws -> [TeamHeldReply] {
        let life = lifecycle
        return try await TeamHeldRules.read(sharedBotIds) { [self] ids in
            do {
                let answer: TeamHeldAnswer = try await execute("listHeldReplies", payload: TeamHeldRules.listPayload(sharedBotIds: ids, conversationId: conversationId), life: life)
                return answer.replies
            } catch is DecodingError { throw TeamMessageFailure(code: "INVALID_DATA") }
        }
    }
    /// Lets a held reply go: as the Bot made it, or with `text` as the maintainer changed it to. `commandId` is the one of the first attempt when this one retries it, so an
    /// approval whose answer was lost is answered again and not decided twice. A reply that is no longer held is refused with `REPLY_APPROVED`, `REPLY_REJECTED`, `REPLY_EXPIRED` or
    /// `REPLY_SUPERSEDED`, for whichever came first.
    func approveReply(_ taskId: String, text: String?, commandId: String) async throws -> TeamHeldDecision {
        do { return try await execute("approveReply", payload: TeamHeldRules.approvePayload(taskId: taskId, text: text), commandId: commandId, life: lifecycle) } catch is DecodingError { throw TeamMessageFailure(code: "INVALID_DATA") }
    }
    /// Drops a held reply: nothing is posted. Refused like an approval when the reply is no longer held.
    func rejectReply(_ taskId: String, commandId: String) async throws -> TeamHeldDecision {
        do { return try await execute("rejectReply", payload: TeamHeldRules.rejectPayload(taskId: taskId), commandId: commandId, life: lifecycle) } catch is DecodingError { throw TeamMessageFailure(code: "INVALID_DATA") }
    }
    func writeList(_ sharedBotId: String, operationId: String, expectedDataRevision: Int, changes: [TeamSharedListChange]) async throws {
        let _: TeamSharedListWritten = try await execute("writeList", payload: ["sharedBotId": sharedBotId, "operationId": operationId,
                                                                             "expectedDataRevision": expectedDataRevision, "changes": changes.map(\.payload)], life: lifecycle)
    }
    @discardableResult
    func create(kind: String, title: String, uids: [String], sharedBotIds: [String] = [], id requestedID: String? = nil) async throws -> String {
        guard active, !revoked else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        guard kind != "dm" else { throw TeamMessageFailure(code: "FRIEND_REQUIRED") }
        guard TeamBotSelection.unavailable(Set(sharedBotIds), cards: bots).isEmpty else { throw TeamMessageFailure(code: "BOT_USE_REQUIRED") }
        let id = requestedID ?? UUID().uuidString
        let participants = Array(Set([uid] + uids)).sorted()
        let intent = TeamMessageCreation(teamId: teamId, generation: generation, conversationId: id, kind: kind, title: title, participantUids: participants, sharedBotIds: sharedBotIds.isEmpty ? nil : sharedBotIds.sorted())
        try await commit { value in guard value.creation == nil else { throw TeamMessageFailure(code: "CREATION_PENDING") }; value.creation = intent }
        select(id)
        return id
    }
    /// The task may be outside the current window or may have changed on another device.
    /// A failed verification leaves the bound draft in the composer for a future retry.
    func queueAnswer(_ answer: TeamAnswerBinding, text: String, formats: [TeamMessageFormat]?) async throws {
        let revision = selectedRevision
        let id = answer.conversationId
        guard admitsThread(id, revision: revision), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.utf8.count <= 8192, TeamMessageFormat.isValid(formats ?? [], in: text)
        else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        let task: TeamTask = try await execute("getTask", payload: ["taskId": answer.taskId], life: lifecycle, sourceConversation: id)
        guard admitsThread(id, revision: revision) else { throw CancellationError() }
        try answer.verify(task, viewer: .init(uid: uid, generation: generation), team: teamId,
                          conversation: selected, admission: writingChannelGeneration(id), pending: taskIndex().pendingWaits)
        let draftIntent = TeamMessageIntent(teamId: teamId, generation: generation, conversationId: id,
            messageId: UUID().uuidString, changeId: UUID().uuidString, operation: "create", text: text,
            replyTo: answer.questionId, waitId: answer.waitId, formats: formats, channelGeneration: answer.channelGeneration)
        let intent = try await authorizeBots(draftIntent)
        try await commit { value in
            guard !value.outbox.contains(where: { $0.waitId == answer.waitId && $0.error == nil })
            else { throw TeamMessageFailure(code: "MESSAGE_IN_FLIGHT") }
            value.outbox.append(intent)
        }
        refresh()
    }

    func queue(operation: String, text: String, messageId: String? = nil, replyTo: String? = nil, targets: [String] = [], files: [TeamDraftFile] = [], mentionEntities: [TeamMentionEntity]? = nil, formats: [TeamMessageFormat]? = nil, expectedChannelMode: String? = nil,
               expectedChannelGeneration: Int? = nil) async throws {
        let admission = try writingChannelGeneration(selected)
        guard admission == expectedChannelGeneration else { throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP") }
        let carries = operation == "create" && !files.isEmpty
        guard active, !revoked, !selected.isEmpty, files.isEmpty || carries, files.count <= TeamAttachments.messageFiles, files.allSatisfy({ $0.state == .ready }),
              operation == "recall" || ((carries || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) && text.utf8.count <= 8192) else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        guard TeamMessageFormat.isValid(formats ?? [], in: text) else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        if operation == "create" {
            guard let conversation = cache?.conversations.first(where: { $0.id == selected }), TeamBotSelection.canSend(in: conversation, selected: Set(targets), cards: bots) else { throw TeamMessageFailure(code: "BOT_USE_REQUIRED") }
        }
        let conversation = cache?.conversations.first { $0.id == selected }
        guard files.allSatisfy({ $0.channelGeneration == admission }) else {
            throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP")
        }
        let resolvedTargets = operation == "create" ? conversation.map { Array(TeamBotSelection.targets(in: $0, selected: Set(targets))).sorted() } : nil
        let timeZone = resolvedTargets.flatMap { targets in
            conversation.flatMap { TeamChatSchedule.submitTimeZone(kind: $0.kind, targets: targets) }
        }
        // A group or channel still takes a message for a Bot whose Desktop is off (rule 6); a Bot DM does not.
        if let blocked = TeamBotMemberRules.blockedAvailability(targets: Set(resolvedTargets ?? []), cards: bots, operation: operation, waitsForHost: conversation.map { $0.kind != "bot_dm" } ?? false) {
            throw TeamMessageFailure(code: blocked == .quota_exhausted ? "REQUEST_QUOTA_EXCEEDED" : "HOST_UNAVAILABLE")
        }
        let channelMode = operation == "create" && conversation?.kind == "channel" ? expectedChannelMode ?? conversation?.channelPosting.mode : nil
        let draftIntent = TeamMessageIntent(teamId: teamId, generation: generation, conversationId: selected, messageId: messageId ?? UUID().uuidString, changeId: UUID().uuidString, operation: operation, text: carries && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : text, replyTo: replyTo, targets: resolvedTargets ?? nil,
                                       attachments: carries ? files.map(\.uploadId) : nil, attachmentNames: carries ? files.map(\.name) : nil, mentionEntities: mentionEntities,
                                       formats: text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : formats,
                                       channelMode: channelMode, channelGeneration: admission,
                                       recoveryFiles: carries ? files.map { .init(uploadId: $0.uploadId, name: $0.name, mime: $0.mime,
                                                                                voiceMessage: $0.voiceMessage ? true : nil) } : nil,
                                       timeZone: timeZone)
        let intent = try await authorizeBots(draftIntent)
        try await commit { $0.outbox.append(intent) }; refresh()
    }
    func confirmChannelRetry(_ id: String, mode: String) async throws {
        let changeId = UUID().uuidString
        let admission = try writingChannelGeneration(selected)
        try await commit { value in
            guard let index = value.outbox.firstIndex(where: { $0.id == id }),
                  value.outbox[index].error == "CHANNEL_MODE_CHANGED", value.outbox[index].replyTo == nil,
                  value.outbox[index].channelGeneration == admission else { return }
            value.outbox[index].changeId = changeId
            value.outbox[index].channelMode = mode
            value.outbox[index].error = nil
            value.outbox[index].attempted = nil
        }
        refresh()
    }
    func verifiedMessages(_ ids: [String], in conversationId: String) async throws -> [TeamMessage] {
        let revision = selectedRevision
        guard admitsThread(conversationId, revision: revision), ids.allSatisfy(InboxRef.safe) else { throw CancellationError() }
        let messages = selectedThread(conversationId).collection("messages")
        var verified: [TeamMessage] = []
        do {
            for start in stride(from: 0, to: ids.count, by: 30) {
                let batch = Array(ids[start..<min(ids.count, start + 30)])
                let snapshot = try await messages.whereField(FieldPath.documentID(), in: batch).getDocuments(source: .server)
                guard admitsThread(conversationId, revision: revision), !Task.isCancelled else { throw CancellationError() }
                verified += try snapshot.documents.map(decodeMessage)
            }
        } catch {
            if admitsThread(conversationId, revision: revision),
               (error as NSError).code == FirestoreErrorCode.permissionDenied.rawValue { denyThread(conversationId) }
            throw error
        }
        return verified
    }

    /// Keep the bounded notice context live without refetching it for changes elsewhere in the conversation.
    func observeNotificationWindow(in conversationId: String, first: Int, apply: (TeamNotificationWindow) -> Void) async throws {
        let revision = selectedRevision
        guard first > 0, first <= Int.max - TeamNotificationWindow.width,
              admitsThread(conversationId, revision: revision) else { throw CancellationError() }
        let query = selectedThread(conversationId).collection("messages")
            .whereField("seq", isGreaterThanOrEqualTo: first)
            .whereField("seq", isLessThan: first + TeamNotificationWindow.width).order(by: "seq")
        let (pages, events) = AsyncThrowingStream<QuerySnapshot, Error>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let listener = query.addSnapshotListener(includeMetadataChanges: true) { snapshot, error in
            if let error { events.finish(throwing: error) }
            else if let snapshot, !snapshot.metadata.isFromCache { events.yield(snapshot) }
        }
        defer { listener.remove(); events.finish() }
        do {
            for try await page in pages {
                try Task.checkCancellation()
                guard admitsThread(conversationId, revision: revision) else { throw CancellationError() }
                apply(try TeamNotificationWindow(first: first, messages: page.documents.map(decodeMessage)))
            }
        } catch {
            if admitsThread(conversationId, revision: revision),
               (error as NSError).code == FirestoreErrorCode.permissionDenied.rawValue { denyThread(conversationId) }
            throw error
        }
    }

    func postHistory(_ postId: String, before: Int? = nil) async throws -> TeamPostPage {
        let id = selected, revision = selectedRevision
        var request: [String: Any] = ["action": "postHistory", "conversationId": id, "postId": postId]
        if let before { request["before"] = before }
        let page: TeamPostPage = try await call(request, life: lifecycle)
        guard admitsThread(id, revision: revision) else { throw CancellationError() }
        return page
    }
    func pause(_ bot: TeamBotCard) async throws {
        guard active, !revoked, bot.maintainer == TeamMemberRef(uid: uid, generation: generation), bot.state == "published" else { throw TeamMessageFailure(code: "MAINTAINER_REQUIRED") }
        let intent = TeamExecutionIntent(commandId: UUID().uuidString, action: "pauseSharedBot", sharedBotId: bot.sharedBotId, expectedRevision: bot.revision)
        try await commit { if $0.commands == nil { $0.commands = [] }; $0.commands?.append(intent) }
        refresh()
    }
    func discardCommand(_ commandId: String) async throws {
        try await commit { value in
            guard let intent = value.commands?.first(where: { $0.id == commandId }), intent.error != nil,
                  (intent.leaseUntil ?? 0) <= Date().timeIntervalSince1970 * 1000 else { throw TeamMessageFailure(code: "MESSAGE_IN_FLIGHT") }
            value.commands?.removeAll { $0.id == commandId }
        }
        refresh()
    }
    func discard(_ id: String) async throws {
        // The files of a message that was refused are no message's: they are given up, so they stop counting against the sender.
        let files = cache?.outbox.first { $0.id == id && $0.error != nil }?.attachments ?? []
        try await commit { value in
            if value.outbox.contains(where: { $0.id == id && (($0.attempted == true && $0.error == nil) || ($0.leaseUntil ?? 0) > Date().timeIntervalSince1970 * 1000) }) { throw TeamMessageFailure(code: "MESSAGE_IN_FLIGHT") }
            value.outbox.removeAll { $0.id == id }
        }
        for uploadId in files { await cancelUpload(uploadId) }
    }

    // MARK: Files

    /// Uploads one file for one conversation and has it checked (Desktop `uploadAttachment`). Each step has its own stable command
    /// id, so a step repeated after a lost answer is the same step. Throws the service's code when the file is refused
    /// (`UPLOAD_TYPE_MISMATCH`, `UPLOAD_DIGEST_MISMATCH`, `UPLOAD_QUOTA_EXCEEDED`, …) and `INVALID_SESSION` when this team was
    /// closed or the account changed meanwhile: nothing more is sent then.
    func upload(conversationId: String, uploadId: String, name: String, mime: String, data: Data, channelGeneration: Int?, voiceMessage: Bool = false, progress: @MainActor (Int) -> Void) async throws {
        let life = lifecycle
        guard try writingChannelGeneration(conversationId) == channelGeneration else {
            throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP")
        }
        let digest = await Task.detached { TeamAttachments.sha256Hex(data) }.value
        var payload: [String: Any] = ["conversationId": conversationId, "uploadId": uploadId,
                                      "name": name, "mime": mime, "byteLength": data.count, "sha256": digest]
        payload["channelGeneration"] = channelGeneration
        if voiceMessage { payload["voiceMessage"] = true }
        let created: TeamUploadView = try await insist { try await self.execute("createUpload", payload: payload, commandId: "\(uploadId)_c", life: life) }
        guard created.uploadId == uploadId else { throw TeamMessageFailure(code: "UPLOAD_FAILED") }
        if created.state == "verified" { progress(data.count); return }
        let plan = try created.uploadPlan(byteLength: data.count)
        var sent = plan.sent
        if sent > 0 { progress(sent) }
        for (indices, newBytes) in plan.pending {
            let body = try await Self.encodeUploadParts(data, indices: indices, uploadId: uploadId, teamId: teamId, generation: generation)
            try await insist {
                let response = try await self.post(action: "putUploadParts", life: life, timeout: 90) { body }
                let ack = try JSONDecoder().decode(TeamUploadedPartsAck.self, from: response)
                guard ack.index == indices.lowerBound else { throw TeamMessageFailure(code: "UPLOAD_FAILED") }
            }
            sent += newBytes
            progress(sent)
        }
        let checked: TeamUploadView = try await insist { try await self.execute("finalizeUpload", payload: ["uploadId": uploadId], commandId: "\(uploadId)_f", life: life, timeout: 60) }
        guard checked.uploadId == uploadId, checked.state == "verified" else { throw TeamMessageFailure(code: checked.code ?? "UPLOAD_FAILED") }
    }

    nonisolated private static func encodeUploadParts(_ data: Data, indices: Range<Int>, uploadId: String, teamId: String, generation: Int) async throws -> Data {
        let parts = try indices.map { index in
            try Task.checkCancellation()
            let bytes = TeamAttachments.partRange(index, byteLength: data.count)
            return data[(data.startIndex + bytes.lowerBound)..<(data.startIndex + bytes.upperBound)].base64EncodedString()
        }
        let body: [String: Any] = [
            "schemaVersion": 1, "commandId": "\(uploadId)_p\(indices.lowerBound)", "teamId": teamId, "generation": generation,
            "action": "putUploadParts", "payload": ["uploadId": uploadId, "index": indices.lowerBound, "data": parts],
        ]
        try TeamExecutionContract.validate(body)
        // The request cap is based on the encoded part lengths. Escaping slashes in base64 would add bytes.
        return try JSONSerialization.data(withJSONObject: body, options: .withoutEscapingSlashes)
    }

    /// Gives up a file that no message carries. Best effort: one that is not given up here ends by itself after a day.
    func cancelUpload(_ uploadId: String) async {
        let _: TeamBotAck? = try? await execute("cancelUpload", payload: ["uploadId": uploadId], life: lifecycle)
    }

    func thumbnail(_ file: TeamMessageAttachment, in conversation: String) async throws -> CGImage? {
        let life = lifecycle, revision = selectedRevision
        func checkOwner() throws {
            try checkSession(life)
            guard !conversation.isEmpty, admitsThread(conversation, revision: revision),
                  file.isImage, file.revoked != true else { throw CancellationError() }
        }
        try checkOwner()
        if let known = pictures.image(for: file.attachmentId) { return known }
        return try await thumbnailBudget.withCapacity(bytes: file.byteLength) {
            // Waiting may outlive the selected conversation, or a previous request may have filled the cache.
            try checkOwner()
            if let known = pictures.image(for: file.attachmentId) { return known }
            let data = try await download(file)
            try checkOwner()
            let thumbnail = await withTaskGroup(of: CGImage?.self) { group in
                _ = group.addTaskUnlessCancelled(priority: .utility) {
                    guard !Task.isCancelled else { return nil }
                    return TeamPictures.small(data, side: 720)
                }
                return await group.next() ?? nil
            }
            try checkOwner()
            if let thumbnail { pictures.store(thumbnail, for: file.attachmentId) }
            return thumbnail
        }
    }

    /// A file of a message, whole and checked against what the message says it is. Asked of the service every time and kept nowhere:
    /// only someone who reads that conversation now is answered.
    func download(_ file: TeamMessageAttachment) async throws -> Data {
        let life = lifecycle, id = selected, revision = selectedRevision
        guard !id.isEmpty, admitsThread(id, revision: revision) else { throw CancellationError() }
        let download = try TeamAttachments.Download(file: file)
        var nextIndex: Int? = 0
        while let index = nextIndex {
            try Task.checkCancellation()
            guard admitsThread(id, revision: revision) else { throw CancellationError() }
            let batch = try await response([
                "schemaVersion": 1, "commandId": UUID().uuidString, "action": "readAttachmentParts",
                "payload": ["attachmentId": file.attachmentId, "index": index],
            ], life: life, timeout: 90)
            nextIndex = try await download.append(batch)
        }
        let data = try await download.finish()
        try checkSession(life)
        guard admitsThread(id, revision: revision) else { throw CancellationError() }
        return data
    }

    /// Every resume validates the currently selected conversation and the exact verified bytes.
    private struct VoiceSubmission: Decodable {
        struct Receipt: Decodable { let taskId: String }
        let tasks: [Receipt]
    }

    func submitVoice(_ id: String, bot: String, text: String) async throws -> String {
        let route = AISharingRoute(bots: [bot], scope: teamId + "/" + id)
        guard await SafetyConsent.shared.request(route) else { throw CancellationError() }
        guard validCallText(text), !offline, !revoked, selected == id,
              let conversation = cache?.conversations.first(where: { $0.id == id && $0.kind == "bot_dm" }),
              conversation.participants.filter({ $0.hasPrefix("shared_bot:") }) == ["shared_bot:" + bot],
              bots.contains(where: { $0.sharedBotId == bot && $0.selectable && $0.ready }) else { throw CancellationError() }
        let key = UUID().uuidString
        let receipt: VoiceSubmission = try await execute("submit", payload: ["messageId": key, "changeId": key,
            "conversationId": id, "targets": [bot], "voiceTurn": true, "text": text.trimmingCharacters(in: .whitespacesAndNewlines)],
            commandId: key, life: lifecycle, sourceConversation: id, sharing: route)
        guard receipt.tasks.count == 1, let task = receipt.tasks.first, !task.taskId.isEmpty else { throw CancellationError() }
        return task.taskId
    }

    func cancelVoice(_ id: String, task: String) async throws {
        guard !offline, !revoked, selected == id else { throw CancellationError() }
        let _: TeamTaskCancellation = try await execute("cancelTask", payload: ["taskId": task], life: lifecycle, sourceConversation: id)
    }

    func authorizeVoicePlayback(_ file: TeamMessageAttachment, messageId: String) async throws {
        struct Grant: Decodable {
            let attachmentId, messageId, conversationId, sha256: String
            let byteLength: Int
        }
        let id = selected, revision = selectedRevision
        guard !offline, !id.isEmpty, admitsThread(id, revision: revision) else { throw CancellationError() }
        let grant: Grant = try await execute("readAttachmentParts",
            payload: ["attachmentId": file.attachmentId, "index": 0, "metadataOnly": true],
            life: lifecycle, sourceConversation: id)
        try Task.checkCancellation()
        guard !offline, admitsThread(id, revision: revision), grant.attachmentId == file.attachmentId,
              grant.messageId == messageId, grant.conversationId == id,
              grant.sha256 == file.sha256, grant.byteLength == file.byteLength else {
            throw TeamMessageFailure(code: "ATTACHMENT_REVOKED")
        }
    }

    func retryReplyVoice(taskId: String, changeId: String, conversationId: String, sharedBotID: String?) async throws {
        let revision = selectedRevision
        guard selected == conversationId, !offline,
              let bot = sharedBotID ?? taskIndex().tasksByID[taskId]?.sharedBotId else { throw CancellationError() }
        let route = AISharingRoute(bots: [bot], scope: teamId + "/" + conversationId, purpose: "botSpeech")
        guard await SafetyConsent.shared.request(route), admitsThread(conversationId, revision: revision), !offline
        else { throw CancellationError() }
        let _: TeamBotAck = try await execute("retryReplyVoice", payload: ["taskId": taskId, "changeId": changeId],
                                               life: lifecycle, sourceConversation: conversationId, sharing: route)
    }

    func revokeAttachment(_ attachmentId: String, conversationId: String, expectedChannelGeneration: Int?) async throws {
        guard selected == conversationId else { throw CancellationError() }
        let admission = try checkedAdmission(conversationId, expected: expectedChannelGeneration)
        var payload: [String: Any] = ["attachmentId": attachmentId, "changeId": UUID().uuidString]
        payload["channelGeneration"] = admission
        let _: TeamBotAck = try await execute("revokeAttachment", payload: payload, life: lifecycle, sourceConversation: conversationId)
    }

    private func checkedAdmission(_ conversationId: String, expected: Int?) throws -> Int? {
        let current = try writingChannelGeneration(conversationId)
        guard expected == current else { throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP") }
        return current
    }

    /// A step of an upload: tried again, a little later each time, unless the answer will not change by asking again.
    private func insist<T>(_ step: () async throws -> T) async throws -> T {
        var attempt = 0
        while true {
            try Task.checkCancellation()
            do { return try await step() } catch {
                let code = (error as? TeamMessageFailure)?.code ?? ""
                if attempt >= 3 || TeamAttachments.isFinal(code) || error is CancellationError || (error as? URLError)?.code == .cancelled { throw error }
                try await Task.sleep(for: .milliseconds(500 << attempt))
                attempt += 1
            }
        }
    }
    func discardCreation() async throws { try await commit { value in
        if (value.creation?.attempted == true && value.creation?.error == nil) || (value.creation?.leaseUntil ?? 0) > Date().timeIntervalSince1970 * 1000 { throw TeamMessageFailure(code: "MESSAGE_IN_FLIGHT") }; value.creation = nil
    } }
    /// Marks the open conversation read up to its newest loaded message (the header action).
    func markRead() async throws {
        let id = selected
        try await markRead(conversationId: id, lastReadSeq: cache?.threads[id]?.messages.map(\.seq).max() ?? 0)
    }
    /// Sends the `read` command for any conversation of the directory. Nothing happens offline or for a
    /// watermark of 0. The listener of `reads/{uid}` and this acknowledgement both only ever raise `lastReadSeq`.
    func markRead(conversationId id: String, lastReadSeq seq: Int) async throws {
        guard active, !revoked, !offline, !id.isEmpty, seq > 0 else { return }
        let value: TeamMessageAck = try await call(["action": "read", "conversationId": id, "lastReadSeq": seq], life: lifecycle)
        if let index = cache?.conversations.firstIndex(where: { $0.id == id }) {
            let lastReadSeq = max(cache?.conversations[index].lastReadSeq ?? 0, value.lastReadSeq ?? 0)
            cache?.conversations[index].lastReadSeq = lastReadSeq
            let confirmed = max(cache?.conversations[index].confirmedReadSeq ?? 0, value.lastReadSeq ?? 0)
            cache?.conversations[index].confirmedReadSeq = confirmed
        }
    }
    private func observeInboxSignals(life: Int, viewingEpoch: Int) {
        guard active, viewing, lifecycle == life, viewEpoch == viewingEpoch else { return }
        let inbox = InboxStore.shared
        let (authority, revisions) = withObservationTracking {
            (inbox.cloudAuthorityRevision, inbox.uid == uid ? inbox.signalRevisions ?? [:] : [:])
        } onChange: { [weak self] in
            Task { @MainActor in self?.observeInboxSignals(life: life, viewingEpoch: viewingEpoch) }
        }
        if directoryReadAuthority != authority {
            directoryReadAuthority = authority
            directoryReads.updateDirectory([])
            if directoryFromServer, inbox.uid == uid {
                directoryReads.updateDirectory(directory.confirmedIDs)
            }
        }
        directoryReads.updateSignals(revisions)
        refreshDirectoryReads()
    }

    private func refreshDirectoryReads() {
        directoryReadSignal &+= 1
        guard active, directoryFromServer, !directoryReadsUnsupported, directoryReads.hasPending, directoryReadTask == nil else { return }
        let life = lifecycle, watch = watchGeneration
        directoryReadTask = Task { [weak self] in
            guard let self else { return }
            defer { if self.watchGeneration == watch { self.directoryReadTask = nil } }
            var retryDelay = 1
            while !Task.isCancelled, self.watchGeneration == watch, self.directoryFromServer, let request = self.directoryReads.takeRequest() {
                let signal = self.directoryReadSignal
                do {
                    let page: TeamDirectoryReads = try await self.call(["action": "readStates", "conversationIds": request.ids], life: life)
                    guard !Task.isCancelled, self.watchGeneration == watch else { return }
                    self.directoryReads.receive(page.states, for: request)
                    if ["INVALID_INPUT", "INVALID_COMMAND", "NOT_FOUND"].contains(self.error) { self.error = "" }
                    let denied = self.directoryReads.denied.intersection(request.ids)
                    for id in denied { self.denyThread(id) }
                    if !denied.isEmpty, InboxStore.shared.uid == self.uid {
                        InboxStore.shared.discardDeniedTeamRows(Set(denied.map {
                            InboxRef(kind: .team, sourceId: self.teamId, conversationId: $0, generation: self.generation)
                        }))
                    }
                    if self.directoryReads.hasPending {
                        do { try await Task.sleep(for: .milliseconds(75)) } catch { return }
                    }
                    retryDelay = 1
                } catch {
                    guard !Task.isCancelled, self.watchGeneration == watch else { return }
                    if let failure = error as? TeamMessageFailure {
                        if failure.code == "SERVICE_SCOPE_UNSUPPORTED" {
                            self.directoryReadsUnsupported = true
                            self.directoryReads.updateDirectory([])
                            return
                        }
                        if [400, 404].contains(failure.statusCode ?? 0) || ["INVALID_INPUT", "INVALID_COMMAND", "NOT_FOUND"].contains(failure.code) {
                            self.error = failure.code
                            self.directoryReads.retry(request)
                            // A signal received during the request also warrants another attempt.
                            if signal == self.directoryReadSignal { return }
                            continue
                        }
                    }
                    do { try await Task.sleep(for: .seconds(retryDelay)) } catch { return }
                    self.directoryReads.retry(request)
                    retryDelay = min(30, retryDelay * 2)
                }
            }
        }
    }

    func inboxRow(for conversation: TeamMessageConversation) -> InboxRow? {
        let inbox = InboxStore.shared
        guard active, !revoked, uid == inbox.uid else { return nil }
        let ref = InboxRef(kind: .team, sourceId: teamId, conversationId: conversation.id, generation: generation)
        guard directoryFromServer, directoryReadAuthority == inbox.cloudAuthorityRevision else { return inbox.row(ref) }
        guard !directoryReads.denied.contains(conversation.id) else { return nil }
        let compact = directoryReads.states[conversation.id]?.inboxRow(for: ref, title: conversation.title, lastSeq: conversation.lastSeq)
        return inbox.teamRow(ref, directory: compact)
    }

    var listedConversations: [TeamMessageConversation] {
        let conversations = cache?.conversations ?? []
        return conversations.filter { mayDisplayConversation($0.id) }
    }

    func unread(of conversation: TeamMessageConversation) -> InboxUnread {
        guard let row = inboxRow(for: conversation) else { return InboxUnread() }
        return conversation.badge(row, directoryCursor: directoryReads.states[conversation.id]?.unreadSourceCursor)
    }
    /// Every listed conversation has delivered its read mark.
    var readsReady: Bool { directoryReady && readsPending.isEmpty }
    /// Sum of the unread messages of every conversation of this team.
    var unreadTotal: Int { (cache?.conversations ?? []).reduce(0) { $0 + unread(of: $1).count } }
    /// The listeners deliver the saved copy (directory, or the open conversation) rather than the server's.
    var fromCache: Bool { directoryCached || (!selected.isEmpty && messagesCached) }
    private func scheduleDeadline() {
        deadline?.cancel(); deadline = nil
        let now = Date().timeIntervalSince1970 * 1000
        var expirations = tasks.filter { !$0.terminal }.map(\.deadline)
        if let status = TeamBotMemberRules.nextStatusRefresh(bots, now: now) { expirations.append(status) }
        guard active, let next = expirations.filter({ $0 > now }).min() else { return }
        let life = lifecycle
        deadline = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds((next - now) / 1000))
                guard let self, self.active, self.lifecycle == life else { return }
                let current = Date().timeIntervalSince1970 * 1000
                self.bots = self.bots.map { $0.expiringStatus(at: current) }
                self.botsDirty = true
                self.refresh()
            } catch {}
        }
    }
    private func scheduleRetry() {
        retry?.cancel(); retry = nil
        guard active, let cache else { return }
        // An HTTP failure need not produce any new Firestore metadata or outbox work.
        var leases: [Double] = viewing && retryViewerRefresh ? [0] : []
        if !managedOutbox {
            leases = cache.outbox.filter { $0.error == nil }.map { $0.leaseUntil ?? 0 }
            leases.append(contentsOf: (cache.commands ?? []).filter { $0.error == nil }.map { $0.leaseUntil ?? 0 })
            if let creation = cache.creation, creation.error == nil { leases.append(creation.leaseUntil ?? 0) }
        }
        if tasks.contains(where: \.busy) { leases.append(Date().timeIntervalSince1970 * 1000 + 3000) }
        guard let earliest = leases.min() else { return }
        let delay = max(retryDelay, (earliest - Date().timeIntervalSince1970 * 1000) / 1000)
        retryDelay = min(30, retryDelay * 2)
        retry = Task { [weak self] in do { try await Task.sleep(for: .seconds(delay)); self?.refresh() } catch {} }
    }
    private func execute<T: Decodable>(_ action: String, payload: [String: Any], commandId: String = UUID().uuidString, life: Int,
                                       timeout: TimeInterval = 20, sourceConversation: String? = nil,
                                       sharing: AISharingRoute? = nil) async throws -> T {
        try await call(["schemaVersion": 1, "commandId": commandId, "action": action, "payload": payload], life: life, timeout: timeout,
                       sourceConversation: sourceConversation, sharing: sharing)
    }
    private func call<T: Decodable>(_ body: [String: Any], life: Int, timeout: TimeInterval = 20, sourceConversation: String? = nil,
                                    sharing: AISharingRoute? = nil) async throws -> T {
        let revision = selectedRevision
        do {
            return try JSONDecoder().decode(T.self, from: await response(body, life: life, timeout: timeout, sourceConversation: sourceConversation, sharing: sharing))
        } catch let failure as TeamMessageFailure where failure.code == "CONVERSATION_REQUIRED" {
            let payload = (body["payload"] as? [String: Any]) ?? body
            if life == lifecycle, revision == selectedRevision, body["action"] as? String != "createConversation",
               let id = payload["conversationId"] as? String, id == selected {
                denyThread(id)
            }
            throw failure
        }
    }

    func dataset(conversationId: String, body: [String: Any], from source: String? = nil) async throws -> Data {
        // The visualization composer still needs remote discovery. Standalone
        // management and provider commands never enter the public transport.
        if !DistributionFeatures.datasetManagement || !DistributionFeatures.localDataSources {
            guard (body["command"] as? [String: Any])?["action"] as? String == "discover",
                  body["action"] == nil else { throw TeamMessageFailure(code: "FEATURE_DISABLED") }
        }
        return try await response(body, life: lifecycle, dataConversation: conversationId, sourceConversation: source)
    }

    func conversationData(_ conversationId: String, request: [String: Any]) async throws -> Data {
        guard let action = request["action"] as? String, ["list", "decide", "access"].contains(action),
              !offline, selected == conversationId else { throw TeamMessageFailure(code: "CONVERSATION_REQUIRED") }
        let bytes = try await response(["action": "conversationData", "teamId": teamId, "generation": generation,
                                        "conversationId": conversationId, "request": request],
                                       life: lifecycle, dataConversation: conversationId)
        if action != "list" { conversationDataRevision &+= 1 }
        return bytes
    }

    func canRecoverCard(_ key: TeamVisualizationTransfer.CacheKey) -> Bool {
        guard viewing, !listenersFailed, key.uid == uid, key.teamID == teamId, key.generation == generation,
              admitsThread(key.conversation, revision: selectedRevision),
              let row = cache?.conversations.first(where: { $0.id == key.conversation }) else { return false }
        return row.kind != "channel" || row.channelGeneration(for: uid) == key.channelGeneration
    }

    func visualization(conversationId: String, body: [String: Any], from source: String? = nil) async throws -> [String: Any] {
        var metadata: HTTPURLResponse?
        let bytes = try await response(body, life: lifecycle, timeout: 45, dataConversation: conversationId,
                                       visualization: true, sourceConversation: source, received: { metadata = $0 })
        if body["action"] as? String == "readPart" {
            if metadata?.mimeType?.lowercased() == TeamVisualizationTransfer.partType { return ["data": bytes] }
            return ["data": try await TeamVisualizationTransfer.partResponse(bytes)]
        }
        guard var value = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
            throw TeamMessageFailure(code: "INVALID_DATA")
        }
        if body["action"] as? String == "publish", value["status"] as? String == "uploading" {
            value["binaryParts"] = TeamVisualizationTransfer.acceptsBinary(metadata?.value(forHTTPHeaderField: "Accept-Post"))
        }
        return value
    }

    func observeVisualization(conversation: String, message: String, version: String) -> () -> Void {
        let card = VisualizationCard(conversation: conversation, message: message, version: version)
        let revision = selectedRevision
        visibleVisualizations[card, default: 0] += 1
        return { [weak self] in
            guard let self, self.selectedRevision == revision, let count = self.visibleVisualizations[card] else { return }
            self.visibleVisualizations[card] = count > 1 ? count - 1 : nil
            if !self.visibleVisualizations.keys.contains(where: { $0.conversation == conversation }) {
                self.visualizationLeases[conversation] = nil
            }
        }
    }

    func checkVisualization(conversation: String, message: String, version: String) async throws {
        guard active, selected == conversation else { throw CancellationError() }
        let revision = selectedRevision
        let card = VisualizationCard(conversation: conversation, message: message, version: version)
        if let lease = visualizationLeases[conversation], ContinuousClock.now < lease.until {
            if lease.results[card] == false { throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED") }
            return
        }
        let check: Task<[VisualizationCard: Bool], Error>
        if let current = visualizationChecks[conversation] {
            check = current
        } else {
            check = Task {
                defer { if selectedRevision == revision { visualizationChecks[conversation] = nil } }
                try Task.checkCancellation()
                let cards = visibleVisualizations.keys.filter { $0.conversation == conversation }
                var results: [VisualizationCard: Bool] = [:]
                for start in stride(from: 0, to: cards.count, by: 40) {
                    let batch = cards[start..<min(start + 40, cards.count)]
                    let response = try await visualization(conversationId: conversation, body: ["action": "checkBatch",
                        "cards": batch.map { ["message": $0.message, "version": $0.version] }])
                    guard let active = response["active"] as? [Bool], active.count == batch.count else {
                        throw TeamMessageFailure(code: "INVALID_DATA")
                    }
                    for (key, allowed) in zip(batch, active) { results[key] = allowed }
                }
                try Task.checkCancellation()
                if visibleVisualizations.keys.contains(where: { $0.conversation == conversation }) {
                    visualizationLeases[conversation] = (ContinuousClock.now.advanced(by: .seconds(12)), results)
                }
                return results
            }
            visualizationChecks[conversation] = check
        }
        if try await check.value[card] == false { throw TeamMessageFailure(code: "DATA_ACCESS_REQUIRED") }
    }

    func datasetDestination(conversationId: String) -> [String: String] {
        ["team": teamId, "conversation": conversationId]
    }

    private func response(_ body: [String: Any], life: Int, timeout: TimeInterval = 20, dataConversation: String? = nil, visualization: Bool = false,
                          sourceConversation: String? = nil, received: ((HTTPURLResponse) -> Void)? = nil,
                          sharing: AISharingRoute? = nil) async throws -> Data {
        // A waiting `changes` check is held open by the server, so it has its own route and function.
        let binding = body["action"] as? String == "data" ? body["request"] as? [String: Any] : nil
        let watch = visualization && binding?["action"] as? String == "changes" && binding?["wait"] as? Bool == true
        if visualization, let dataConversation, body["action"] as? String == "putPart", let bytes = body["data"] as? Data {
            let locator = try TeamVisualizationTransfer.partLocator(body, teamID: teamId, generation: generation, conversation: dataConversation)
            return try await post(action: "putPart", life: life, timeout: timeout, dataConversation: dataConversation,
                                  visualization: true, sourceConversation: sourceConversation, partLocator: locator) { bytes }
        }
        return try await post(action: body["action"] as? String, life: life, timeout: timeout, dataConversation: dataConversation,
                       visualization: visualization, watch: watch, sourceConversation: sourceConversation, received: received, sharing: sharing) {
            if visualization, let dataConversation, body.count == 5, body["action"] as? String == "putPart",
               let message = body["message"] as? String, let version = body["version"] as? String,
               let index = body["index"] as? Int, let data = body["data"] as? String {
                return try await TeamVisualizationTransfer.uploadBody(teamID: teamId, generation: generation,
                    conversationID: dataConversation, message: message, version: version, index: index, data: data)
            }
            var body = body
            if let dataConversation {
                if visualization { body["teamId"] = teamId; body["generation"] = generation; body["conversationId"] = dataConversation }
            } else {
                body["teamId"] = teamId; body["generation"] = generation
            }
            if body["schemaVersion"] != nil { try TeamExecutionContract.validate(body) }
            return try JSONSerialization.data(withJSONObject: body)
        }
    }

    private func checkSession(_ life: Int) throws {
        try Task.checkCancellation()
        guard active, life == lifecycle, auth.currentUser?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
    }

    func roomRequest(_ id: String, channel: Int?, join: Bool) async throws -> Data {
        var body: [String: Any] = ["action": join ? "joinRoom" : "capabilities"]
        if join {
            body["teamId"] = teamId
            body["generation"] = generation
            body["conversationId"] = id
            body["channelGeneration"] = channel
        }
        let payload = try JSONSerialization.data(withJSONObject: body)
        return try await post(action: nil, life: lifecycle, timeout: 20, sourceConversation: id, room: true) { payload }
    }

    private func post(action: String?, life: Int, timeout: TimeInterval, dataConversation: String? = nil,
                      visualization: Bool = false, watch: Bool = false, sourceConversation: String? = nil, room: Bool = false,
                      partLocator: String? = nil, received: ((HTTPURLResponse) -> Void)? = nil, sharing: AISharingRoute? = nil,
                      prepare: () async throws -> Data) async throws -> Data {
        guard active, life == lifecycle, let user = auth.currentUser, user.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        let dataSelection = selectedRevision
        let sharingEpoch = SafetyConsent.shared.revocation
        func checkRequest(beforeSending: Bool = false) throws {
            try checkSession(life)
            if beforeSending, let sharing,
               sharingEpoch != SafetyConsent.shared.revocation || !SafetyConsent.shared.permits(sharing) {
                throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED")
            }
            if let source = sourceConversation ?? dataConversation,
               source != selected || dataSelection != selectedRevision {
                if dataConversation == nil { throw CancellationError() }
                throw TeamMessageFailure(code: "CONVERSATION_REQUIRED")
            }
        }
        let token = try await user.getIDToken()
        try checkRequest(beforeSending: true)
        let endpoint = room ? apiRoot.deletingLastPathComponent().appendingPathComponent("voice") :
            dataConversation == nil ? apiRoot : apiRoot.deletingLastPathComponent().appendingPathComponent(
            visualization ? (watch ? "visualization-watch" : "visualizations") : "datasets")
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"; request.timeoutInterval = timeout; request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization"); request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let partLocator {
            request.setValue(TeamVisualizationTransfer.partType, forHTTPHeaderField: "Content-Type")
            request.setValue(partLocator, forHTTPHeaderField: "X-Lingxi-Visualization-Part")
        } else if visualization, action == "readPart" {
            request.setValue(TeamVisualizationTransfer.partType + ", application/json", forHTTPHeaderField: "Accept")
        }
        request.httpBody = try await prepare()
        try checkRequest(beforeSending: true)
        var (data, response) = try await session.data(for: request)
        try checkRequest()
        // A rejected bearer can be refreshed without changing team membership. Keep the
        // original request, including the command ID, and never cross a session or selection.
        if (response as? HTTPURLResponse)?.statusCode == 401 {
            let refreshed = try await user.getIDToken(forcingRefresh: true)
            try checkRequest(beforeSending: true)
            request.setValue("Bearer \(refreshed)", forHTTPHeaderField: "Authorization")
            (data, response) = try await session.data(for: request)
            try checkRequest()
        }
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let code = (object?["error"] as? [String: Any])?["code"] as? String ?? "SERVICE_UNAVAILABLE"
            if TeamsErrors.isMembershipLoss(code) { invalidate() }
            throw TeamMessageFailure(code: code, statusCode: (response as? HTTPURLResponse)?.statusCode)
        }
        received?(http)
        return data
    }
}

/// Drains one durable queue per account and Team generation. Viewers keep their own selection and live listeners.
@MainActor
final class TeamAccountSenders {
    static let shared = TeamAccountSenders()
    private struct Viewer { weak var model: TeamMessagingModel? }
    private var uid: String?
    private var models: [TeamCommandScope: TeamMessagingModel] = [:]
    private var viewers: [TeamCommandScope: [ObjectIdentifier: Viewer]] = [:]
    private var discoveryRetry: Task<Void, Never>?
    private var rescan: (() -> Void)?
    private var discovered = Set<TeamCommandScope>()
    private var retrySeconds = 1
    private var discovery: Task<Void, Never>?
    private var auth: Auth?
    private var accountListener: AuthStateDidChangeListenerHandle?

    func start(uid: String, apiRoot: URL, auth: Auth, db: Firestore) {
        guard self.uid != uid else { rescan?(); return }
        stop()
        self.uid = uid
        self.auth = auth
        accountListener = auth.addStateDidChangeListener { [weak self] _, user in
            let current = user?.uid
            Task { @MainActor in
                guard let self, self.uid == uid, current != uid else { return }
                self.stop()
            }
        }
        rescan = { [weak self] in self?.discover(uid: uid, apiRoot: apiRoot, auth: auth, db: db) }
        rescan?()
    }

    private func discover(uid: String, apiRoot: URL, auth: Auth, db: Firestore) {
        guard discovery == nil, self.uid == uid else { return }
        discoveryRetry?.cancel()
        discoveryRetry = nil
        discovery = Task { [weak self] in
            let result = (try? await TeamCommandFiles.shared.discoverPending(uid: uid))
                ?? TeamCommandFiles.Discovery(incomplete: true)
            guard let self, !Task.isCancelled, self.uid == uid, auth.currentUser?.uid == uid else { return }
            self.discovery = nil
            for scope in result.scopes where self.discovered.insert(scope).inserted && self.models[scope] == nil {
                self.wake(scope, apiRoot: apiRoot, auth: auth, db: db)
            }
            guard result.incomplete else {
                self.discovered.removeAll()
                self.retrySeconds = 1
                return
            }
            let delay = self.retrySeconds
            self.retrySeconds = min(delay * 2, 60)
            self.discoveryRetry = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                guard !Task.isCancelled, self?.uid == uid else { return }
                self?.rescan?()
            }
        }
    }

    func attach(_ viewer: TeamMessagingModel, scope: TeamCommandScope, apiRoot: URL, auth: Auth, db: Firestore) {
        viewers[scope, default: [:]][ObjectIdentifier(viewer)] = Viewer(model: viewer)
        viewer.onQueueChanged = { [weak self] in self?.wake(scope, apiRoot: apiRoot, auth: auth, db: db) }
    }

    func detach(_ viewer: TeamMessagingModel, scope: TeamCommandScope) {
        viewer.onQueueChanged = nil
        viewers[scope]?[ObjectIdentifier(viewer)] = nil
        if viewers[scope]?.isEmpty == true { viewers[scope] = nil }
    }

    private func wake(_ scope: TeamCommandScope, apiRoot: URL, auth: Auth, db: Firestore) {
        guard let uid, auth.currentUser?.uid == uid else { return }
        if let model = models[scope], !model.revoked { model.refresh(); return }
        let model = TeamMessagingModel(apiRoot: apiRoot, auth: auth, db: db)
        models[scope] = model
        model.onIdle = { [weak self, weak model] in
            guard let self, let model, self.models[scope] === model else { return }
            self.models.removeValue(forKey: scope)
            model.stop()
        }
        model.onQueueChanged = { [weak self] in self?.forViewers(scope) { $0.refresh() } }
        model.onDelivery = { [weak self] intent in
            self?.forViewers(scope) { $0.acceptBackgroundDelivery(intent) }
        }
        model.onConversationCreated = { [weak self] id in
            self?.forViewers(scope) { $0.backgroundConversationCreated(id) }
        }
        model.onConversationDenied = { [weak self] intent in
            self?.forViewers(scope) { $0.acceptBackgroundDenial(intent) }
        }
        model.onRevoked = { [weak self, weak model] in
            guard let self, let model, self.models[scope] === model else { return }
            self.models.removeValue(forKey: scope)
            self.forViewers(scope) { $0.reconnect() }
        }
        model.start(uid: uid, scope: scope, trackAccount: false)
    }

    private func forViewers(_ scope: TeamCommandScope, _ apply: (TeamMessagingModel) -> Void) {
        for viewer in (viewers[scope] ?? [:]).values {
            if let model = viewer.model { apply(model) }
        }
    }

    func refresh() {
        for model in models.values { model.refresh() }
        if discoveryRetry != nil { rescan?() }
    }

    private func stop() {
        discovery?.cancel()
        discovery = nil
        discoveryRetry?.cancel()
        discoveryRetry = nil
        discovered.removeAll()
        retrySeconds = 1
        rescan = nil
        if let auth, let accountListener { auth.removeStateDidChangeListener(accountListener) }
        auth = nil
        accountListener = nil
        for model in models.values { model.stop() }
        models = [:]
        viewers = [:]
        uid = nil
    }
}
