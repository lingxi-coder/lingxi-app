import CoreGraphics
import FirebaseAuth
import FirebaseFirestore
import Foundation
import Observation

private struct TeamBotList: Decodable { let bots: [TeamBotCard] }
private struct TeamBotAck: Decodable {}
private struct TeamUploadedPartsAck: Decodable { let index: Int }
private struct TeamTaskList: Decodable, Sendable { let tasks: [TeamTask]; let next: String? }
private struct TeamTaskCancellation: Decodable, Sendable { let taskId: String; let state: String }
private struct TeamAutoReplyAck: Decodable, Sendable { let revision: Int }
private struct TeamBotScopeAck: Decodable, Sendable { let revision: Int }
private struct TeamMessageAck: Decodable, Sendable { let lastReadSeq: Int?; let conversationId: String? }
private struct TeamDirectoryReads: Decodable, Sendable { let states: [TeamDirectoryReadState] }
final class TeamMessageRedirectPolicy: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

@MainActor @Observable
final class TeamMessagingModel {
    private struct VisualizationCard: Hashable, Sendable {
        let conversation: String
        let message: String
        let version: String
    }
    @ObservationIgnored private var visibleVisualizations: [VisualizationCard: Int] = [:]
    @ObservationIgnored private var visualizationChecks: [String: Task<[VisualizationCard: Bool], Error>] = [:]
    @ObservationIgnored private var visualizationLeases: [String: (until: ContinuousClock.Instant, results: [VisualizationCard: Bool])] = [:]

    static let conversationFields: Set<String> = ["kind", "title", "participants", "lastSeq", "lastChangeSeq", "lastMessage", "sharedBotId", "autoReply", "botScopes"]
    private static let messageFields: Set<String> = ["seq", "author", "kind", "text", "replyTo", "createdAt", "editedAt", "recalled", "changeSeq", "changeId", "mentions", "mentionEntities", "formats", "targets", "taskId", "taskIds", "artifactId", "waitId", "approval", "decision", "resourceRef", "resourceGrant", "visualization", "attachments", "readFiles"]
    private(set) var cache: TeamMessageProjection?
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
    /// Called once when access to this team is lost (revoked membership, rejected session): the owner of the
    /// model re-reads the team list, which is the authority on what is left.
    @ObservationIgnored var onRevoked: (() -> Void)?
    @ObservationIgnored private var lifecycle = 0
    @ObservationIgnored private var running = false
    @ObservationIgnored private var again = false
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    private var retryDelay = 1.0
    @ObservationIgnored private var deadline: Task<Void, Never>?
    @ObservationIgnored private var listener: ListenerRegistration?
    @ObservationIgnored private var messageListener: ListenerRegistration?
    @ObservationIgnored private var memberListener: ListenerRegistration?
    @ObservationIgnored private var signalListener: ListenerRegistration?
    @ObservationIgnored private var readListener: ListenerRegistration?
    private let directoryReads = TeamDirectoryReadCache()
    @ObservationIgnored private var directoryReadAuthority: Int?
    @ObservationIgnored private var directoryReadTask: Task<Void, Never>?
    @ObservationIgnored private var directoryReadsUnsupported = false
    @ObservationIgnored private var changesListener: ListenerRegistration?
    @ObservationIgnored private var applyingChanges: Task<Void, Never>?
    @ObservationIgnored private var liveIDs: Set<String> = []
    @ObservationIgnored private var selectedRevision = 0
    private(set) var loadingOlder = false
    private(set) var hasOlderMessages = false
    private static let messagePageSize = 50
    private static let messageWindowSize = 200
    @ObservationIgnored private var directoryCached = true
    @ObservationIgnored private var messagesCached = true
    private var membershipReady = false
    /// The first directory snapshot of this run has arrived.
    private(set) var directoryReady = false
    /// The latest directory snapshot came from the server, not the local cache: what is missing from it is really absent.
    private(set) var directoryFromServer = false
    /// Counts the service's Bot change signals (a Bot, its tasks or its shared list changed). An open list reads itself again on each.
    private(set) var botSignals = 0
    /// The selected conversation waits for its server-backed read document before placing the divider.
    private(set) var readsPending: Set<String> = []
    /// Bumped whenever the listeners are torn down or re-created, so a callback already queued by a removed
    /// listener can tell it is stale.
    @ObservationIgnored private var watchGeneration = 0
    private var botsDirty = true
    /// The listeners were stopped by a failure; a good refresh must not hide the error until `reconnect()`.
    @ObservationIgnored private var listenersFailed = false
    @ObservationIgnored private var authListener: AuthStateDidChangeListenerHandle?
    private(set) var uid = ""
    private var teamId = ""
    private var generation = 0
    private var active = false
    private var artifactNeedsValidation = false
    private let auth: Auth
    private let db: Firestore
    @ObservationIgnored private var mediaTickets: [String: TeamAttachmentMedia] = [:]
    @ObservationIgnored private var mediaOrder: [String] = []
    private let apiRoot: URL
    private let session = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)
    /// Small copies of the pictures shown in the stream, by attachment id. In memory only, emptied when the team is closed or lost.
    @ObservationIgnored let videoPosters: NSCache<NSString, CGImage> = {
        let cache = NSCache<NSString, CGImage>()
        cache.totalCostLimit = 6 * 1024 * 1024
        return cache
    }()
    @ObservationIgnored let pictures: NSCache<NSString, CGImage> = { let cache = NSCache<NSString, CGImage>(); cache.countLimit = 40; return cache }()

    init(apiRoot: URL = TeamsApiOrigin.endpoint("v1/teams/messages"), auth: Auth = Auth.auth(), db: Firestore = Firestore.firestore()) {
        self.apiRoot = apiRoot; self.auth = auth; self.db = db
    }

    func start(uid: String, team: TeamSummary) {
        stop(); active = true; lifecycle += 1
        self.uid = uid; teamId = team.id; generation = team.generation; revoked = false; offline = true; error = ""; listenersFailed = false
        cache = nil; selected = ""; directoryCached = true; messagesCached = true; botsDirty = true; bots = []; botsLoaded = false; botsUnverified = false; tasks = []; artifact = nil; triageReasons = [:]; triageLooked = []
        directoryReady = false; directoryFromServer = false; readsPending = []
        let life = lifecycle
        authListener = auth.addStateDidChangeListener { [weak self] _, user in
            let current = user?.uid
            Task { @MainActor in guard let self, self.active, self.lifecycle == life else { return }; if current != uid { self.invalidate() } }
        }
        cache = TeamMessageProjection(version: 1, uid: uid, teamId: team.id, generation: team.generation)
        observeInboxSignals(life: life)
        watchMembers(life: life)
        task = Task { [weak self] in
            guard let self else { return }
            do { try await self.reload(); self.refresh() } catch { self.error = "STORAGE_FAILED" }
        }
    }
    /// The membership check: the viewer's `members` document must carry this team generation before the
    /// directory is read, and a different one afterwards revokes the team.
    private func watchMembers(life: Int) {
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
    private func listenDirectory(life: Int) {
        let uid = self.uid, root = db.collection("teams").document(teamId), watch = watchGeneration
        listener = root.collection("conversations").whereField("memberUids", arrayContains: uid)
            .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                Task { @MainActor in
                    guard let self, self.active, self.lifecycle == life, self.watchGeneration == watch, self.auth.currentUser?.uid == self.uid else { return }
                    if let error { self.listenerFailed(error); return }
                    guard let snapshot else { return }
                    let previous = Dictionary(uniqueKeysWithValues: (self.cache?.conversations ?? []).map { ($0.id, $0) })
                    let changed = Set(snapshot.documentChanges.map { $0.document.documentID })
                    let conversations: [TeamMessageConversation]
                    do {
                        conversations = try snapshot.documents.map { doc in
                            if !changed.contains(doc.documentID), let value = previous[doc.documentID] { return value }
                            let data = doc.data().filter { Self.conversationFields.contains($0.key) }
                            return try TeamsPointerParser.parseConversation(id: doc.documentID, data: data, lastReadSeq: 0, millis: Self.milliseconds)
                                .merging(previous[doc.documentID])
                        }
                    } catch {
                        // A conversation that breaks the stored contract is never shown half-parsed: the team's
                        // listeners stop with INVALID_DATA, as on Desktop.
                        self.invalidData()
                        return
                    }
                    self.cache?.conversations = conversations
                    if self.messageListener == nil, !self.selected.isEmpty, conversations.contains(where: { $0.id == self.selected }) { self.select(self.selected) }
                    let ids = Set(conversations.map(\.id))
                    let retainedThreads = self.cache?.threads.filter { ids.contains($0.key) } ?? [:]
                    self.cache?.threads = retainedThreads
                    self.readsPending.formIntersection(ids)
                    self.directoryReady = true
                    self.directoryCached = snapshot.metadata.isFromCache; self.directoryFromServer = !snapshot.metadata.isFromCache; self.updateOffline()
                    self.directoryReads.updateDirectory(snapshot.metadata.isFromCache ? [] : ids)
                    if !snapshot.metadata.isFromCache {
                        self.refreshDirectoryReads()
                        if !self.selected.isEmpty, !ids.contains(self.selected), self.cache?.creation?.conversationId != self.selected { self.select("") }
                        self.refresh()
                    }
                }
            }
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
    private func listenerFailed(_ error: Error) {
        let code = (error as NSError).code
        if code == FirestoreErrorCode.permissionDenied.rawValue || code == FirestoreErrorCode.unauthenticated.rawValue { invalidate() }
        else { stopListening("MESSAGE_LISTENER_FAILED") }
    }
    /// A stored conversation document broke the contract (`TeamsPointerParser`): stop and say so.
    private func invalidData() { stopListening(TeamsPointerParser.invalidDataCode) }
    /// Every listener of this team stops (as Desktop's watcher does); the saved view stays and
    /// `reconnect()` opens them again.
    private func stopListening(_ code: String) {
        removeListeners(); listenersFailed = true; offline = true; error = code
    }
    private func removeListeners() {
        watchGeneration += 1
        directoryFromServer = false
        directoryReadTask?.cancel(); directoryReadTask = nil
        directoryReadsUnsupported = false
        directoryReads.updateDirectory([])
        listener?.remove(); messageListener?.remove(); memberListener?.remove(); signalListener?.remove()
        listener = nil; messageListener = nil; memberListener = nil; signalListener = nil
        closeSelectedListeners()
        membershipReady = false
    }
    /// Opens the listeners again after they stopped (invalid data, a failed listener, a lost connection) and
    /// retries what is pending.
    func reconnect() {
        guard active, !revoked else { return }
        error = ""; listenersFailed = false; botsDirty = true
        removeListeners()
        directoryReady = false; directoryFromServer = false; readsPending = []
        directoryCached = true; messagesCached = true; updateOffline()
        watchMembers(life: lifecycle)
        refresh()
    }
    private func updateOffline() {
        offline = directoryCached || (!selected.isEmpty && messagesCached)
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
        active = false; lifecycle += 1; task?.cancel(); retry?.cancel(); deadline?.cancel(); deadline = nil; task = nil; retry = nil
        pictures.removeAllObjects()
        mediaTickets.removeAll()
        mediaOrder.removeAll()
        videoPosters.removeAllObjects()
        removeListeners()
        if let authListener { auth.removeStateDidChangeListener(authListener) }; authListener = nil
        running = false; again = false; bots = []; tasks = []; artifact = nil; triageReasons = [:]; triageLooked = []
    }
    private func invalidate() {
        guard !revoked else { return }
        revoked = true; selected = ""; error = "MEMBERSHIP_REQUIRED"
        pictures.removeAllObjects()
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
    }
    private func reload() async throws {
        let life = lifecycle
        guard active else { throw CancellationError() }
        var value = try await TeamCommandFiles.shared.load(uid: uid, teamId: teamId, generation: generation)
        guard active, life == lifecycle, auth.currentUser?.uid == uid else { throw CancellationError() }
        value.conversations = cache?.conversations ?? []; value.threads = cache?.threads ?? [:]; cache = value
    }
    private func closeSelectedListeners() {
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
        liveIDs = []
        loadingOlder = false
        hasOlderMessages = false
    }

    private func selectedThread(_ id: String) -> DocumentReference {
        db.collection("teams").document(teamId).collection("conversations").document(id)
    }

    func select(_ id: String) {
        let retained = cache?.threads.filter { $0.key == id } ?? [:]
        closeSelectedListeners()
        selected = id; messagesCached = true; updateOffline(); cache?.threads = retained; tasks = []; artifact = nil
        guard !id.isEmpty, let conversation = cache?.conversations.first(where: { $0.id == id }) else { refresh(); return }
        let revision = selectedRevision, thread = selectedThread(id)
        readsPending.insert(id)
        readListener = thread.collection("reads").document(uid).addSnapshotListener(includeMetadataChanges: true) { [weak self] mark, error in
            Task { @MainActor in
                guard let self, self.admitsThread(id, revision: revision) else { return }
                if let error { self.listenerFailed(error); return }
                guard let mark else { return }
                if !mark.metadata.isFromCache { self.readsPending.remove(id) }
                let data = mark.data()
                let seq = (data?["generation"] as? NSNumber)?.intValue == self.generation
                    ? (data?["lastReadSeq"] as? NSNumber)?.intValue ?? 0 : 0
                if let index = self.cache?.conversations.firstIndex(where: { $0.id == id }),
                   let current = self.cache?.conversations[index].lastReadSeq, seq > current {
                    self.cache?.conversations[index].lastReadSeq = seq
                }
            }
        }
        messageListener = thread.collection("messages").order(by: "seq", descending: true).limit(to: Self.messagePageSize)
            .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                Task { @MainActor in
                    guard let self, self.admitsThread(id, revision: revision) else { return }
                    if let error { self.listenerFailed(error); return }
                    guard let snapshot else { return }
                    do {
                        let page = try snapshot.documents.map { try self.decodeMessage($0) }
                        let initialPage = self.liveIDs.isEmpty
                        self.liveIDs = Set(page.map(\.id))
                        // A removed change in a limit query can be window
                        // eviction. Explicit recall/change records own removal.
                        self.merge(id, page: page, retainingOlder: false)
                        if initialPage { self.hasOlderMessages = page.count == Self.messagePageSize && (page.last?.seq ?? 0) > 1 }
                        self.messagesCached = snapshot.metadata.isFromCache
                        self.updateOffline()
                        if !snapshot.metadata.isFromCache { self.error = ""; self.refresh() }
                    } catch { self.error = "INVALID_MESSAGE_SNAPSHOT" }
                }
            }
        watchChanges(id, after: conversation.lastChangeSeq, revision: revision)
        refresh()
    }

    private func decodeMessage(_ document: DocumentSnapshot) throws -> TeamMessage {
        guard let data = document.data() else {
            throw TeamMessageFailure(code: "INVALID_MESSAGE_SNAPSHOT")
        }
        return try Self.decodeMessage(documentID: document.documentID, data: data)
    }

    private func admitsThread(_ id: String, revision: Int) -> Bool {
        active && !revoked && selectedRevision == revision && selected == id && auth.currentUser?.uid == uid
    }

    private func merge(_ id: String, page: [TeamMessage], retainingOlder: Bool) {
        let existing = cache?.threads[id]?.messages ?? []
        let merged = Dictionary((existing + page).map { ($0.id, $0) }, uniquingKeysWith: { old, new in
            new.changeSeq >= old.changeSeq ? new : old
        }).values.sorted { $0.seq < $1.seq }
        let window: [TeamMessage]
        if retainingOlder {
            // Keep the page just requested and the tail used by live updates.
            let older = merged.filter { !liveIDs.contains($0.id) }.prefix(Self.messageWindowSize - liveIDs.count)
            window = (Array(older) + merged.filter { liveIDs.contains($0.id) }).sorted { $0.seq < $1.seq }
        } else {
            window = Array(merged.suffix(Self.messageWindowSize))
        }
        cache?.threads[id] = TeamMessageProjection.Thread(messages: window)
    }

    func loadOlder() async -> String? {
        guard !loadingOlder, hasOlderMessages, !selected.isEmpty, let oldest = cache?.threads[selected]?.messages.first else { return nil }
        let id = selected, revision = selectedRevision
        loadingOlder = true
        defer { if admitsThread(id, revision: revision) { loadingOlder = false } }
        do {
            let snapshot = try await selectedThread(id).collection("messages").whereField("seq", isLessThan: oldest.seq)
                .order(by: "seq", descending: true).limit(to: Self.messagePageSize).getDocuments()
            guard admitsThread(id, revision: revision) else { return nil }
            let page = try snapshot.documents.map(decodeMessage)
            hasOlderMessages = page.count == Self.messagePageSize && (page.last?.seq ?? 0) > 1
            merge(id, page: page, retainingOlder: true)
            return oldest.id
        } catch {
            if admitsThread(id, revision: revision) { self.error = "SERVICE_UNAVAILABLE" }
            return nil
        }
    }

    private func watchChanges(_ id: String, after cursor: Int, revision: Int) {
        changesListener?.remove()
        let root = selectedThread(id)
        changesListener = root.collection("changes").whereField("seq", isGreaterThan: cursor)
            .order(by: "seq").limit(to: Self.messagePageSize).addSnapshotListener { [weak self] snapshot, error in
                Task { @MainActor in
                    guard let self, self.admitsThread(id, revision: revision), self.applyingChanges == nil else { return }
                    if let error { self.listenerFailed(error); return }
                    guard let docs = snapshot?.documents, !docs.isEmpty else { return }
                    self.applyingChanges = Task { [weak self] in
                        guard let self else { return }
                        defer { if self.admitsThread(id, revision: revision) { self.applyingChanges = nil } }
                        var next = cursor
                        for doc in docs {
                            guard self.admitsThread(id, revision: revision), !Task.isCancelled else { return }
                            let data = doc.data()
                            guard let seq = (data["seq"] as? NSNumber)?.intValue, seq == next + 1,
                                  let messageID = data["messageId"] as? String, InboxRef.safe(messageID) else { break }
                            if self.cache?.threads[id]?.messages.contains(where: { $0.id == messageID }) == true {
                                do {
                                    let snapshot = try await root.collection("messages").document(messageID).getDocument()
                                    guard self.admitsThread(id, revision: revision) else { return }
                                    if snapshot.exists { self.merge(id, page: [try self.decodeMessage(snapshot)], retainingOlder: false) }
                                } catch {
                                    if self.admitsThread(id, revision: revision) { self.listenerFailed(error) }
                                    return
                                }
                            }
                            next = seq
                        }
                        if next > cursor, self.admitsThread(id, revision: revision) {
                            self.watchChanges(id, after: next, revision: revision)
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
            defer { if self.lifecycle == life { self.running = false; self.scheduleRetry(); self.scheduleDeadline(); if self.again { self.again = false; self.refresh() } } }
            do {
                try await reload()
                let creationLease = Date().timeIntervalSince1970 * 1000 + 30000
                if cache?.creation != nil { try await commit { value in if value.creation?.error == nil, (value.creation?.leaseUntil ?? 0) <= Date().timeIntervalSince1970 * 1000 { value.creation?.leaseUntil = creationLease; value.creation?.attempted = true } } }
                if let creation = cache?.creation, creation.leaseUntil == creationLease {
                    do {
                        let _: TeamMessageAck = try await call(creation.body, life: life)
                        try await commit { $0.creation = nil }
                        if selected.isEmpty { select(creation.conversationId) }
                    } catch {
                        let code = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                        if ["MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED"].contains(code) { throw error }
                        let permanent = ["CONVERSATION_REJECTED", "PARTICIPANT_REQUIRED", "BOT_USE_REQUIRED", "INVALID_INPUT"].contains(code)
                        try await commit { value in value.creation?.leaseUntil = nil; if permanent { value.creation?.error = code } }
                        if !permanent { throw error }
                    }
                }
                try await reload()
                for pending in cache?.outbox ?? [] where pending.error == nil {
                    let intentID = pending.id
                    let lease = Date().timeIntervalSince1970 * 1000 + 30000
                    try await commit { value in
                        if let index = value.outbox.firstIndex(where: { $0.id == intentID }), value.outbox[index].error == nil, (value.outbox[index].leaseUntil ?? 0) <= Date().timeIntervalSince1970 * 1000 { value.outbox[index].leaseUntil = lease; value.outbox[index].attempted = true }
                    }
                    guard let intent = cache?.outbox.first(where: { $0.id == intentID && $0.leaseUntil == lease }) else { continue }
                    do {
                        let _: TeamMessageAck = try await call(intent.body, life: life)
                        try await commit { $0.outbox.removeAll { $0.id == intent.id } }
                    } catch {
                        let code = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                        let permanent = ["MESSAGE_ID_CONFLICT", "MESSAGE_RECALLED", "MESSAGE_AUTHOR_REQUIRED", "REPLY_REQUIRED", "CHANNEL_POSTING_DENIED", "CHANNEL_POST_REQUIRED", "CHANNEL_MODE_CHANGED", "MENTION_TARGET_REQUIRED", "REQUEST_QUOTA_EXCEEDED", "CONVERSATION_POLICY_REQUIRED", "INPUT_GRANT_REQUIRED", "COMMAND_ID_CONFLICT", "BOT_USE_REQUIRED", "BOT_PARTICIPANT_REQUIRED", "INVALID_BOT_TARGET", "INVALID_INPUT", "WAIT_REQUIRED", "WAIT_RECIPIENT_REQUIRED", "WAIT_CLOSED", "TASK_REVOKED", "ATTACHMENT_REQUIRED", "ATTACHMENT_LIMIT", "ATTACHMENT_TYPE", "UPLOAD_EXPIRED"].contains(code)
                        try await commit { value in if let index = value.outbox.firstIndex(where: { $0.id == intent.id }) { value.outbox[index].leaseUntil = nil; if permanent { value.outbox[index].error = code } } }
                        if !permanent { throw error }
                    }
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
                        let permanent = ["INVALID_INPUT", "COMMAND_ID_CONFLICT", "BOT_REVISION_CONFLICT", "MAINTAINER_REQUIRED"].contains(code)
                        try await commit { value in if let index = value.commands?.firstIndex(where: { $0.id == intentID }) {
                            value.commands?[index].leaseUntil = nil; if permanent { value.commands?[index].error = code }
                        } }
                        if !permanent { throw error }
                    }
                }
                if botsDirty {
                    botsDirty = false
                    do { let cards: TeamBotList = try await execute("listSharedBots", payload: [:], life: life); bots = TeamBotMemberRules.validatedCards(cards.bots, previous: bots, now: Date().timeIntervalSince1970 * 1000); botsLoaded = true; botsUnverified = false }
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
                try await observeTasks(conversationId: cache?.conversations.contains(where: { $0.id == id }) == true ? id : nil, life: life)
                if !listenersFailed { error = cache?.commands?.first(where: { $0.error != nil })?.error ?? "" }
                retryDelay = 1
            } catch {
                guard active, life == lifecycle else { return }
                // Without the card list Bot availability is unknown, not "unavailable".
                again = false; offline = true; bots = TeamBotMemberRules.failedValidation(bots); botsUnverified = true; tasks = []; artifact = nil; self.error = (error as? TeamMessageFailure)?.code ?? "SERVICE_UNAVAILABLE"
                if ["MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED", "CONVERSATION_REQUIRED"].contains(self.error) { invalidate() }
            }
        }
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
    func setConversationAutoReply(_ conversationId: String, expectedRevision: Int, targets: [String], maxReplies: Int? = nil, humanMentions: String? = nil) async throws {
        var payload: [String: Any] = ["conversationId": conversationId, "expectedRevision": expectedRevision, "targets": targets]
        if let maxReplies { payload["maxReplies"] = maxReplies }
        if let humanMentions { payload["humanMentions"] = humanMentions }
        let _: TeamAutoReplyAck = try await execute("setConversationAutoReply", payload: payload, life: lifecycle)
    }
    /// Sets what one Bot of a Chat may use here, within what it published: `scope` is the whole narrowing, `nil` lifts it. `expectedRevision` is the revision
    /// of that Bot's entry in the Chat (0 when it has none), so a change someone else made meanwhile is not written over. The listener brings the new setting.
    /// Returns the revision of the Bot's entry that the write made: the Chat's listener has brought it once its entry has reached it.
    @discardableResult
    func setConversationBotScope(_ conversationId: String, sharedBotId: String, expectedRevision: Int, scope: TeamBotScopeNarrowing?) async throws -> Int {
        let ack: TeamBotScopeAck = try await execute("setConversationBotScope", payload: ["conversationId": conversationId, "sharedBotId": sharedBotId,
                                                                                            "expectedRevision": expectedRevision, "scope": scope?.payload ?? NSNull()], life: lifecycle)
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
    func decideWait(_ waitId: String, taskId: String, approve: Bool, ids: TeamDecisionIds) async throws {
        guard !selected.isEmpty else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        let _: TeamBotAck = try await execute("decideWait", payload: ["conversationId": selected, "waitId": waitId, "messageId": ids.messageId, "changeId": ids.changeId,
                                                                                 "decision": approve ? "approve" : "deny"], commandId: ids.commandId, life: lifecycle)
        try await refreshTask(taskId)
    }
    /// What a task did outside the Chat. Only its requester and the Bot's maintainer may ask.
    func listOperations(_ taskId: String) async throws -> [TeamTaskOperation] {
        let result: TeamTaskOperations = try await execute("listOperations", payload: ["taskId": taskId], life: lifecycle)
        return result.operations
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
        let fresh = taskIds.filter { !triageLooked.contains($0) && triageReasons[$0] == nil }
        guard active, !revoked, !fresh.isEmpty else { return }
        triageLooked.formUnion(fresh)
        let life = lifecycle
        let found = await TeamTriageSearch.find(fresh) { [self] cursor, limit in
            try await listTriage(sharedBotId, conversationId: conversationId, cursor: cursor, limit: limit)
        }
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
        return try await TeamHeldRules.read(sharedBotIds) { [self] id in
            do {
                let answer: TeamHeldAnswer = try await execute("listHeldReplies", payload: TeamHeldRules.listPayload(sharedBotId: id, conversationId: conversationId), life: life)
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
    func create(kind: String, title: String, uids: [String], sharedBotIds: [String] = [], id: String) async throws {
        guard active, !revoked else { return }
        guard TeamBotSelection.unavailable(Set(sharedBotIds), cards: bots).isEmpty else { throw TeamMessageFailure(code: "BOT_USE_REQUIRED") }
        let intent = TeamMessageCreation(teamId: teamId, generation: generation, conversationId: id, kind: kind, title: title, participantUids: Array(Set([uid] + uids)).sorted(), sharedBotIds: sharedBotIds.isEmpty ? nil : sharedBotIds.sorted())
        try await commit { value in guard value.creation == nil else { throw TeamMessageFailure(code: "CREATION_PENDING") }; value.creation = intent }
        select(id)
    }
    /// `waitId` makes a new message the answer to a Bot's question: it asks no Bot and starts no task.
    /// `files`: checked uploads of this conversation that a new message carries; it may then have no text.
    func queue(operation: String, text: String, messageId: String? = nil, replyTo: String? = nil, targets: [String] = [], waitId: String? = nil, files: [TeamDraftFile] = [], mentionEntities: [TeamMentionEntity]? = nil, formats: [TeamMessageFormat]? = nil) async throws {
        let carries = operation == "create" && waitId == nil && !files.isEmpty
        guard active, !revoked, !selected.isEmpty, files.isEmpty || carries, files.count <= TeamAttachments.messageFiles, files.allSatisfy({ $0.state == .ready }),
              operation == "recall" || ((carries || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) && text.utf8.count <= 8192) else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        guard TeamMessageFormat.isValid(formats ?? [], in: text) else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        if let waitId {
            guard operation == "create" else { throw TeamMessageFailure(code: "INVALID_INPUT") }
            let intent = TeamMessageIntent(teamId: teamId, generation: generation, conversationId: selected, messageId: messageId ?? UUID().uuidString, changeId: UUID().uuidString, operation: operation, text: text, replyTo: replyTo, waitId: waitId, formats: formats)
            try await commit { $0.outbox.append(intent) }; refresh(); return
        }
        if operation == "create" {
            guard let conversation = cache?.conversations.first(where: { $0.id == selected }), TeamBotSelection.canSend(in: conversation, selected: Set(targets), cards: bots) else { throw TeamMessageFailure(code: "BOT_USE_REQUIRED") }
        }
        let conversation = cache?.conversations.first { $0.id == selected }
        let resolvedTargets = operation == "create" ? conversation.map { Array(TeamBotSelection.targets(in: $0, selected: Set(targets))).sorted() } : nil
        // A group or channel still takes a message for a Bot whose Desktop is off (rule 6); a Bot DM does not.
        if let blocked = TeamBotMemberRules.blockedAvailability(targets: Set(resolvedTargets ?? []), cards: bots, operation: operation, waitsForHost: conversation.map { $0.kind != "bot_dm" } ?? false) {
            throw TeamMessageFailure(code: blocked == .quota_exhausted ? "REQUEST_QUOTA_EXCEEDED" : "HOST_UNAVAILABLE")
        }
        let intent = TeamMessageIntent(teamId: teamId, generation: generation, conversationId: selected, messageId: messageId ?? UUID().uuidString, changeId: UUID().uuidString, operation: operation, text: carries && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : text, replyTo: replyTo, targets: resolvedTargets ?? nil,
                                       attachments: carries ? files.map(\.uploadId) : nil, attachmentNames: carries ? files.map(\.name) : nil, mentionEntities: mentionEntities,
                                       formats: text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : formats)
        try await commit { $0.outbox.append(intent) }; refresh()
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
    func upload(conversationId: String, uploadId: String, name: String, mime: String, data: Data, poster: String? = nil, progress: @MainActor (Int) -> Void) async throws {
        let life = lifecycle
        let digest = await Task.detached { TeamAttachments.sha256Hex(data) }.value
        let created: TeamUploadView = try await insist { try await self.execute("createUpload", payload: [
            "conversationId": conversationId, "uploadId": uploadId, "name": name, "mime": mime, "byteLength": data.count, "sha256": digest,
        ], commandId: "\(uploadId)_c", life: life) }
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
        var finalize = ["uploadId": uploadId]
        if let poster { finalize["poster"] = poster }
        let checked: TeamUploadView = try await insist {
            do { return try await self.execute("finalizeUpload", payload: finalize, commandId: "\(uploadId)_f", life: life, timeout: 60) }
            catch let failure as TeamMessageFailure where finalize["poster"] != nil && failure.code == "INVALID_INPUT" {
                finalize.removeValue(forKey: "poster")
                return try await self.execute("finalizeUpload", payload: finalize, commandId: "\(uploadId)_f", life: life, timeout: 60)
            }
        }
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

    /// A file of a message, whole and checked against what the message says it is. Asked of the service every time and kept nowhere:
    /// only someone who reads that conversation now is answered.
    func download(_ file: TeamMessageAttachment) async throws -> Data {
        let life = lifecycle
        let download = try TeamAttachments.Download(file: file)
        var nextIndex: Int? = 0
        while let index = nextIndex {
            try Task.checkCancellation()
            let batch = try await response([
                "schemaVersion": 1, "commandId": UUID().uuidString, "action": "readAttachmentParts",
                "payload": ["attachmentId": file.attachmentId, "index": index],
            ], life: life, timeout: 90)
            nextIndex = try await download.append(batch)
        }
        let data = try await download.finish()
        try checkSession(life)
        return data
    }

    func attachmentMedia(_ file: TeamMessageAttachment, fresh: Bool = false) async throws -> (TeamAttachmentMedia, URL) {
        let key = "\(file.attachmentId):\(file.sha256)"
        let now = Date().timeIntervalSince1970 * 1000
        if !fresh, let known = mediaTickets[key], known.expiresAt > now + 20_000 {
            return (known, try known.url(relativeTo: apiRoot))
        }
        let ticket: TeamAttachmentMedia = try await call(["action": "openAttachmentMedia", "attachmentId": file.attachmentId], life: lifecycle)
        let url = try ticket.url(relativeTo: apiRoot)
        mediaOrder.removeAll { $0 == key }
        while mediaTickets.count >= 40, let oldest = mediaOrder.first {
            mediaTickets.removeValue(forKey: oldest)
            mediaOrder.removeFirst()
        }
        mediaTickets[key] = ticket
        mediaOrder.append(key)
        return (ticket, url)
    }

    /// The sender takes a file of their message back: its bytes are deleted and the message says so.
    func revokeAttachment(_ attachmentId: String) async throws {
        let _: TeamBotAck = try await execute("revokeAttachment", payload: ["attachmentId": attachmentId, "changeId": UUID().uuidString], life: lifecycle)
        for key in mediaOrder where key.hasPrefix(attachmentId + ":") { mediaTickets.removeValue(forKey: key) }
        mediaOrder.removeAll { $0.hasPrefix(attachmentId + ":") }
        videoPosters.removeObject(forKey: attachmentId as NSString)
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
        }
    }
    private func observeInboxSignals(life: Int) {
        guard active, lifecycle == life else { return }
        let inbox = InboxStore.shared
        let (authority, revisions) = withObservationTracking {
            (inbox.cloudAuthorityRevision, inbox.uid == uid ? inbox.signalRevisions ?? [:] : [:])
        } onChange: { [weak self] in
            Task { @MainActor in self?.observeInboxSignals(life: life) }
        }
        if directoryReadAuthority != authority {
            directoryReadAuthority = authority
            directoryReads.updateDirectory([])
            if directoryFromServer, inbox.uid == uid {
                directoryReads.updateDirectory(Set(cache?.conversations.map(\.id) ?? []))
            }
        }
        directoryReads.updateSignals(revisions)
        refreshDirectoryReads()
    }

    private func refreshDirectoryReads() {
        guard active, directoryFromServer, !directoryReadsUnsupported, directoryReads.hasPending, directoryReadTask == nil else { return }
        let life = lifecycle, watch = watchGeneration
        directoryReadTask = Task { [weak self] in
            guard let self else { return }
            defer { if self.watchGeneration == watch { self.directoryReadTask = nil } }
            var retryDelay = 1
            while !Task.isCancelled, self.watchGeneration == watch, self.directoryFromServer, let request = self.directoryReads.takeRequest() {
                do {
                    let page: TeamDirectoryReads = try await self.call(["action": "readStates", "conversationIds": request.ids], life: life)
                    guard !Task.isCancelled, self.watchGeneration == watch else { return }
                    self.directoryReads.receive(page.states, for: request)
                    let denied = self.directoryReads.denied.intersection(request.ids)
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
                    // Older servers can still serve the personal inbox and selected read document.
                    if (error as? TeamMessageFailure)?.code == "INVALID_INPUT" {
                        self.directoryReadsUnsupported = true
                        self.directoryReads.updateDirectory([])
                        return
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
        return directoryReads.denied.isEmpty ? conversations : conversations.filter { !directoryReads.denied.contains($0.id) }
    }

    func unread(of conversation: TeamMessageConversation) -> InboxUnread {
        inboxRow(for: conversation)?.unread ?? InboxUnread()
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
        var leases = cache.outbox.filter { $0.error == nil }.map { $0.leaseUntil ?? 0 }
        leases.append(contentsOf: (cache.commands ?? []).filter { $0.error == nil }.map { $0.leaseUntil ?? 0 })
        if let creation = cache.creation, creation.error == nil { leases.append(creation.leaseUntil ?? 0) }
        if tasks.contains(where: \.busy) { leases.append(Date().timeIntervalSince1970 * 1000 + 3000) }
        guard let earliest = leases.min() else { return }
        let delay = max(retryDelay, (earliest - Date().timeIntervalSince1970 * 1000) / 1000)
        retryDelay = min(30, retryDelay * 2)
        retry = Task { [weak self] in do { try await Task.sleep(for: .seconds(delay)); self?.refresh() } catch {} }
    }
    private func execute<T: Decodable>(_ action: String, payload: [String: Any], commandId: String = UUID().uuidString, life: Int, timeout: TimeInterval = 20) async throws -> T {
        try await call(["schemaVersion": 1, "commandId": commandId, "action": action, "payload": payload], life: life, timeout: timeout)
    }
    private func call<T: Decodable>(_ body: [String: Any], life: Int, timeout: TimeInterval = 20) async throws -> T {
        try JSONDecoder().decode(T.self, from: await response(body, life: life, timeout: timeout))
    }

    func dataset(conversationId: String, body: [String: Any], from source: String? = nil) async throws -> Data {
        try await response(body, life: lifecycle, dataConversation: conversationId, sourceConversation: source)
    }

    func visualization(conversationId: String, body: [String: Any], from source: String? = nil) async throws -> [String: Any] {
        let bytes = try await response(body, life: lifecycle, timeout: 45, dataConversation: conversationId,
                                       visualization: true, sourceConversation: source)
        guard let value = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
            throw TeamMessageFailure(code: "INVALID_DATA")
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

    private func response(_ body: [String: Any], life: Int, timeout: TimeInterval = 20, dataConversation: String? = nil, visualization: Bool = false, sourceConversation: String? = nil) async throws -> Data {
        try await post(action: body["action"] as? String, life: life, timeout: timeout, dataConversation: dataConversation,
                       visualization: visualization, sourceConversation: sourceConversation) {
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

    private func post(action: String?, life: Int, timeout: TimeInterval, dataConversation: String? = nil,
                      visualization: Bool = false, sourceConversation: String? = nil, prepare: () throws -> Data) async throws -> Data {
        guard active, life == lifecycle, let user = auth.currentUser, user.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        let dataSelection = selectedRevision
        let token = try await user.getIDToken()
        try checkSession(life)
        let selectedSource = sourceConversation ?? dataConversation
        if let selectedSource, selectedSource != selected || dataSelection != selectedRevision { throw TeamMessageFailure(code: "CONVERSATION_REQUIRED") }
        let endpoint = dataConversation == nil ? apiRoot : apiRoot.deletingLastPathComponent().appendingPathComponent(
            visualization ? "visualizations" : "datasets")
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"; request.timeoutInterval = timeout; request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization"); request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try prepare()
        let (data, response) = try await session.data(for: request)
        try checkSession(life)
        if let selectedSource, selectedSource != selected || dataSelection != selectedRevision { throw TeamMessageFailure(code: "CONVERSATION_REQUIRED") }
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let code = (object?["error"] as? [String: Any])?["code"] as? String ?? "SERVICE_UNAVAILABLE"
            let readDenied = action == "readStates" &&
                ([401, 403].contains((response as? HTTPURLResponse)?.statusCode ?? 0) || code == "SOURCE_ACCESS_REQUIRED")
            if readDenied || ["MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "INVALID_SESSION", "SIGN_IN_REQUIRED", "CONVERSATION_REQUIRED"].contains(code) { invalidate() }
            throw TeamMessageFailure(code: code)
        }
        return data
    }
}
