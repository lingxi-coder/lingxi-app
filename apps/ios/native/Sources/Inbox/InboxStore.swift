import CryptoKit
import FirebaseAuth
import FirebaseFirestore
import Foundation
import Observation
import UserNotifications

private struct InboxListSignal: Sendable {
    struct Change: Sendable {
        let key: String
        let revision: Int
    }
    let revision: Int
    let historyFloor: Int?
    let changes: [Change]

    init(_ data: [String: Any]) {
        revision = (data["revision"] as? NSNumber)?.intValue ?? 0
        historyFloor = (data["historyFloor"] as? NSNumber)?.intValue
        changes = (data["changes"] as? [[String: Any]] ?? []).compactMap { change in
            guard let key = change["key"] as? String, let revision = (change["revision"] as? NSNumber)?.intValue,
                  InboxRef(key: key, generation: 1) != nil else { return nil }
            return Change(key: key, revision: revision)
        }
    }
}

@MainActor
@Observable
final class InboxStore {
    /// UI tests list private chats without signing anyone in.
    static var showsFixtureRows: Bool {
        #if DEBUG && targetEnvironment(simulator)
        IsolatedSimulatorTesting.enabled && ProcessInfo.processInfo.environment["LINGXI_UI_TEST_INBOX_SEARCH"] == "1"
        #else
        false
        #endif
    }
    static let shared = InboxStore()
    let notifications = NotificationInboxStore()
    private(set) var notificationOffer: NotificationRow?
    var notificationUnavailable = false
    static let pageSize = 50

    private(set) var uid: String?
    private(set) var visible: [InboxRow] = []
    private(set) var unreadBadge = 0
    private(set) var offline = true
    private(set) var loading = true
    private(set) var issue: Issue?
    private(set) var notice: InboxPush?
    private(set) var inlineNotice: InboxPush?
    private(set) var route: InboxRow?
    private(set) var notificationPreview: InboxNotificationPreview?
    private(set) var hasMore = false
    private(set) var assistantSync = false
    private(set) var dmReceipts = false
    private(set) var dmReceiptsReady = false
    private(set) var dmReceiptsLoading = false
    private(set) var markingAllRead = false
    var canMarkAllRead: Bool { uid != nil && !offline && storageAvailable && !markingAllRead }
    private(set) var personalRevision = 0
    private(set) var unreadByTeam: [String: InboxUnread] = [:]
    private(set) var activeRow: InboxRow?
    private(set) var signalRevisions: [String: Int]?
    private var teamRows: [InboxRef: InboxRow] = [:]
    private var selectedFilter: InboxFilter = .all
    private var archivedOnly = false
    var filter: InboxFilter {
        get { selectedFilter }
        set {
            guard newValue != selectedFilter else { return }
            selectedFilter = newValue
            resetQuery()
        }
    }
    private var searchText = ""
    var search: String {
        get { searchText }
        set {
            let old = InboxTitleSearch.prefix(searchText)
            searchText = newValue
            if InboxTitleSearch.prefix(newValue) != old { resetQuery() }
        }
    }
    var showArchived: Bool {
        get { archivedOnly }
        set {
            guard newValue != archivedOnly else { return }
            archivedOnly = newValue
            resetQuery()
        }
    }

    enum Issue { case storage, backpressure, sync, unavailable, readBatchUnavailable, preferenceConflict }

    @ObservationIgnored private var initialized = false
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var query = 0
    @ObservationIgnored private var files = InboxFiles(uid: nil)
    @ObservationIgnored private let drafts = InboxDrafts()
    @ObservationIgnored private var state = InboxAccountState()
    @ObservationIgnored private var pendingByKey: [String: ArraySlice<InboxOperation>] = [:]
    private(set) var storageAvailable = false
    @ObservationIgnored private var remote: [InboxRow] = []
    @ObservationIgnored private var cached: [InboxRow] = []
    @ObservationIgnored private var cloudVerification: [InboxRef: Int64] = [:]
    @ObservationIgnored private var cloudExpiration: Task<Void, Never>?
    @ObservationIgnored private var cloudRenewal: Task<Void, Never>?
    @ObservationIgnored private var lastCloudRenewal: Int64?
    @ObservationIgnored private var loadedCloudPages = 0
    @ObservationIgnored private var listVersions: [String: Int]?
    @ObservationIgnored private var listSignals: [String: InboxListSignal]?
    @ObservationIgnored private var listListenerReady = false
    @ObservationIgnored private var changedKeys: Set<String> = []
    @ObservationIgnored private var listGap = false
    @ObservationIgnored private var listRetryAt: Int64 = 0
    @ObservationIgnored private var rowVersions: [String: String] = [:]
    @ObservationIgnored private var readBatchTask: Task<Void, Never>?
    @ObservationIgnored private var readBatchTaskRevision = 0
    private(set) var cloudAuthorityRevision = 0
    @ObservationIgnored private var local: [String: InboxRow] = [:]
    @ObservationIgnored private var localActivity: [String: InboxAssistantActivity] = [:]
    @ObservationIgnored private var availableRemoteRows: [InboxRow] = []
    @ObservationIgnored private var availableRemoteActivity: [String: InboxAssistantActivity] = [:]
    @ObservationIgnored private var published: [String: (revision: Int, exactActions: Bool)] = [:]
    @ObservationIgnored private var next: InboxCursor?
    @ObservationIgnored private var limit = pageSize
    @ObservationIgnored private var signals: ListenerRegistration?
    @ObservationIgnored private var badges: ListenerRegistration?
    @ObservationIgnored private var refresh: Task<Void, Never>?
    @ObservationIgnored private var refreshDirty = false
    @ObservationIgnored private var loadMorePending = false
    @ObservationIgnored private var flush: Task<Void, Never>?
    @ObservationIgnored private var cacheWrite: Task<Void, Never>?
    @ObservationIgnored private var inFlight: String?
    @ObservationIgnored private var teamUnreadTotals: [String: InboxTransport.TeamUnread.Totals]?
    @ObservationIgnored private var teamUnreadVerifiedAt: Int64?
    @ObservationIgnored private var teamUnreadRefresh: Task<Void, Never>?
    @ObservationIgnored private var teamUnreadDirty = false
    @ObservationIgnored private var teamUnreadFull = false
    @ObservationIgnored private var teamUnreadIDs: Set<String> = []
    @ObservationIgnored private var teamSignals: [String: TeamUnreadSignal]?
    @ObservationIgnored private var teamUnreadRequest = 0
    @ObservationIgnored private var teamUnreadAcknowledgement = 0
    @ObservationIgnored private var teamUnreadInFlight: String?
    @ObservationIgnored private var confirmedTeamUnread: [String: (revision: Int, count: Int, manualCount: Int)] = [:]
    private var foreground = false
    private var current: InboxRef?
    @ObservationIgnored private var readTask: Task<Void, Never>?
    @ObservationIgnored private var presence: Task<Void, Never>?
    @ObservationIgnored private var activeRefresh: Task<Void, Never>?
    @ObservationIgnored private var activeRefreshDirty = false
    @ObservationIgnored private var activeRefreshRevision = 0
    @ObservationIgnored private var accountPreferencesRefresh: Task<Void, Never>?
    @ObservationIgnored private var notificationBadges: ListenerRegistration?
    @ObservationIgnored private var recentNotifications: [String: Int64] = [:]
    @ObservationIgnored private var verifiedActive: InboxRow?
    @ObservationIgnored private var acceptsUnresolvedNotificationOwner = true
    @ObservationIgnored private var pendingNotification: PendingInboxNotification?
    @ObservationIgnored private var stagedRead: (row: InboxRow, read: InboxRead)?
    @ObservationIgnored private var routeRequest = 0

    var activeRef: InboxRef? { current }
    private var localSourceIDs: Set<String> { Set(local.values.map(\.ref.sourceId)) }

    func configure(_ account: String?) async {
        if initialized && uid == account { return }
        initialized = true
        epoch += 1
        let life = epoch
        closeListeners()
        let previous = uid
        drafts.select(account)
        drafts.failed = { [weak self] in self?.issue = .storage }
        uid = account
        // Clear the previous account's view without starting a query until the new cache is ready.
        selectedFilter = .all
        archivedOnly = false
        searchText = ""
        next = nil
        limit = Self.pageSize
        if account != nil { acceptsUnresolvedNotificationOwner = false }
        state = InboxAccountState()
        pendingByKey = [:]
        activeRow = nil; verifiedActive = nil
        teamRows = [:]; unreadByTeam = [:]; signalRevisions = nil; teamUnreadTotals = nil
        files = InboxFiles(uid: account)
        storageAvailable = false
        local = [:]; localActivity = [:]; availableRemoteRows = []; availableRemoteActivity = [:]
        published = [:]; remote = []; cached = []; cloudVerification = [:]
        cloudAuthorityRevision &+= 1
        route = nil; notificationPreview = nil; notice = nil; inlineNotice = nil; current = nil
        assistantSync = false; dmReceipts = false; dmReceiptsReady = false; markingAllRead = false; stagedRead = nil; issue = nil
        lastCloudRenewal = nil; loadedCloudPages = 0
        listVersions = nil; listSignals = nil; listListenerReady = false; changedKeys = []; listGap = false; listRetryAt = 0; rowVersions = [:]
        unreadBadge = 0; offline = true; visible = []
        // Keep the placeholder visible while the account's cache is being read.
        loading = true
        notificationOffer = nil
        notificationUnavailable = false
        if let pendingNotification, !pendingNotification.belongsToAccountTransition(from: previous, to: account) {
            self.pendingNotification = nil
        }
        recentNotifications.removeAll()
        await notifications.configure(account)
        guard life == epoch else { return }
        let storage = files
        let work = Task.detached(priority: .userInitiated) {
            (Result { try storage.load() }, storage.cached(now: InboxPush.now))
        }
        do { try await drafts.restore() }
        catch { if life == epoch { issue = .storage } }
        let (loaded, storedCache) = await work.value
        guard life == epoch else { return }
        var cache = storedCache
        loading = false
        #if DEBUG && targetEnvironment(simulator)
        if IsolatedSimulatorTesting.enabled,
           ProcessInfo.processInfo.environment["LINGXI_UI_TEST_INBOX_LOADING"] == "1" {
            cache = []
            loading = true
        } else if Self.showsFixtureRows {
            let now = InboxPush.now
            let rows: [(String, String, InboxCategory, String, String)] = [
                ("qa-alpha", FriendsLogic.chatConversationID, .friend, "dm", "Alpha review"),
                ("qa-beta", FriendsLogic.chatConversationID, .friend, "dm", "Beta planning"),
                ("qa", "channel", .team, "channel", "Alpha channel"),
            ]
            cache = rows.map { source, conversation, category, kind, title in
                let ref = InboxRef(kind: .team, sourceId: source, conversationId: conversation, generation: 1)
                var row = InboxRow(key: ref.key, ref: ref, category: category, title: title, conversationKind: kind, lastActivityAt: now)
                if source == "qa-alpha" {
                    row.pinOrder = 1
                    row.sourceCursor = 3
                    row.unreadCount = 3
                    row.mentionCount = 2
                    row.pendingActionCount = 1
                }
                return InboxCachedRow(row: row, verifiedAt: now)
            }
            if ProcessInfo.processInfo.environment["LINGXI_UI_TEST_INBOX_ONLINE"] == "1" {
                offline = false
                remote = cache.map(\.row)
            }
        }
        #endif
        switch loaded {
        case let .success(value):
            state = value
            pendingByKey = Dictionary(grouping: value.queue, by: \.key).mapValues { $0[...] }
            storageAvailable = true
        case .failure: issue = .storage
        }
        assistantSync = state.assistantSync
        dmReceipts = state.queue.last(where: { $0.action == .peerReceipts })?.enabled ?? state.peerReceipts
        dmReceiptsReady = state.peerReceiptsRevision != nil
        markingAllRead = state.readBatch != nil
        personalRevision &+= 1
        cached = cache.map(\.row)
        cloudVerification = Dictionary(cache.map { ($0.row.ref, $0.verifiedAt) }, uniquingKeysWith: max)
        rebuild()
        scheduleCloudExpiration()
        if let account, !IsolatedSimulatorTesting.enabled {
            installSubscriptions(account, life: life)
            refreshTeamUnread()
            resetQuery()
            flushSoon()
            updatePresence()
            resumeReadBatch()
            refreshAccountPreferences()
            if let pending = pendingNotification, pending.recipient == account {
                pendingNotification = nil
                Task { [weak self] in await self?.openNotification(pending.id, recipient: pending.recipient) }
            }
        }
    }

    private func closeListeners() {
        signals?.remove(); signals = nil
        badges?.remove(); badges = nil
        invalidateListRefresh()
        cancelTeamUnreadRefresh()
        teamUnreadInFlight = nil
        flush?.cancel(); flush = nil; inFlight = nil
        readTask?.cancel(); readTask = nil
        presence?.cancel(); presence = nil
        cacheWrite?.cancel(); cacheWrite = nil
        invalidateActiveRefresh()
        accountPreferencesRefresh?.cancel(); accountPreferencesRefresh = nil
        dmReceiptsLoading = false
        notificationBadges?.remove(); notificationBadges = nil
        cloudExpiration?.cancel(); cloudExpiration = nil
        cloudRenewal?.cancel(); cloudRenewal = nil
        pauseReadBatch()
    }

    private func installSubscriptions(_ uid: String, life: Int) {
        AccountFirestoreCache.observe(Firestore.firestore(), self) { store in
            guard let current = store.uid else { return }
            store.signals?.remove(); store.notificationBadges?.remove(); store.badges?.remove()
            store.installSubscriptions(current, life: store.epoch)
        }
        let account = Firestore.firestore().collection("users").document(uid)
        signals = account.collection("inboxSignals").limit(to: 16).addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
            let documents = snapshot.flatMap { $0.metadata.isFromCache || $0.metadata.hasPendingWrites ? nil : $0.documents }
            let signals = documents?.map { doc in
                let data = doc.data()
                return (doc.documentID, (data["revision"] as? NSNumber)?.intValue ?? 0,
                        (data["teamUnreadRevision"] as? NSNumber)?.intValue ?? 0, data["teamSourceId"] as? String,
                        InboxListSignal(data))
            }
            Task { @MainActor in
                guard let self, self.epoch == life, Auth.auth().currentUser?.uid == uid else { return }
                self.listListenerReady = signals != nil
                if self.subscriptionUnauthorized(error) { self.purgeCloud(); return }
                guard let signals else { return }
                let revisions = Dictionary(uniqueKeysWithValues: signals.map { ($0.0, $0.1) })
                let teams = Dictionary(uniqueKeysWithValues: signals.map { ($0.0, TeamUnreadSignal(revision: $0.2, sourceID: $0.3)) })
                if let affected = TeamUnreadSignal.affected(previous: self.teamSignals, current: teams) {
                    if !affected.isEmpty { self.refreshTeamUnread(ids: affected) }
                } else { self.refreshTeamUnread() }
                self.teamSignals = teams
                if !self.dmReceiptsReady { self.refreshAccountPreferences() }
                let changes = Dictionary(uniqueKeysWithValues: signals.map { ($0.0, $0.4) })
                let previous = self.signalRevisions
                self.signalRevisions = revisions
                self.receiveListSignals(changes)
                if previous != revisions { self.refreshActive() }
            }
        }
        notificationBadges = account.collection("notificationBadges").addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
            let shards = snapshot.flatMap { snapshot -> [String: NotificationBadgeShard]? in
                guard !snapshot.metadata.isFromCache, !snapshot.metadata.hasPendingWrites else { return nil }
                return Dictionary(uniqueKeysWithValues: snapshot.documents.map {
                    ($0.documentID, NotificationBadgeShard(data: $0.data()))
                })
            }
            Task { @MainActor in
                guard let self, self.epoch == life, Auth.auth().currentUser?.uid == uid else { return }
                if self.subscriptionUnauthorized(error) { self.purgeCloud(); return }
                if let shards { self.notifications.receive(shards) }
                else { self.notifications.listenerUnavailable() }
            }
        }
        badges = account.collection("inboxBadges").limit(to: 16).addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
            let total = snapshot?.documents.reduce(0) { count, doc in
                count + min(100, max(0, (doc.data()["privateChatUnreadCount"] as? NSNumber)?.intValue ?? 0))
            }
            Task { @MainActor in
                guard let self, self.epoch == life, Auth.auth().currentUser?.uid == uid else { return }
                if self.subscriptionUnauthorized(error) { self.purgeCloud(); return }
                guard error == nil, snapshot?.metadata.isFromCache == false, let total else { return }
                self.unreadBadge = min(100, total)
            }
        }
    }

    private func refreshTeamUnread(ids: Set<String>? = nil) {
        guard let uid else { return }
        if let ids { teamUnreadIDs.formUnion(ids) } else { teamUnreadFull = true }
        teamUnreadDirty = true
        guard teamUnreadRefresh == nil else { return }
        let life = epoch, authority = cloudAuthorityRevision, request = teamUnreadRequest
        teamUnreadRefresh = Task { [weak self] in
            guard let self else { return }
            defer { if self.teamUnreadRequest == request { self.teamUnreadRefresh = nil } }
            while self.teamUnreadDirty && self.epoch == life && self.cloudAuthorityRevision == authority {
                do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                self.teamUnreadDirty = false
                let scoped = !self.teamUnreadFull && self.teamUnreadTotals != nil
                let ids = Set(self.teamUnreadIDs.prefix(30))
                self.teamUnreadFull = false
                if scoped { self.teamUnreadIDs.subtract(ids) } else { self.teamUnreadIDs.removeAll() }
                self.teamUnreadDirty = !self.teamUnreadIDs.isEmpty
                do {
                    var body: [String: Any] = ["action": "teamUnread"]
                    if scoped { body["teamIds"] = Array(ids) }
                    let snapshotFence = self.teamUnreadAcknowledgement
                    let result: InboxTransport.TeamUnread = try await InboxTransport(uid: uid).request(body)
                    guard self.epoch == life, self.cloudAuthorityRevision == authority, !Task.isCancelled else { return }
                    var totals = self.teamUnreadTotals ?? [:]
                    let covered = scoped ? ids : Set(totals.keys).union(result.byTeam.keys).union(self.confirmedTeamUnread.keys)
                    for id in covered {
                        if self.teamUnreadInFlight == id { continue }
                        if let delta = self.confirmedTeamUnread[id], delta.revision > snapshotFence { continue }
                        totals[id] = result.byTeam[id]
                        self.confirmedTeamUnread.removeValue(forKey: id)
                    }
                    self.teamUnreadTotals = totals
                    if !scoped { self.teamUnreadVerifiedAt = InboxPush.now }
                    self.scheduleCloudExpiration()
                    self.updateTeamUnread()
                } catch {
                    guard self.epoch == life, !Task.isCancelled else { return }
                    if let failure = (error as? InboxTransportError)?.authority, failure.accountUnauthorized {
                        self.purgeCloud()
                        return
                    }
                    if scoped { self.teamUnreadIDs.formUnion(ids) } else { self.teamUnreadFull = true }
                    self.teamUnreadDirty = true
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                }
            }
        }
    }

    private func cancelTeamUnreadRefresh() {
        teamUnreadRequest &+= 1
        teamUnreadDirty = false
        teamUnreadFull = false
        teamUnreadIDs.removeAll()
        teamSignals = nil
        teamUnreadVerifiedAt = nil
        confirmedTeamUnread.removeAll()
        teamUnreadRefresh?.cancel()
        teamUnreadRefresh = nil
    }

    func refreshAccountPreferences() {
        guard let uid, !IsolatedSimulatorTesting.enabled, accountPreferencesRefresh == nil,
              !state.queue.contains(where: { $0.action == .peerReceipts }) else { return }
        let life = epoch
        dmReceiptsLoading = true
        accountPreferencesRefresh = Task { [weak self] in
            guard let self else { return }
            await self.getAccountPreferences(uid, life: life)
            if self.epoch == life {
                self.accountPreferencesRefresh = nil
                self.dmReceiptsLoading = false
            }
        }
    }

    private func getAccountPreferences(_ account: String, life: Int) async {
        guard let prefs: InboxTransport.AccountPreferences = try? await InboxTransport(uid: account).request(["action": "accountPreferences"]),
              epoch == life, !state.queue.contains(where: { $0.action == .peerReceipts }),
              (prefs.dmReceiptsRevision ?? -1) >= (state.peerReceiptsRevision ?? -1) else { return }
        var candidate = state
        candidate.peerReceipts = prefs.dmReceipts
        candidate.peerReceiptsRevision = prefs.dmReceiptsRevision
        if commit(candidate) {
            dmReceipts = prefs.dmReceipts
            dmReceiptsReady = prefs.dmReceiptsRevision != nil
        }
    }

    func setForeground(_ value: Bool) {
        if foreground != value {
            foreground = value
            if !value { leaveReadContext(); drafts.flush() }
        }
        updatePresence()
        if value {
            rebuild()
            if listListenerReady && !remote.isEmpty { renewListLease() }
            else { requestRefresh() }
            refreshActive(); flushSoon()
            notifications.changed(); resumeReadBatch(); refreshTeamUnread(); refreshAccountPreferences()
        } else { pauseReadBatch() }
        scheduleCloudExpiration()
    }

    func setCurrent(_ ref: InboxRef?, replacing expected: InboxRef? = nil) {
        if let expected, current != expected { return }
        guard current != ref else { return }
        drafts.flush()
        leaveReadContext()
        if let ref, let preview = notificationPreview, preview.row.ref.key != ref.key, preview.row.ref.kind == .assistant {
            dismissNotificationPreview()
        }
        current = ref
        invalidateActiveRefresh()
        verifiedActive = nil
        activeRow = ref.flatMap { row($0) }
        inlineNotice = nil
        refreshActive()
        updatePresence()
    }

    func clearPendingNotification() {
        acceptsUnresolvedNotificationOwner = false
        pendingNotification = nil
        routeRequest &+= 1
    }

    func refreshNow() { requestRefresh(delay: .zero) }
    func clearIssue() { issue = nil }
    func clearNotice() { notice = nil }
    func clearRoute() { route = nil }
    func dismissNotificationPreview() {
        guard notificationPreview != nil else { return }
        notificationPreview = nil
        updatePresence()
    }

    func canObserveSource(_ ref: InboxRef) -> Bool {
        foreground && current == ref && notificationPreview == nil
    }

    @discardableResult
    func observeSourceNotification(_ ref: InboxRef, messageID: String) async -> Bool {
        guard canObserveSource(ref), let uid, Auth.auth().currentUser?.uid == uid else { return false }
        return await notifications.observe(ref, messageID: messageID)
    }

    func assistantPreview(_ ref: InboxRef?) -> InboxNotificationPreview? {
        guard let ref, ref.kind == .assistant, notificationPreview?.row.ref == ref else { return nil }
        return notificationPreview
    }

    private var searchPrefix: String? { InboxTitleSearch.prefix(search) }

    private func invalidateListRefresh() {
        query &+= 1
        refresh?.cancel(); refresh = nil
        refreshDirty = false
        listVersions = nil
        changedKeys.removeAll()
        listGap = false
        listRetryAt = 0
        rowVersions.removeAll()
        loadMorePending = false
        loading = false
    }

    private func resetQuery() {
        invalidateListRefresh()
        limit = Self.pageSize
        loadedCloudPages = 0
        next = nil
        #if DEBUG && targetEnvironment(simulator)
        if Self.showsFixtureRows {
            // The isolated list has no server to repopulate the online page.
            rebuild()
            return
        }
        #endif
        remote = []
        rebuild()
        // Cover the debounce interval too, so changing filters doesn't flash the empty state.
        loading = uid != nil && (visible.isEmpty || offline)
        requestRefresh()
    }

    private func requestRefresh(delay: Duration = .milliseconds(200)) {
        guard uid != nil else { return }
        guard refresh == nil else { refreshDirty = true; return }
        startListRefresh(after: nil, delay: delay)
    }

    private func startListRefresh(after: InboxCursor?, delay: Duration, repairing: Bool = false) {
        let currentQuery = query
        refresh = Task { [weak self] in
            guard let self else { return }
            do { try await Task.sleep(for: delay) } catch { return }
            await self.fetch(after: after, query: currentQuery)
            guard self.query == currentQuery else { return }
            if !self.offline {
                self.listRetryAt = 0
            } else if repairing {
                self.listGap = true
                self.listRetryAt = InboxPush.now + 5000
            }
            self.finishListRefresh()
        }
    }

    private func finishListRefresh() {
        refresh = nil
        if loadMorePending {
            loadMorePending = false
            if let next { startListRefresh(after: next, delay: .zero); return }
        }
        if refreshDirty {
            refreshDirty = false
            requestRefresh()
        } else {
            scheduleListChanges()
        }
    }

    private func receiveListSignals(_ snapshot: [String: InboxListSignal]) {
        listSignals = snapshot
        guard var versions = listVersions else {
            if refresh == nil { requestRefresh(delay: .zero) }
            return
        }
        for (shard, change) in snapshot {
            let previous = versions[shard] ?? 0
            guard change.revision > previous else { continue }
            guard let floor = change.historyFloor, previous >= floor,
                  change.changes.last?.revision == change.revision else {
                listGap = true
                break
            }
            versions[shard] = change.revision
            for entry in change.changes where entry.revision > previous && !entry.key.hasPrefix("assistant:") {
                changedKeys.insert(entry.key)
            }
        }
        listVersions = versions
        if changedKeys.count > 200 { listGap = true }
        scheduleListChanges()
    }

    private func scheduleListChanges() {
        guard refresh == nil, let uid, listGap || !changedKeys.isEmpty else { return }
        let delay = Duration.milliseconds(max(25, listRetryAt - InboxPush.now))
        if listGap || searchPrefix != nil {
            listGap = false
            changedKeys.removeAll()
            startListRefresh(after: nil, delay: delay, repairing: true)
            return
        }
        let expected = query, life = epoch
        refresh = Task { [weak self] in
            guard let self else { return }
            do { try await Task.sleep(for: delay) } catch { return }
            let keys = Set(self.changedKeys.sorted().prefix(Self.pageSize))
            guard !keys.isEmpty else { self.finishListRefresh(); return }
            self.changedKeys.subtract(keys)
            do {
                let response = try await InboxTransport(uid: uid).inboxItems(keys.sorted(), known: [:])
                guard self.epoch == life, self.query == expected, !Task.isCancelled else { return }
                if !self.listGap {
                    let current = keys.subtracting(self.changedKeys)
                    self.listRetryAt = 0
                    self.applyListChanges(current, rows: response.items, versions: response.versions ?? [:])
                }
            } catch {
                guard self.epoch == life, self.query == expected, !Task.isCancelled else { return }
                if (error as? InboxTransportError)?.authority != nil {
                    self.purgeCloud()
                    return
                }
                self.changedKeys.formUnion(keys)
                self.listRetryAt = InboxPush.now + 5000
                self.offline = true
                self.rebuild()
            }
            self.finishListRefresh()
        }
    }

    private func applyListChanges(_ keys: Set<String>, rows: [InboxRow], versions: [String: String],
                                  unchanged: Set<String> = []) {
        let confirmed = rows.filter { $0.valid && keys.contains($0.key) }
        for key in keys { rowVersions[key] = versions[key] }
        let removed = keys.subtracting(confirmed.map(\.key))
        if !removed.isEmpty {
            dropCloud { removed.contains($0.key) }
            notifications.revoke { removed.contains($0.key) }
        }
        verifyCloud(confirmed + remote.filter { unchanged.contains($0.key) })
        if keys.isEmpty {
            persistCloudCache()
            if offline { offline = false; rebuild() }
            return
        }
        remote.removeAll { keys.contains($0.key) }
        remote.append(contentsOf: confirmed.filter { row in
            guard matches(row) else { return false }
            guard let next else { return true }
            let rank = row.pinOrder ?? Int64.max, boundaryRank = next.pinOrder ?? Int64.max
            if rank != boundaryRank { return rank < boundaryRank }
            if row.lastActivityAt != next.lastActivityAt { return row.lastActivityAt > next.lastActivityAt }
            return row.key <= next.key
        })
        remote.sort(by: InboxRow.ordered)
        let capacity = max(1, loadedCloudPages) * Self.pageSize
        if remote.count > capacity {
            remote.removeLast(remote.count - capacity)
            if let tail = remote.last { next = InboxCursor(lastActivityAt: tail.lastActivityAt, key: tail.key, pinOrder: tail.pinOrder) }
        }
        let cachedKeys = Set(cached.map(\.key))
        cached.removeAll { keys.contains($0.key) }
        cached.append(contentsOf: confirmed.filter { cachedKeys.contains($0.key) && !$0.archived })
        let visibleKeys = Set(remote.map(\.key))
        rowVersions = rowVersions.filter { visibleKeys.contains($0.key) }
        persistCloudCache()
        offline = false
        rebuild()
    }

    func loadMore() {
        guard !loading, !loadMorePending else { return }
        limit += Self.pageSize
        rebuild()
        guard let next else { return }
        guard refresh == nil else { loadMorePending = true; return }
        startListRefresh(after: next, delay: .zero)
    }

    private func subscriptionUnauthorized(_ error: Error?) -> Bool {
        guard let code = (error as NSError?)?.code else { return false }
        return code == FirestoreErrorCode.permissionDenied.rawValue || code == FirestoreErrorCode.unauthenticated.rawValue
    }

    private func cloudAuthorized(_ ref: InboxRef, at now: Int64 = InboxPush.now) -> Bool {
        guard let verified = cloudVerification[ref], now >= verified else { return false }
        return now - verified < InboxCachedRow.lease
    }

    private func verifyCloud(_ rows: [InboxRow]) {
        let now = InboxPush.now
        for row in rows where row.valid { cloudVerification[row.ref] = now }
        scheduleCloudExpiration()
    }

    private func persistCloudCache() {
        let now = InboxPush.now
        let snapshot = cached.compactMap { row -> InboxCachedRow? in
            guard let time = cloudVerification[row.ref], cloudAuthorized(row.ref, at: now) else { return nil }
            return InboxCachedRow(row: row, verifiedAt: time)
        }
        let previous = cacheWrite
        previous?.cancel()
        let storage = files
        cacheWrite = Task.detached(priority: .utility) {
            await previous?.value
            if !Task.isCancelled { storage.saveCache(snapshot) }
        }
    }

    private func scheduleCloudExpiration() {
        cloudExpiration?.cancel()
        cloudRenewal?.cancel()
        guard let first = [cloudVerification.values.min(), teamUnreadVerifiedAt].compactMap({ $0 }).min() else { return }
        let life = epoch
        cloudExpiration = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(max(1, first + InboxCachedRow.lease - InboxPush.now))) } catch { return }
            guard let self, self.epoch == life else { return }
            let now = InboxPush.now
            let expired = Set(self.cloudVerification.keys.filter { !self.cloudAuthorized($0, at: now) })
            let shownExpired = self.remote.contains { expired.contains($0.ref) } ||
                self.verifiedActive.map { expired.contains($0.ref) } == true
            self.dropCloud(where: expired.contains)
            if let verified = self.teamUnreadVerifiedAt, verified + InboxCachedRow.lease <= now {
                self.teamUnreadVerifiedAt = nil
                self.teamUnreadTotals = nil
                if self.foreground { self.refreshTeamUnread() }
            }
            self.scheduleCloudExpiration()
            self.rebuild()
            if shownExpired && self.foreground && !self.loading {
                self.requestRefresh(delay: .zero)
                self.refreshActive()
            }
        }
        // Renew the loaded pages plus the selected conversation while they are
        // still valid. Only authenticated responses extend the hard deadline.
        guard foreground else { return }
        let visibleRefs = remote.map(\.ref) + (verifiedActive.map { [$0.ref] } ?? [])
        guard let firstVisible = visibleRefs.compactMap({ cloudVerification[$0] }).min() else { return }
        let due = InboxCachedRow.renewAt(verifiedAt: firstVisible, attemptedAt: lastCloudRenewal)
        cloudRenewal = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(max(1, due - InboxPush.now))) } catch { return }
            guard let self, self.epoch == life, self.foreground else { return }
            self.lastCloudRenewal = InboxPush.now
            self.renewListLease()
            self.refreshActive()
            self.scheduleCloudExpiration()
        }
    }

    private func renewListLease() {
        guard refresh == nil, let uid else { return }
        if !listListenerReady || remote.isEmpty {
            requestRefresh(delay: .zero)
            return
        }
        let keys = remote.map(\.key), known = rowVersions
        let expected = query, life = epoch
        refresh = Task { [weak self] in
            guard let self else { return }
            do {
                let batches = stride(from: 0, to: keys.count, by: Self.pageSize).map {
                    Array(keys[$0..<min(keys.count, $0 + Self.pageSize)])
                }
                let pages = try await withThrowingTaskGroup(of: InboxTransport.Rows.self) { group in
                    var remaining = batches.makeIterator()
                    func add(_ batch: [String]) {
                        let stamps = Dictionary(uniqueKeysWithValues: batch.compactMap { key in
                            known[key].map { (key, $0) }
                        })
                        group.addTask { try await InboxTransport(uid: uid).inboxItems(batch, known: stamps) }
                    }
                    for _ in 0..<4 { if let batch = remaining.next() { add(batch) } }
                    var pages: [InboxTransport.Rows] = []
                    while let page = try await group.next() {
                        pages.append(page)
                        if let batch = remaining.next() { add(batch) }
                    }
                    return pages
                }
                guard self.query == expected, self.epoch == life, !Task.isCancelled else { return }
                if !self.listGap {
                    let applicable = Set(keys).subtracting(self.changedKeys)
                    let unchanged = Set(pages.flatMap { $0.unchanged ?? [] }).intersection(applicable)
                    let versions = pages.reduce(into: [String: String]()) {
                        $0.merge($1.versions ?? [:]) { _, latest in latest }
                    }
                    self.applyListChanges(applicable.subtracting(unchanged), rows: pages.flatMap(\.items),
                                          versions: versions, unchanged: unchanged)
                }
            } catch {
                guard self.query == expected, self.epoch == life, !Task.isCancelled else { return }
                if (error as? InboxTransportError)?.authority != nil {
                    self.purgeCloud()
                    return
                }
            }
            self.finishListRefresh()
        }
    }

    private func dropCloud(where rejected: (InboxRef) -> Bool) {
        if let stagedRead, rejected(stagedRead.row.ref) {
            self.stagedRead = nil
            readTask?.cancel(); readTask = nil
        }
        remote.removeAll { rejected($0.ref) }
        cached.removeAll { rejected($0.ref) }
        if let row = verifiedActive, rejected(row.ref) { verifiedActive = nil }
        if let row = activeRow, rejected(row.ref) { activeRow = nil }
        if let row = route, rejected(row.ref) { route = nil }
        if let preview = notificationPreview, rejected(preview.row.ref) { dismissNotificationPreview() }
        if let notice, rejected(notice.ref) { self.notice = nil }
        if let inlineNotice, rejected(inlineNotice.ref) { self.inlineNotice = nil }
        for ref in Array(cloudVerification.keys) where rejected(ref) { cloudVerification.removeValue(forKey: ref) }
    }

    private func purgeCloud(rejected: InboxRef? = nil, failure: InboxAuthorityFailure? = nil) {
        if let rejected, let failure { purgeCloud(where: { failure.revokes($0, rejected: rejected) }) }
        else { purgeCloud(where: nil) }
    }

    func discardDeniedTeamRows(_ refs: Set<InboxRef>) {
        guard refs.contains(where: { cloudVerification[$0] != nil }) else {
            notifications.revoke(where: refs.contains)
            return
        }
        purgeCloud(where: refs.contains)
    }

    private func purgeCloud(where rejected: ((InboxRef) -> Bool)?) {
        notifications.revoke(where: rejected)
        if let offer = notificationOffer, rejected == nil || offer.ref.map({ rejected?($0) == true }) == true { notificationOffer = nil }
        invalidateListRefresh()
        invalidateActiveRefresh()
        cloudAuthorityRevision &+= 1
        next = nil
        teamUnreadInFlight = nil
        cancelTeamUnreadRefresh()
        teamUnreadTotals = nil
        if let rejected {
            dropCloud(where: rejected)
            refreshTeamUnread()
        } else {
            listSignals = nil
            listListenerReady = false
            dropCloud { _ in true }
            unreadBadge = 0
            offline = true
        }
        persistCloudCache()
        scheduleCloudExpiration()
        rebuild()
    }

    private func fetch(after: InboxCursor?, query expected: Int) async {
        guard let uid else { return }
        let life = epoch
        loading = true
        defer { if epoch == life && query == expected { loading = false } }
        let prefix = searchPrefix
        let session = InboxTransport(uid: uid)
        let pages = after == nil ? max(1, loadedCloudPages) : 1
        var more = after
        var rows = after == nil ? [] : remote
        let previous = rows.count
        let revalidating = after == nil && !remote.isEmpty
        var failures: Error?
        var successfulPages = 0
        var versions: [String: Int]?
        var stamps = after == nil ? [:] : rowVersions
        for _ in 0..<pages {
            let body = InboxListRequest(filter: filter, category: nil, archived: showArchived,
                                        searchPrefix: prefix, after: more, includeSignals: more == nil,
                                        includeVersions: true).requestValues
            do {
                let page: InboxPage = try await session.request(body)
                guard epoch == life, query == expected else { return }
                if let signals = page.signals { versions = signals }
                stamps.merge(page.versions ?? [:]) { _, latest in latest }
                let confirmed = page.items.filter(\.valid)
                rows.append(contentsOf: confirmed)
                if revalidating {
                    // Keep a verified page visible if rechecking a subsequent
                    // page takes longer than the previous lease.
                    let byKey = Dictionary(confirmed.map { ($0.key, $0) }, uniquingKeysWith: { _, last in last })
                    remote = remote.map { byKey[$0.key] ?? $0 }
                    verifyCloud(confirmed)
                    rebuild()
                }
                successfulPages += 1
                more = page.next
                if more == nil { break }
            } catch {
                failures = error
                break
            }
        }
        guard epoch == life, query == expected, !Task.isCancelled else { return }
        if let error = failures {
            if (error as? InboxTransportError)?.authority != nil {
                purgeCloud()
            } else if after != nil, case let .response(failure)? = error as? InboxTransportError,
                      failure.code == "SEARCH_CURSOR_EXPIRED" {
                resetQuery()
            } else {
                offline = true
                rebuild()
            }
        } else {
            offline = false
            remote = rows
            rowVersions = stamps
            if let versions {
                listVersions = versions
                if let listSignals { receiveListSignals(listSignals) }
            }
            loadedCloudPages = after == nil ? successfulPages : loadedCloudPages + successfulPages
            next = more
            // A continuation response only renewed the newly appended page.
            if !revalidating { verifyCloud(Array(rows.dropFirst(previous))) }
            else { scheduleCloudExpiration() }

            if filter == .all && prefix == nil && !showArchived {
                cached = rows
                persistCloudCache()
            }
            rebuild()
            resumeReadBatch()
        }
    }

    private func matches(_ row: InboxRow) -> Bool {
        filter.accepts(row, archivedOnly: showArchived) && row.isPrivateChat
    }

    private func rebuild() {
        var rows: [String: InboxRow] = [:]
        let now = InboxPush.now
        for row in (offline ? cached + remote : remote)
            where cloudAuthorized(row.ref, at: now) && (local[row.key] == nil || allowsAssistantSync(row.key)) {
            rows[row.key] = applyingPending(row)
        }
        for input in Array(local.values) + availableRemoteRows {
            var row = input
            if local[row.key] != nil { row.ref = localAssistantRef(row.ref) }
            let server = rows[row.key] ?? verifiedActive.flatMap { $0.key == row.key &&
                (local[row.key] == nil || allowsAssistantSync(row.key)) ? $0 : nil }
            if let server {
                var merged = row
                merged.ref = server.ref
                merged.pinOrder = server.pinOrder; merged.archived = server.archived; merged.notificationMode = server.notificationMode
                merged.notificationModeBeforeMute = server.notificationModeBeforeMute
                merged.preferencesRevision = server.preferencesRevision
                merged.manualUnread = server.manualUnread; merged.manualUnreadRevision = server.manualUnreadRevision
                merged.readThrough = max(row.readThrough, min(row.sourceCursor, server.readThrough))
                merged.unreadCount = max(0, merged.sourceCursor - merged.readThrough)
                rows[row.key] = applyingPending(merged)
            } else {
                rows[row.key] = applyingPending(row)
            }
        }
        let matches = orderedMatches(rows.values)
        visible = Array(matches.prefix(limit))
        hasMore = next != nil || matches.count > limit
        var teamRows = Dictionary(uniqueKeysWithValues: rows.values.filter { $0.ref.kind == .team }.map { ($0.ref, $0) })
        for row in cached where row.ref.kind == .team && cloudAuthorized(row.ref, at: now) {
            if let listed = rows[row.key], listed.ref != row.ref { continue }
            if teamRows[row.ref].map({ row.isNewer(than: $0) }) ?? true {
                teamRows[row.ref] = applyingPending(row)
            }
        }
        self.teamRows = teamRows
        if let current {
            let listed = rows[current.key].flatMap { $0.ref == current ? $0 : nil }
            if let verifiedActive, verifiedActive.ref == current,
               listed.map({ current.kind == .team && verifiedActive.isNewer(than: $0) }) ?? true {
                activeRow = applyingPending(verifiedActive)
            } else {
                activeRow = listed
            }
        }
        updateTeamUnread()
    }

    private func updateTeamUnread() {
        guard var totals = teamUnreadTotals else {
            unreadByTeam = teamRows.values.reduce(into: [:]) { counts, row in
                guard row.category == .team, !row.archived else { return }
                counts[row.ref.sourceId] = (counts[row.ref.sourceId] ?? InboxUnread()) + row.unread
            }
            return
        }
        for (id, delta) in confirmedTeamUnread {
            totals[id, default: .init(count: 0, manualCount: 0)].count += delta.count
            totals[id, default: .init(count: 0, manualCount: 0)].manualCount += delta.manualCount
        }
        for confirmed in confirmedTeamRows().values where confirmed.category == .team {
            guard pendingByKey[confirmed.key] != nil else { continue }
            let visible = applyingPending(confirmed)
            let before = confirmed.archived ? InboxUnread() : confirmed.unread
            let after = visible.archived ? InboxUnread() : visible.unread
            let id = confirmed.ref.sourceId
            totals[id, default: .init(count: 0, manualCount: 0)].count += after.count - before.count
            totals[id, default: .init(count: 0, manualCount: 0)].manualCount += (after.manual ? 1 : 0) - (before.manual ? 1 : 0)
        }
        unreadByTeam = totals.mapValues { InboxUnread(count: max(0, $0.count), manual: $0.manualCount > 0) }
    }

    private func trackTeamUnreadWrite(_ id: String?) {
        let previous = teamUnreadInFlight
        teamUnreadInFlight = id
        if let previous, previous != id { refreshTeamUnread(ids: [previous]) }
    }

    private func recordTeamUnreadConfirmation(before: InboxRow, after: InboxRow) {
        guard before.category == .team, teamUnreadTotals != nil else { return }
        let previous = before.archived ? InboxUnread() : before.unread
        let current = after.archived ? InboxUnread() : after.unread
        guard previous != current else { return }
        teamUnreadAcknowledgement &+= 1
        let id = before.ref.sourceId
        var delta = confirmedTeamUnread[id] ?? (revision: 0, count: 0, manualCount: 0)
        delta.revision = teamUnreadAcknowledgement
        delta.count += current.count - previous.count
        delta.manualCount += (current.manual ? 1 : 0) - (previous.manual ? 1 : 0)
        confirmedTeamUnread[id] = delta
        refreshTeamUnread(ids: [id])
    }

    private func confirmedTeamRows() -> [InboxRef: InboxRow] {
        guard !pendingByKey.isEmpty else { return [:] }
        return (cached + remote + (verifiedActive.map { [$0] } ?? [])).reduce(into: [:]) { rows, row in
            guard row.ref.kind == .team, pendingByKey[row.key] != nil, cloudAuthorized(row.ref) else { return }
            if rows[row.ref].map({ row.isNewer(than: $0) }) ?? true { rows[row.ref] = row }
        }
    }

    func friendUnread(_ ref: InboxRef, count: Int, manual: Bool, head: Int, through: Int) -> InboxUnread {
        let latest = InboxUnread(count: count, manual: manual)
        // Observe row updates so pending mutations trigger the list to redraw.
        guard row(ref) != nil, pendingByKey[ref.key] != nil,
              var confirmed = confirmedTeamRows()[ref] else { return latest }
        confirmed.unreadCount = count
        confirmed.manualUnread = manual
        confirmed.sourceCursor = head
        confirmed.readThrough = through
        return applyingPending(confirmed).unread
    }

    private func orderedMatches(_ rows: Dictionary<String, InboxRow>.Values) -> [InboxRow] {
        guard let prefix = searchPrefix else { return rows.filter(matches).sorted(by: InboxRow.ordered) }
        return rows.filter(matches)
            .map { (title: InboxTitleSearch.normalize($0.title), row: $0) }
            .filter { $0.title.hasPrefix(prefix) }
            .sorted { lhs, rhs in
                if lhs.title != rhs.title { return lhs.title.utf8.lexicographicallyPrecedes(rhs.title.utf8) }
                return lhs.row.key < rhs.row.key
            }
            .map { $0.row }
    }

    private func applyingPending(_ original: InboxRow) -> InboxRow {
        var row = original
        if row.ref.kind == .assistant, let own = state.personal[row.key] {
            row.readThrough = min(row.sourceCursor, max(row.readThrough, own.readThrough))
            row.unreadCount = max(0, row.sourceCursor - row.readThrough)
            let hasServerState = !offline && (remote.contains { $0.ref == row.ref } || verifiedActive?.ref == row.ref)
            if !hasServerState {
                if row.manualUnreadRevision <= own.manualUnreadRevision {
                    row.manualUnread = own.manualUnread
                    row.manualUnreadRevision = own.manualUnreadRevision
                }
                row.pinOrder = own.pinOrder; row.notificationMode = own.notificationMode; row.archived = own.archived
                row.notificationModeBeforeMute = own.notificationModeBeforeMute
                row.preferencesRevision = own.preferencesRevision
            }
        }
        for op in pendingByKey[row.key] ?? [] where op.generation == row.ref.generation {
            switch op.action {
            case .markRead:
                let through = op.through ?? 0
                row.readThrough = min(row.sourceCursor, max(row.readThrough, through))
                if through >= row.sourceCursor { row.unreadCount = 0; row.mentionCount = 0 }
                if op.preserveManualUnread != true, row.manualUnread && op.manualUnreadRevision == row.manualUnreadRevision {
                    row.manualUnread = false
                    row.manualUnreadRevision += 1
                }
            case .markUnread:
                if op.expectedManualUnreadRevision == row.manualUnreadRevision {
                    row.manualUnread = true
                    // Pending operations have provisional revisions. A read
                    // acquired earlier cannot clear a subsequent reminder.
                    row.manualUnreadRevision += 1
                }
            case .preferences:
                let revision = row.preferencesRevision ?? 0
                if let patch = op.preferences, op.expectedPreferencesRevision == revision {
                    row.preferencesRevision = revision + 1
                    if patch.clearPin == true { row.pinOrder = nil }
                    if let order = patch.pinOrder { row.pinOrder = order }
                    if let mode = patch.notificationMode {
                        row.notificationModeBeforeMute = row.notificationMode.previousMode(whenChangingTo: mode, saved: row.notificationModeBeforeMute)
                        row.notificationMode = mode
                    }
                    if let archived = patch.archived { row.archived = archived }
                }
            case .assistantSummary, .assistantRemove, .assistantSync, .peerReceipts: break
            }
        }
        return row
    }

    func row(_ ref: InboxRef) -> InboxRow? {
        if ref.kind == .team {
            guard cloudAuthorized(ref) else { return nil }
            return activeRow?.ref == ref ? activeRow : teamRows[ref]
        }
        if let row = activeRow, row.ref == ref { return row }
        if let row = visible.first(where: { $0.ref == ref }) { return row }
        if cloudAuthorized(ref), local[ref.key] == nil || allowsAssistantSync(ref.key),
           let row = (remote + cached).first(where: { $0.ref == ref }) { return applyingPending(row) }
        if var row = local[ref.key] {
            row.ref = localAssistantRef(row.ref)
            if row.ref == ref { return applyingPending(row) }
        }
        if let row = availableRemoteRows.first(where: { $0.ref == ref }) { return applyingPending(row) }
        return nil
    }

    /// The team directory can include conversations outside the loaded inbox page.
    func teamRow(_ ref: InboxRef, directory: InboxRow?) -> InboxRow? {
        let listed = row(ref)
        guard let directory else { return listed }
        if let listed, !directory.isNewer(than: listed) { return listed }
        return applyingPending(directory)
    }

    func updateRemoteAssistant(rows: [InboxRow], activity: [String: InboxAssistantActivity]) {
        availableRemoteRows = rows.filter(\.valid)
        availableRemoteActivity = activity
        rebuild()
    }

    func localAssistantRef(_ ref: InboxRef) -> InboxRef {
        _ = personalRevision
        guard allowsAssistantSync(ref.key), let generation = state.assistantGenerations[ref.sourceId] else { return ref }
        return InboxRef(kind: .assistant, sourceId: ref.sourceId, conversationId: ref.conversationId, generation: generation)
    }

    func remoteAssistantRef(host: String, session: String) -> InboxRef? {
        _ = visible
        let sessionID = canonicalSessionID(session)
        if let target = notificationPreview?.row, target.remoteHostId == host,
           target.ref.conversationId == sessionID, cloudAuthorized(target.ref) { return target.ref }
        let localRemote = availableRemoteRows.first { $0.remoteHostId == host && $0.ref.conversationId == sessionID }
        if let verifiedActive, verifiedActive.key == localRemote?.key, cloudAuthorized(verifiedActive.ref) {
            return verifiedActive.ref
        }
        let cloud = (remote + cached).first {
            $0.remoteHostId == host && $0.ref.conversationId == sessionID && cloudAuthorized($0.ref)
        }
        return cloud?.ref ?? localRemote?.ref
    }

    func updateLocal(rows: [InboxRow], activity: [String: InboxAssistantActivity]) {
        var validRows = rows.filter(\.valid)
        var nextActivity = activity
        var active: [String: Set<String>] = [:]
        var pendingRows: [NotificationRow] = []
        for index in validRows.indices {
            let row = validRows[index]
            guard let incoming = activity[row.key] else { continue }
            let previous = localActivity[row.key]
            if let previous, previous.sourceRevision > incoming.sourceRevision {
                nextActivity[row.key] = previous
                validRows[index] = InboxAssistantSummary(activity: previous).updating(row)
                continue
            }
            let shares = allowsAssistantSync(row.key)
            if let actions = incoming.notificationActions {
                active[row.key] = Set(actions.map(\.id))
                if !shares, let snapshot = incoming.exactPendingActions {
                    pendingRows += actions.map { action in
                        NotificationRow(id: NotificationRow.localActionNoticeID(key: row.key, actionID: action.id),
                            key: row.key, generation: row.ref.generation, through: row.sourceCursor,
                            kind: action.kind.rawValue, title: row.title, sourceLabel: "Assistant",
                            lastActivityAt: snapshot.at, result: "pending", localActionID: action.id)
                    }
                }
            } else if let previous, previous.sourceRevision == incoming.sourceRevision,
                      previous.pendingActionRevision == incoming.pendingActionRevision,
                      previous.pendingActionCount == incoming.pendingActionCount,
                      let known = previous.exactPendingActions {
                nextActivity[row.key]?.exactPendingActions = known
            }
            guard !shares else { continue }
            let newFailure = row.state == "failed" && incoming.failureRevision != previous?.failureRevision
            let kind: String
            let at: Int64
            let revision: Int
            var localResultRevision: Int?
            if newFailure {
                kind = "failure"
                at = incoming.failureAt ?? 0
                revision = incoming.failureRevision ?? incoming.sourceRevision
            } else if let previous, incoming.cursor > previous.cursor, incoming.previewKind != nil {
                kind = incoming.previewKind == "failure" ? "failure" : "completion"
                at = incoming.lastMeaningfulAt
                revision = incoming.sourceRevision
                localResultRevision = revision
            } else { continue }
            let id = NotificationRow.localID(key: row.key, kind: kind, revision: revision)
            notifications.insertLocal(NotificationRow(id: id, key: row.key, generation: row.ref.generation,
                through: row.sourceCursor, kind: kind, title: row.title, sourceLabel: "Assistant",
                lastActivityAt: at, localResultRevision: localResultRevision))
        }
        notifications.reconcileLocalActions(active: active, rows: pendingRows)
        local = Dictionary(validRows.map { ($0.key, $0) }, uniquingKeysWith: { a, b in a.sourceRevision >= b.sourceRevision ? a : b })
        localActivity = nextActivity
        rebuild()
        enqueueSummaries()
    }

    private func enqueueSummaries() {
        guard uid != nil, state.assistantSync, storageAvailable else { return }
        let needsPublish = localActivity.filter { key, activity in
            guard state.sharesAssistant(key) else { return false }
            guard let sent = published[key] else { return true }
            return activity.sourceRevision > sent.revision ||
                (activity.sourceRevision == sent.revision && !sent.exactActions && activity.notificationActions != nil)
        }
        let queue = needsPublish.compactMap { key, activity in
            local[key].map { row in
                var operation = InboxOperation(action: .assistantSummary, ref: row.ref,
                                               summary: InboxAssistantSummary(activity: activity))
                operation.consentRevision = state.assistantConsentRevision
                operation.conversationConsentRevision = state.assistantSharing?[key]?.revision
                return operation
            }
        }
        if !queue.isEmpty, admit(queue) {
            for (key, activity) in needsPublish {
                published[key] = (activity.sourceRevision, activity.notificationActions != nil)
            }
        }
    }

    private func allowsAssistantSync(_ key: String) -> Bool {
        state.assistantSync && state.sharesAssistant(key)
    }

    func localAssistantSharing(_ row: InboxRow) -> Bool? {
        _ = personalRevision
        guard uid != nil, row.ref.kind == .assistant, local[row.key] != nil else { return nil }
        return state.sharesAssistant(row.key)
    }

    func setLocalAssistantSharing(_ enabled: Bool, row: InboxRow) {
        guard let sharing = localAssistantSharing(row), sharing != enabled else { return }
        var candidate = state
        let choice = candidate.setSharing(enabled, for: row.key)
        if !enabled {
            let nextUpload = candidate.queue.contains { $0.key == row.key && $0.action == .assistantSummary && $0.id == inFlight }
            let wasRegistered = candidate.assistantGenerations[row.ref.sourceId] != nil ||
                (remote + cached).contains { $0.key == row.key }
            // Revoking cloud permission retires pending copies of the local
            // read and preference mutations. Their local effects are durable.
            candidate.queue.removeAll { op in
                op.key == row.key && op.action != .assistantRemove && op.id != inFlight
            }
            if candidate.assistantSync && (wasRegistered || nextUpload) {
                var removal = InboxOperation(action: .assistantRemove, ref: row.ref)
                removal.sourceRevision = max(row.sourceRevision, localActivity[row.key]?.sourceRevision ?? 0)
                removal.conversationConsentRevision = choice.revision
                do { try candidate.enqueue([removal], inFlight: inFlight) }
                catch { issue = .backpressure; return }
            }
        }
        guard commit(candidate) else { return }
        personalRevision &+= 1
        published.removeValue(forKey: row.key)
        if !enabled {
            dropCloud { $0.key == row.key }
            persistCloudCache()
            scheduleCloudExpiration()
        }
        enqueueSummaries()
        flushSoon(delay: .zero)
        rebuild()
    }

    func setAssistantSync(_ enabled: Bool) {
        guard uid != nil, state.assistantSync != enabled else { return }
        var candidate = state
        candidate.assistantSync = enabled
        candidate.assistantConsentRevision = (state.assistantConsentRevision ?? 0) + 1
        let consentRevision = candidate.assistantConsentRevision
        if !enabled {
            let oldSources = candidate.queue.compactMap { $0.summary?.activity.sourceId }
            let sourceIDs = localSourceIDs.union(oldSources).union(candidate.assistantGenerations.keys)
            candidate.retireAssistantWrites(for: sourceIDs)
            do {
                try candidate.enqueue(sourceIDs.map { source in
                    var op = InboxOperation(action: .assistantSync, ref: InboxRef(kind: .assistant, sourceId: source,
                                                                                   conversationId: "source", generation: 1))
                    op.enabled = false
                    op.consentRevision = consentRevision
                    return op
                }, inFlight: inFlight)
            } catch { issue = .backpressure; return }
            published = [:]
        }
        guard commit(candidate) else { return }
        assistantSync = enabled
        enqueueSummaries()
        flushSoon()
        rebuild()
    }

    func setDMReceipts(_ enabled: Bool) {
        guard uid != nil, let confirmedRevision = state.peerReceiptsRevision, dmReceipts != enabled else { return }
        var candidate = state
        var operation = InboxOperation(action: .peerReceipts, enabled: enabled)
        if let pending = candidate.queue.last(where: { $0.action == .peerReceipts }) {
            operation.expectedDMReceiptsRevision = pending.expectedDMReceiptsRevision ?? confirmedRevision
            operation.precedingDMReceiptsOperationID = pending.id == inFlight ? pending.id : pending.precedingDMReceiptsOperationID
        } else {
            operation.expectedDMReceiptsRevision = confirmedRevision
        }
        do { try candidate.enqueue([operation], inFlight: inFlight) }
        catch { issue = .backpressure; return }
        if commit(candidate) { dmReceipts = enabled; flushSoon() }
    }

    func peerReceipt(_ ref: InboxRef) async -> Int? {
        guard dmReceipts, ref.kind == .team, let uid else { return nil }
        let result: InboxTransport.PeerReceipt? = try? await InboxTransport(uid: uid).request(
            ["action": "peerReceipt", "key": ref.key, "generation": ref.generation]
        )
        guard self.uid == uid, dmReceipts else { return nil }
        return result?.readThrough
    }

    func markRead(_ rows: [InboxRow]) {
        // Capture the current rows before queue admission, including reminder
        // revisions, so a later message or manual reminder survives.
        let operations = rows.map { ($0, InboxOperation($0.frozenRead())) }
        apply(operations)
    }

    func markRead(_ row: InboxRow, through: Int) {
        apply([(row, InboxOperation(row.frozenRead(through: through)))])
    }

    func markUnread(_ rows: [InboxRow]) {
        apply(rows.map { ($0, InboxOperation(markingUnread: $0)) })
    }

    func markAllRead() {
        guard canMarkAllRead, let uid else { return }
        let batch = InboxReadBatch(requestedAt: InboxPush.now)
        var candidate = state
        candidate.beginReadBatch(batch, localRows: [])
        guard commit(candidate) else { return }
        markingAllRead = true
        rebuild()
        runReadBatch(batch, account: uid, submit: true)
    }

    private func pauseReadBatch() {
        readBatchTaskRevision &+= 1
        readBatchTask?.cancel()
        readBatchTask = nil
    }

    private func resumeReadBatch() {
        guard foreground, readBatchTask == nil, let uid, let batch = state.readBatch else { return }
        runReadBatch(batch, account: uid, submit: false)
    }

    private func runReadBatch(_ batch: InboxReadBatch, account: String, submit: Bool) {
        let life = epoch
        readBatchTaskRevision &+= 1
        let revision = readBatchTaskRevision
        readBatchTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.readBatchTaskRevision == revision { self.readBatchTask = nil }
            }
            let api = InboxTransport(uid: account)
            var firstRequest = submit
            while self.epoch == life, self.readBatchTaskRevision == revision, !Task.isCancelled {
                let body: [String: Any] = firstRequest ? batch.createRequest : batch.statusRequest
                firstRequest = false
                do {
                    let status: InboxTransport.ReadBatchStatus = try await api.request(body)
                    guard self.epoch == life, self.readBatchTaskRevision == revision, status.jobId == batch.id else { return }
                    switch status.state {
                    case .complete, .expired:
                        self.finishReadBatch(batch, failed: status.state == .expired)
                        return
                    case .queued, .running:
                        break
                    }
                } catch {
                    guard self.epoch == life, self.readBatchTaskRevision == revision, !Task.isCancelled else { return }
                    if let transport = error as? InboxTransportError, case let .response(failure) = transport {
                        if failure.accountUnauthorized { self.purgeCloud(); return }
                        if failure.status == 404 || failure.status == 403 {
                            self.finishReadBatch(batch, failed: true)
                            return
                        }
                    }
                }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
        }
    }

    private func finishReadBatch(_ batch: InboxReadBatch, failed: Bool) {
        guard state.readBatch == batch else { return }
        var candidate = state
        candidate.readBatch = nil
        guard commit(candidate) else { return }
        markingAllRead = false
        if failed { issue = .readBatchUnavailable }
        requestRefresh(delay: .zero)
        refreshActive()
    }


    func preferences(_ rows: [InboxRow], patch: InboxPreferencePatch) {
        apply(rows.map { ($0, InboxOperation(preferences: patch, row: $0)) })
    }

    func canMovePin(_ row: InboxRow, by offset: Int) -> Bool { adjacentPin(row, by: offset) != nil }

    func movePin(_ row: InboxRow, by offset: Int) {
        guard let other = adjacentPin(row, by: offset), let first = row.pinOrder, let second = other.pinOrder else { return }
        if first == second {
            if offset < 0, first == 0 {
                preferences([other], patch: .init(pinOrder: 1))
            } else {
                preferences([row], patch: .init(pinOrder: first + Int64(offset)))
            }
            return
        }
        apply([
            (row, InboxOperation(preferences: .init(pinOrder: second), row: row)),
            (other, InboxOperation(preferences: .init(pinOrder: first), row: other))
        ])
    }

    private func adjacentPin(_ row: InboxRow, by offset: Int) -> InboxRow? {
        guard searchPrefix == nil else { return nil }
        let pinned = visible.filter { $0.pinOrder != nil }.sorted(by: InboxRow.ordered)
        guard let current = pinned.firstIndex(where: { $0.ref == row.ref }),
              pinned.indices.contains(current + offset) else { return nil }
        return pinned[current + offset]
    }

    private func apply(_ operations: [(InboxRow, InboxOperation)], flushDelay: Duration = .seconds(1)) {
        var candidate = state
        var network: [InboxOperation] = []
        for (row, op) in operations {
            if row.ref.kind == .assistant && (local[row.key] != nil || availableRemoteActivity[row.key] != nil) {
                candidate.applyLocal(op, row: row)
                if local[row.key] != nil {
                    if allowsAssistantSync(row.key) && localActivity[row.key] != nil { network.append(op) }
                } else if cloudAuthorized(row.ref) &&
                            (verifiedActive?.ref == row.ref || (remote + cached).contains(where: { $0.ref == row.ref })) {
                    network.append(op)
                }
            } else if uid != nil {
                network.append(op)
            }
        }
        do { try candidate.enqueue(network, inFlight: inFlight) }
        catch { issue = .backpressure; return }
        if commit(candidate) { rebuild(); flushSoon(delay: flushDelay) }
    }

    @discardableResult
    private func admit(_ operations: [InboxOperation]) -> Bool {
        var candidate = state
        do { try candidate.enqueue(operations, inFlight: inFlight) }
        catch { issue = .backpressure; return false }
        guard commit(candidate) else { return false }
        flushSoon()
        return true
    }

    @discardableResult
    private func commit(_ candidate: InboxAccountState) -> Bool {
        guard storageAvailable else { issue = .storage; return false }
        do {
            try files.save(candidate, replacing: state)
            let next = candidate.queue
            if next.rebuilt {
                pendingByKey = Dictionary(grouping: next, by: \.key).mapValues { $0[...] }
            } else {
                for position in next.changed.sorted() {
                    let previous = state.queue.indices.contains(position) ? state.queue[position] : nil
                    let replacement = next.indices.contains(position) ? next[position] : nil
                    if let previous, let index = pendingByKey[previous.key]?.firstIndex(where: { $0.id == previous.id }) {
                        if let replacement { pendingByKey[previous.key]?[index] = replacement }
                        else {
                            if index == pendingByKey[previous.key]?.startIndex { pendingByKey[previous.key]?.removeFirst() }
                            else { pendingByKey[previous.key]?.remove(at: index) }
                            if let remaining = pendingByKey[previous.key] {
                                if remaining.isEmpty { pendingByKey[previous.key] = nil }
                                else if remaining.startIndex > 64, remaining.startIndex >= remaining.count {
                                    pendingByKey[previous.key] = Array(remaining)[...]
                                }
                            }
                        }
                    } else if let replacement {
                        pendingByKey[replacement.key, default: []].append(replacement)
                    }
                }
            }
            state = candidate
            state.queue.markPersisted()
            return true
        } catch { issue = .storage; return false }
    }

    func draftPreview(_ row: InboxRow) -> String? {
        guard let uid, row.isPrivateChat else { return nil }
        let key = TeamComposerDraft.key(uid: uid, teamID: row.ref.sourceId, generation: row.ref.generation,
                                        conversationID: row.ref.conversationId)
        guard let data = draft(for: key, uid: uid),
              let draft = try? JSONDecoder().decode(TeamComposerDraft.self, from: data) else { return nil }
        return draft.inboxPreview
    }

    func draft(for key: String, uid expected: String?) -> Data? {
        _ = personalRevision
        guard expected == uid else { return nil }
        return drafts.draft(for: key)
    }

    func saveDraft(_ data: Data?, for key: String, uid expected: String?) {
        guard expected == uid, drafts.save(data, for: key) else { return }
        personalRevision &+= 1
    }

    /// A send may begin only after its immutable retry identifiers are on disk.
    func persistDraft(_ data: Data?, for key: String, uid expected: String) async throws {
        guard storageAvailable, expected == uid else { throw TeamMessageFailure(code: "STORAGE_FAILED") }
        saveDraft(data, for: key, uid: expected)
        let written = await drafts.flush()?.value
        guard written != false, expected == uid else { throw TeamMessageFailure(code: "STORAGE_FAILED") }
    }

    private func flushSoon(delay: Duration = .seconds(1)) {
        guard let uid, !state.queue.isEmpty, flush == nil else { return }
        let life = epoch
        flush = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            await self?.drain(uid: uid, life: life)
        }
    }

    private func drain(uid: String, life: Int) async {
        var retry = false
        defer {
            if epoch == life {
                flush = nil; inFlight = nil
                trackTeamUnreadWrite(nil)
                if retry { flushSoon(delay: .seconds(5)) }
                else if !state.queue.isEmpty { flushSoon() }
                requestRefresh()
            }
        }
        let api = InboxTransport(uid: uid)
        var confirmedReceipts = false
        while epoch == life, !Task.isCancelled, let operation = state.queue.first {
            inFlight = operation.id
            var request = operation
            let ref = InboxRef(key: request.key, generation: request.generation)
            let previousTeamRow = ref.flatMap { ref in ref.kind == .team ? confirmedTeamRows()[ref] : nil }
            trackTeamUnreadWrite(previousTeamRow?.category == .team ? previousTeamRow?.ref.sourceId : nil)
            if let ref, ref.kind == .assistant, local[ref.key] != nil,
               let boundGeneration = state.assistantGenerations[ref.sourceId] {
                request.generation = boundGeneration
            }
            let authority = cloudAuthorityRevision
            var source: InboxTransport.AssistantSource?
            var accountPreferences: InboxTransport.AccountPreferences?
            var confirmedRow: InboxRow?
            do {
                var privateVersions = InboxPrivateNoticeVersions()
                if let summary = request.summary {
                    let retained = await notifications.retainedLocalNotices(key: request.key)
                    guard epoch == life, !Task.isCancelled else { return }
                    guard state.queue.first?.id == operation.id else { continue }
                    privateVersions = summary.privateNoticeVersions(key: request.key, retained: retained)
                }
                let result = try await api.operation(request, privateNoticeVersions: privateVersions)
                guard epoch == life else { return }
                guard state.queue.first?.id == operation.id else { continue }
                accountPreferences = result.accountPreferences
                if cloudAuthorityRevision == authority { source = result.source }
                if let row = result.row, cloudAuthorityRevision == authority {
                    confirmedRow = row
                }
            }
            catch {
                guard epoch == life, !Task.isCancelled else { return }
                guard state.queue.first?.id == operation.id else { continue }
                if let transport = error as? InboxTransportError, case let .response(failure) = transport {
                    if operation.action == .peerReceipts &&
                        ["DM_RECEIPTS_REVISION_REQUIRED", "DM_RECEIPTS_REVISION_CONFLICT"].contains(failure.code ?? "") {
                        guard let prefs: InboxTransport.AccountPreferences = try? await api.request(["action": "accountPreferences"]),
                              let revision = prefs.dmReceiptsRevision else { retry = true; return }
                        guard epoch == life, !Task.isCancelled else { return }
                        var candidate = state
                        candidate.reconcileReceiptConflict(enabled: prefs.dmReceipts, revision: revision)
                        guard commit(candidate) else { retry = true; return }
                        dmReceipts = candidate.queue.last(where: { $0.action == .peerReceipts })?.enabled ?? candidate.peerReceipts
                        dmReceiptsReady = true
                        issue = .preferenceConflict
                        continue
                    }
                    let manualConflict = operation.action == .markUnread &&
                        ["MANUAL_REVISION_REQUIRED", "MANUAL_REVISION_CONFLICT"].contains(failure.code ?? "")
                    let preferenceConflict = operation.action == .preferences &&
                        ["PREFERENCE_REVISION_REQUIRED", "PREFERENCE_REVISION_CONFLICT", "OPERATION_CONFLICT"].contains(failure.code ?? "")
                    let consentConflict = [.assistantSummary, .assistantRemove, .assistantSync].contains(operation.action) &&
                        ["STALE_CONVERSATION_CONSENT", "STALE_SOURCE_REVISION", "CONSENT_REVISION_CONFLICT", "CONSENT_REVISION_REQUIRED"]
                            .contains(failure.code ?? "")
                    let invalidCursor = operation.action == .markRead && failure.code == "INVALID_READ_CURSOR"
                    if manualConflict || preferenceConflict || consentConflict || invalidCursor {
                        var candidate = state
                        candidate.queue.removeAll { pending in
                            pending.id == operation.id || (preferenceConflict && pending.action == .preferences &&
                                pending.key == operation.key && pending.generation == operation.generation)
                        }
                        guard commit(candidate) else { retry = true; return }
                        issue = preferenceConflict ? .preferenceConflict : .unavailable
                        continue
                    }
                }
                if let failure = (error as? InboxTransportError)?.authority {
                    issue = .unavailable
                    if failure.accountUnauthorized {
                        purgeCloud()
                        retry = true
                        return
                    }
                    if let rejected = InboxRef(key: request.key, generation: request.generation) {
                        purgeCloud(rejected: rejected, failure: failure)
                        var candidate = state
                        candidate.discardRejected(operation, rejected: rejected, failure: failure)
                        guard commit(candidate) else { retry = true; return }
                        continue
                    }
                    purgeCloud()
                } else {
                    issue = .sync
                    retry = true
                    return
                }
            }
            guard epoch == life else { return }
            var candidate = state
            guard candidate.queue.first?.id == operation.id else { continue }
            candidate.queue.acknowledgeFirst()
            if let accountPreferences {
                candidate.peerReceipts = accountPreferences.dmReceipts
                candidate.peerReceiptsRevision = accountPreferences.dmReceiptsRevision
                for index in candidate.queue.indices where candidate.queue[index].precedingDMReceiptsOperationID == operation.id {
                    candidate.queue[index].expectedDMReceiptsRevision = accountPreferences.dmReceiptsRevision
                    candidate.queue[index].precedingDMReceiptsOperationID = nil
                }
            }
            if let source, let ref = InboxRef(key: operation.key, generation: operation.generation) {
                candidate.assistantGenerations[ref.sourceId] = source.enabled ? source.generation : nil
                if source.enabled, let read = candidate.assistantReadAfterPublication(operation, generation: source.generation) {
                    do { try candidate.enqueue([read], inFlight: inFlight) }
                    catch { issue = .backpressure; retry = true; return }
                }
            }
            guard commit(candidate) else { retry = true; return }
            if let row = confirmedRow {
                verifyCloud([row])
                if let index = remote.firstIndex(where: { $0.ref == row.ref }) { remote[index] = row }
                if let index = cached.firstIndex(where: { $0.ref == row.ref }) { cached[index] = row }
                else if row.ref.kind == .team { cached.append(row) }
                if current == row.ref { verifiedActive = row }
                if let previousTeamRow, previousTeamRow.ref == row.ref {
                    recordTeamUnreadConfirmation(before: previousTeamRow, after: row)
                }
                rebuild()
            }
            if accountPreferences != nil {
                confirmedReceipts = true
                dmReceipts = candidate.queue.last(where: { $0.action == .peerReceipts })?.enabled ?? candidate.peerReceipts
                dmReceiptsReady = candidate.peerReceiptsRevision != nil
            }
            if source != nil { personalRevision &+= 1 }
        }
        if confirmedReceipts && epoch == life { await getAccountPreferences(uid, life: life) }
        rebuild()
    }

    /// The caller supplies a contiguous, visibly read cursor. Reference and
    /// search previews never call this method.
    func sawContent(_ row: InboxRow, through: Int) {
        guard canObserveSource(row.ref) else { return }
        let read = row.frozenRead(through: through, observesFailure: false)
        guard read.through > row.readThrough else { return }
        if let stagedRead, stagedRead.row.ref == row.ref, stagedRead.read.through >= read.through { return }
        stagedRead = (row, read)
        guard readTask == nil else { return }
        readTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            self?.leaveReadContext()
        }
    }

    func leaveReadContext() {
        readTask?.cancel(); readTask = nil
        guard let stagedRead else { return }
        self.stagedRead = nil
        let ref = stagedRead.row.ref
        guard let original = row(ref) ?? (ref.kind == .team && current == ref ? stagedRead.row : nil) else { return }
        apply([(original, InboxOperation(stagedRead.read))], flushDelay: .zero)
    }

    private func updatePresence() {
        presence?.cancel()
        guard let uid, let device = PushRegistration.shared.remoteInstallationId else { return }
        let life = epoch
        let active = foreground
        let ref = (notificationPreview == nil ? current : nil).flatMap { ref in
            ref.kind == .assistant && local[ref.key] != nil && !allowsAssistantSync(ref.key) ? nil : ref
        }
        presence = Task { [weak self] in
            repeat {
                guard self?.epoch == life, !Task.isCancelled else { return }
                var body: [String: Any] = [
                    "action": "presence", "deviceId": device, "key": ref?.key as Any? ?? NSNull(), "foreground": active
                ]
                if let ref { body["generation"] = ref.generation }
                let _: InboxTransport.Ack? = try? await InboxTransport(uid: uid).request(body)
                guard active else { return }
                do { try await Task.sleep(for: .seconds(25)) } catch { return }
            } while !Task.isCancelled
        }
    }

    func foregroundNotification(_ id: String, recipient: String) async -> NotificationRow? {
        guard foreground, uid == recipient, Auth.auth().currentUser?.uid == recipient,
              NotificationPreferencesStore.load().enabled else { return nil }
        let life = epoch, authority = cloudAuthorityRevision
        struct Result: Decodable { let item: NotificationRow }
        guard let response: Result = try? await InboxTransport(uid: recipient).request(["action": "notice", "id": id]),
              life == epoch, authority == cloudAuthorityRevision, foreground, Auth.auth().currentUser?.uid == recipient,
              response.item.id == id, response.item.deliverable == true,
              NotificationPreferencesStore.load().allowsCloudNotification(response.item.kind) else { return nil }
        return response.item
    }

    func receiveNotification(_ id: String, recipient: String) async {
        guard let item = await foregroundNotification(id, recipient: recipient), let ref = item.ref else { return }
        let now = InboxPush.now
        recentNotifications = recentNotifications.filter { $0.value > now }
        guard recentNotifications[id] == nil else { return }
        recentNotifications[id] = now + 3_600_000
        let push = InboxPush(ref: ref, recipient: recipient, through: item.through, eventKind: item.kind,
                             eventID: id, expiresAt: now + 3_600_000, messageId: item.messageId, taskId: item.taskId)
        if canObserveSource(ref) { inlineNotice = push } else { notice = push }
    }

    func open(_ push: InboxPush) async {
        guard push.expiresAt > InboxPush.now else { return }
        await openNotification(push.eventID, recipient: push.recipient)
    }

    func openNotification(_ id: String, recipient: String? = nil) async {
        if let recipient, !initialized || uid != recipient {
            let authenticated = Auth.auth().currentUser?.uid
            if authenticated == recipient || (authenticated == nil && acceptsUnresolvedNotificationOwner) {
                pendingNotification = PendingInboxNotification(id: id, recipient: recipient)
            }
            return
        }
        routeRequest &+= 1
        let request = routeRequest
        let life = epoch, authority = cloudAuthorityRevision
        let item = await notifications.open(id, markSeen: false)
        guard life == epoch, routeRequest == request, !Task.isCancelled else { return }
        notice = nil
        guard authority == cloudAuthorityRevision, let item else { notificationUnavailable = true; return }
        if item.offerId != nil {
            if item.result == "pending" || item.result == "accepted" {
                await notifications.markOpened(item.id)
                guard life == epoch, routeRequest == request, !Task.isCancelled else { return }
                guard authority == cloudAuthorityRevision else { notificationUnavailable = true; return }
                notificationOffer = item
            } else { notificationUnavailable = true }
            return
        }
        guard let ref = item.ref else { notificationUnavailable = true; return }
        var source = row(ref)
        if source.map({ item.through <= $0.sourceCursor }) != true { source = await authorized(ref) }
        guard life == epoch, routeRequest == request, !Task.isCancelled else { return }
        guard authority == cloudAuthorityRevision, let source, source.valid, item.through <= source.sourceCursor else { notificationUnavailable = true; return }
        await notifications.markOpened(item.id)
        guard life == epoch, routeRequest == request, !Task.isCancelled else { return }
        guard authority == cloudAuthorityRevision else { notificationUnavailable = true; return }
        leaveReadContext()
        notificationPreview = InboxNotificationPreview(row: source, target: item.target, id: item.id)
        updatePresence()
        route = source
    }

    func clearNotificationOffer() { notificationOffer = nil }

    private func invalidateActiveRefresh() {
        activeRefreshRevision &+= 1
        activeRefresh?.cancel(); activeRefresh = nil
        activeRefreshDirty = false
    }

    private func refreshActive() {
        guard let ref = current, uid != nil else { return }
        if ref.kind == .assistant && local[ref.key] != nil && !allowsAssistantSync(ref.key) { return }
        guard activeRefresh == nil else { activeRefreshDirty = true; return }
        let version = activeRefreshRevision
        let remoteHost = local[ref.key] == nil && notificationPreview == nil
            ? availableRemoteRows.first(where: { $0.key == ref.key })?.remoteHostId : nil
        activeRefresh = Task { [weak self] in
            guard let self else { return }
            let row = await self.authorized(ref, activeRemoteHost: remoteHost)
            guard self.activeRefreshRevision == version, self.current == ref, !Task.isCancelled else { return }
            self.activeRefresh = nil
            if let row {
                if row.ref != ref {
                    self.leaveReadContext()
                    self.current = row.ref
                    self.updatePresence()
                }
                self.verifiedActive = row
                self.scheduleCloudExpiration()
                self.rebuild()
            }
            if self.activeRefreshDirty {
                self.activeRefreshDirty = false
                self.refreshActive()
            }
        }
    }

    func authorized(_ ref: InboxRef, activeRemoteHost: String? = nil) async -> InboxRow? {
        guard let uid, local[ref.key] == nil || allowsAssistantSync(ref.key) else { return nil }
        let life = epoch
        let authority = cloudAuthorityRevision
        do {
            var body: [String: Any] = ["action": "get", "key": ref.key]
            if activeRemoteHost == nil { body["generation"] = ref.generation }
            let response: InboxTransport.Item = try await InboxTransport(uid: uid).request(body)
            guard epoch == life, cloudAuthorityRevision == authority, response.item.valid else { return nil }
            if let activeRemoteHost {
                guard response.item.key == ref.key, response.item.ref.generation > 0,
                      response.item.remoteHostId == nil || response.item.remoteHostId == activeRemoteHost else { return nil }
            } else if response.item.ref != ref { return nil }
            verifyCloud([response.item])
            return response.item
        } catch {
            if epoch == life, cloudAuthorityRevision == authority, let failure = (error as? InboxTransportError)?.authority {
                if failure.accountUnauthorized { purgeCloud() }
                else {
                    purgeCloud(rejected: ref, failure: failure)
                    var candidate = state
                    candidate.queue.removeAll {
                        guard $0.id != inFlight, let target = InboxRef(key: $0.key, generation: $0.generation) else { return false }
                        return failure.revokes(target, rejected: ref)
                    }
                    _ = commit(candidate)
                }
            }
            return nil
        }
    }
}
