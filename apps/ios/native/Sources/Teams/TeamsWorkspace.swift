import FirebaseAuth
import FirebaseFirestore
import Foundation
import Observation

enum TeamsApiOrigin {
    static let url: URL = {
        let standard = URL(string: "https://lingxios.net")!
        guard let configured = Bundle.main.object(forInfoDictionaryKey: "LingxiTeamsApiOrigin") as? String,
              let parts = URLComponents(string: configured), parts.scheme == "https", parts.host != nil,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/", let origin = parts.url else {
            precondition(Bundle.main.bundleIdentifier != "com.lingxi.code.datasetqa", "Dataset QA requires a valid Teams HTTPS origin")
            return standard
        }
        return origin
    }()

    static func endpoint(_ path: String) -> URL {
        url.appendingPathComponent(path)
    }
}

private struct TeamsList: Decodable, Sendable { let teams: [TeamSummary] }
private struct TeamCommandResult: Decodable { let teamId: String?; let code: String? }

/// A reply addressed to a waiting task must never be reinterpreted as a public conversation message.
struct TeamAnswerBinding: Codable, Equatable, Sendable {
    let uid: String
    let teamId: String
    let generation: Int
    let conversationId: String
    let channelGeneration: Int?
    let taskId: String
    let questionId: String
    let waitId: String

    func verify(_ task: TeamTask?, viewer: TeamMemberRef, team: String, conversation: String,
                admission: Int?, pending: Set<String>) throws {
        guard uid.utf8.elementsEqual(viewer.uid.utf8), teamId == team, generation == viewer.generation,
              conversationId == conversation, channelGeneration == admission,
              task?.taskId == taskId, task?.conversationId == conversation, task?.wait?.messageId == questionId,
              TeamTaskActions.answerableWait(task, viewer: viewer, pendingWaitIds: pending) == waitId
        else { throw TeamMessageFailure(code: "WAIT_CLOSED") }
    }
}

/// Unsent composer state of one account and conversation.
struct TeamComposerDraft: Codable, Equatable, Sendable {
    var text = ""
    var replyToID: String?
    var answer: TeamAnswerBinding?
    /// Bot keys chosen with `@`, in the order they were chosen.
    var targets: [String] = []
    var mentionEntities: [TeamMentionEntity]? = nil
    var formats: [TeamMessageFormat]? = nil
    var isEmpty: Bool { text.isEmpty && replyToID == nil && answer == nil && targets.isEmpty }
    var inboxPreview: String? {
        guard answer == nil else { return nil }
        let flat = JSText.trim(JSText.collapseSpaces(text))
        guard !flat.isEmpty else { return nil }
        var units = flat.utf16.prefix(160)
        if let last = units.last, (0xD800...0xDBFF).contains(last) { units = units.dropLast() }
        return String(decoding: units, as: UTF16.self)
    }
    mutating func cancelReply() {
        if answer != nil { self = TeamComposerDraft() }
        else { replyToID = nil }
    }
    static func key(uid: String, teamID: String, generation: Int, conversationID: String) -> String {
        "\(uid):\(teamID):\(generation):\(conversationID)"
    }
    /// An example fills an untouched composer; it never replaces words, a reply, or chosen targets.
    func fillingExample(_ example: String, hasFiles: Bool) -> Self {
        guard isEmpty, !hasFiles, !example.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return self }
        var result = self
        result.text = example
        return result
    }
}

/// The app-level Teams data layer (spec §6.6, D10; the port of Desktop `packages/teams/workspace.ts`):
/// started when the app root appears, stopped on sign-out or an account change, never by a page closing, so
/// the Teams tab badge works without opening the tab. Created by the app root and injected with
/// `.environment(_:)`. The no-argument initialiser has no side effects; `start()` is idempotent.
///
/// - The team list and the selected team's members and invites come from HTTP (`GET /v1/teams`,
///   `/v1/teams/{id}`) and are authoritative; SDK listeners (`users/{uid}/teams`, `teams/{id}/members`) only
///   invalidate what is shown, and a response is applied only if no newer request or invalidation
///   superseded it (the `revision` / `authority` / `lifecycle` guards).
/// The selected team has one `TeamMessagingModel` for the directory, open thread,
/// command journals, and Bot cards. The account inbox supplies unread badges.
///
/// With a `PairTeam` it is the workspace of one friend chat instead (docs/FRIENDS-CLIENTS.md D9): pinned to that
/// team, whose summary and two people come from the friend's card. It makes no `GET /v1/teams` and no team-detail
/// call, listens to no team index and no member list, watches no other team, and never persists a selection, so the
/// Teams tab's workspace never sees the pair. The owner starts and stops it.
@MainActor @Observable
final class TeamsWorkspace {
    /// Delay between a change notification and the refetch it causes.
    static let refreshDelay: Duration = .milliseconds(80)

    struct ListenerRetry {
        private var seconds = 1

        nonisolated static func allows(_ error: Error) -> Bool {
            let failure = error as NSError
            return failure.domain == FirestoreErrorDomain
                && (failure.code == FirestoreErrorCode.unavailable.rawValue || failure.code == FirestoreErrorCode.deadlineExceeded.rawValue)
        }

        mutating func reset() { seconds = 1 }

        /// Cached snapshots from a retry do not restore the watch.
        mutating func invalidation(fromCache: Bool) -> Bool? {
            if fromCache { return seconds == 1 ? true : nil }
            reset()
            return false
        }

        mutating func failed() -> (delay: Duration, invalidates: Bool) {
            let delay = seconds
            seconds = min(30, seconds * 2)
            return (.seconds(delay), delay == 1)
        }
    }

    // MARK: Observable state

    /// The signed-in account, `nil` when signed out.
    private(set) var uid: String?
    private(set) var teams: [TeamSummary] = []
    private(set) var selectedTeamID = ""
    /// Members and invites of the selected team. Hidden (nil) from an invalidation until refetched.
    private(set) var detail: TeamDetail?
    /// The team list has been fetched (again) since the last invalidation.
    private(set) var listed = false
    /// A team command (create, join, invite, role, remove, leave, delete) is in flight.
    private(set) var busy = false
    /// A messaging action (create conversation, send, recall, mark read) is in flight.
    private(set) var messageBusy = false
    /// Code of the last failed team command or refetch; translate with `TeamsErrors.key`. Empty when none.
    private(set) var error = ""
    /// Code of the last failed refetch of the team list or detail; empty after a successful one.
    private(set) var loadError = ""
    /// Code of the last failed messaging action.
    private(set) var actionError = ""
    /// The invitation link created by the last successful invite command.
    private(set) var invitationLink = ""
    /// Increments whenever the visible account / membership view is invalidated; views drop open confirmations.
    private(set) var authority = 0
    /// The selected team's messaging model.
    private(set) var messaging: TeamMessagingModel?
    /// The team `messaging` belongs to. Survives an invalidation, so the open team stays on screen.
    private(set) var messagingTeam: TeamSummary?
    /// The friendship this workspace is pinned to; `nil` for the Teams tab's workspace.
    private(set) var pair: PairTeam?
    /// Pair memberships are deliberately absent from the normal team list.
    /// The app workspace and the pinned chat share one verified card listener.
    @ObservationIgnored weak var botFriends: FriendsWorkspace?
    @ObservationIgnored private var backgroundBotPairs: [String: PersonalBotFriend] = [:]
    var botFriendPairs: [String: PersonalBotFriend] {
        guard started, let uid else { return [:] }
        guard let botFriends else { return backgroundBotPairs }
        return botFriends.uid == uid ? botFriends.botPairs : [:]
    }
    /// Collapsed list sections of the selected team.
    private(set) var collapsed: Set<TeamsSection> = []
    /// The platform notice (`teams_disclosure`) is shown once per run, under the first conversation that loads.
    private(set) var platformNoticeShown = false
    private var refreshing = 0
    private var listError = ""
    private var directories: [String: [TeamMember]] = [:]

    // MARK: Bookkeeping

    @ObservationIgnored private let preferences: TeamsPreferences
    @ObservationIgnored private let apiRoot: String
    @ObservationIgnored private let authOverride: Auth?
    @ObservationIgnored private let dbOverride: Firestore?
    @ObservationIgnored private let session = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)
    @ObservationIgnored private var started = false
    /// Bumped on start, stop and every account change; callbacks of an older one are dropped.
    @ObservationIgnored private var lifecycle = 0
    /// Bumped on start and stop only: the auth listener outlives account changes, which bump `lifecycle`.
    @ObservationIgnored private var authEpoch = 0
    /// Bumped per refetch and per invalidation; only the newest response is applied.
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var detailRevision = 0
    /// Bot documents being read for the viewer.
    @ObservationIgnored private var openingArtifacts: Set<String> = []
    @ObservationIgnored private var authListener: AuthStateDidChangeListenerHandle?
    @ObservationIgnored private var indexListener: (id: UUID, registration: ListenerRegistration)?
    @ObservationIgnored private var indexRetryTask: Task<Void, Never>?
    @ObservationIgnored private var indexRetry = ListenerRetry()
    @ObservationIgnored private var memberListener: (teamID: String, generation: Int, id: UUID, verified: Bool, registration: ListenerRegistration)?
    private(set) var confirmedInviteRevision: String?
    @ObservationIgnored private var rosterRetryTask: (teamID: String, generation: Int, task: Task<Void, Never>)?
    @ObservationIgnored private var rosterRetry = ListenerRetry()
    @ObservationIgnored private var suspendedRoster: (teamID: String, generation: Int)?
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var detailTask: Task<Void, Never>?
    @ObservationIgnored private var conversationByTeam: [String: String] = [:]
    private var drafts: [String: TeamComposerDraft] = [:]
    /// The files of unsent messages and what was last refused when files were chosen, by the same key as `drafts`. Observed:
    /// an upload moves on while its conversation is closed, and the composer shows where it stands when it is opened again.
    private var draftFiles: [String: [TeamDraftFile]] = [:]
    private var fileRefusals: [String: [TeamFileRefusal]] = [:]
    /// The uploads in progress, by upload id.
    @ObservationIgnored private var uploads: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var retryExpiry: [String: Task<Void, Never>] = [:]
    /// The team to open first when it is in the list (the persisted selection).
    @ObservationIgnored private var initialTeamID = ""

    init(preferences: TeamsPreferences = TeamsPreferences(), apiRoot: String = TeamsApiOrigin.endpoint("v1/teams").absoluteString, auth: Auth? = nil, db: Firestore? = nil) {
        self.preferences = preferences
        self.apiRoot = apiRoot
        authOverride = auth
        dbOverride = db
    }

    /// A friend chat's workspace (D9). `start()` pins it to the pair; nothing else is fetched.
    convenience init(pair: PairTeam, auth: Auth? = nil, db: Firestore? = nil) {
        self.init(auth: auth, db: db)
        self.pair = pair
    }

    private var auth: Auth { authOverride ?? Auth.auth() }
    private var db: Firestore { AccountFirestoreCache.resolve(dbOverride ?? Firestore.firestore()) }
    private var usesAccountSenders: Bool { authOverride == nil && dbOverride == nil }
    private var messagingRoot: URL { URL(string: apiRoot + "/messages")! }

    // MARK: Reading

    /// `true` until the first list has arrived for a signed-in account that has nothing on screen yet.
    var loading: Bool { uid != nil && !listed && messagingTeam == nil }
    var detailLoading: Bool { !selectedTeamID.isEmpty && detail == nil && refreshing > 0 }
    /// The selected team. Survives an invalidation while its conversations stay open.
    var team: TeamSummary? {
        if let value = teams.first(where: { $0.id == selectedTeamID }) { return value }
        if !selectedTeamID.isEmpty, messagingTeam?.id == selectedTeamID { return messagingTeam }
        return nil
    }
    /// People of the selected team, for display names; kept across an invalidation, unlike `detail`.
    var directory: [TeamMember] { detail?.members ?? directories[selectedTeamID] ?? [] }
    var unreadByTeam: [String: InboxUnread] {
        guard uid == InboxStore.shared.uid else { return [:] }
        return InboxStore.shared.unreadByTeam
    }

    var totalUnread: InboxUnread { unreadByTeam.values.reduce(InboxUnread(), +) }

    // MARK: Lifecycle

    func start() {
        guard !IsolatedSimulatorTesting.enabled || (authOverride != nil && dbOverride != nil) else { return }
        guard !started else { return }
        started = true; lifecycle += 1; authEpoch += 1
        Task { _ = try? await TeamCommandFiles.shared.prepareRetryDirectory() }
        FirebaseAccount.configure()
        AccountFirestoreCache.observe(db, self) { $0.rebindCache() }
        let current = authEpoch
        authListener = auth.addStateDidChangeListener { [weak self] _, user in
            let uid = user?.uid
            Task { @MainActor in
                guard let self, self.started, self.authEpoch == current else { return }
                self.accountChanged(uid)
            }
        }
        accountChanged(auth.currentUser?.uid)
    }

    func stop() {
        guard started else { return }
        started = false; lifecycle += 1; authEpoch += 1
        if let authListener { auth.removeStateDidChangeListener(authListener) }
        authListener = nil
        reset()
        uid = nil
    }

    private func reset() {
        revision += 1; detailRevision += 1; authority += 1
        refreshTask?.cancel(); refreshTask = nil
        indexListener?.registration.remove(); indexListener = nil
        indexRetryTask?.cancel(); indexRetryTask = nil; indexRetry.reset()
        stopRoster()
        closeMessaging()
        directories = [:]; conversationByTeam = [:]; drafts = [:]
        draftFiles = [:]; fileRefusals = [:]
        TeamFileStore.purge()
        teams = []; selectedTeamID = ""; detail = nil; listed = false; invitationLink = ""
        busy = false; messageBusy = false; error = ""; loadError = ""; listError = ""; actionError = ""; collapsed = []
        initialTeamID = ""
    }

    private func accountChanged(_ value: String?) {
        guard started else { return }
        if value != uid {
            lifecycle += 1
            reset()
            uid = value
            if let value, pair == nil { initialTeamID = preferences.selectedTeam(uid: value) ?? "" }
        }
        guard let uid else { return }
        if let pair {
            pin(pair)
            return
        }
        if usesAccountSenders { TeamAccountSenders.shared.start(uid: uid, apiRoot: messagingRoot, auth: auth, db: db) }
        watchIndex(uid)
        scheduleRefresh()
    }

    private func rebindCache() {
        guard started, pair == nil, let uid, auth.currentUser?.uid == uid else { return }
        indexListener?.registration.remove(); indexListener = nil
        indexRetryTask?.cancel(); indexRetryTask = nil
        stopRoster()
        watchIndex(uid)
        if let team = teams.first(where: { $0.id == selectedTeamID }) { watchSelectedRoster(team) }
    }

    private func watchIndex(_ uid: String) {
        guard started, self.uid == uid, auth.currentUser?.uid == uid,
              indexListener == nil, indexRetryTask == nil else { return }
        let life = lifecycle, id = UUID()
        let registration = db.collection("users").document(uid).collection("teams")
            .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                let fromCache = snapshot?.metadata.isFromCache != false
                let removed = snapshot?.documentChanges.contains { $0.type == .removed } == true
                let failed = error != nil, retryable = error.map { ListenerRetry.allows($0) } == true
                Task { @MainActor in
                    guard let self, self.started, self.lifecycle == life, self.auth.currentUser?.uid == uid,
                          self.indexListener?.id == id else { return }
                    if removed && !fromCache { AccountFirestoreCache.revoke(self.db, uid: uid) }
                    if failed {
                        let registration = self.indexListener?.registration
                        self.indexListener = nil
                        registration?.remove()
                        if !retryable {
                            self.indexRetry.reset()
                            self.changed(lifecycle: life, invalidated: true)
                            return
                        }
                        let failure = self.indexRetry.failed()
                        self.indexRetryTask = Task { [weak self] in
                            do { try await Task.sleep(for: failure.delay) } catch { return }
                            guard let self, !Task.isCancelled, self.lifecycle == life else { return }
                            self.indexRetryTask = nil
                            self.watchIndex(uid)
                        }
                        if failure.invalidates { self.changed(lifecycle: life, invalidated: true) }
                    } else if let invalidated = self.indexRetry.invalidation(fromCache: fromCache) {
                        self.changed(lifecycle: life, invalidated: invalidated)
                    }
                }
            }
        indexListener = (id, registration)
    }

    /// A listener noticed a change in membership: hide what depended on it (when the snapshot is not
    /// server-confirmed) and refetch.
    private func changed(lifecycle life: Int, invalidated: Bool) {
        guard started, life == lifecycle else { return }
        if invalidated {
            revision += 1; detailRevision += 1; authority += 1
            teams = []; detail = nil; invitationLink = ""; listed = false
        }
        scheduleRefresh()
    }

    // MARK: Team list and selection

    func scheduleRefresh() {
        guard pair == nil else { return }
        detailTask?.cancel(); detailTask = nil
        refreshTask?.cancel()
        refreshTask = Task { [weak self] in
            do { try await Task.sleep(for: Self.refreshDelay) } catch { return }
            await self?.refresh()
        }
    }

    /// Refetch the team list and the selected team's detail. The newest request wins.
    func refresh() async {
        guard started, uid != nil, pair == nil else { return }
        revision += 1
        detailTask?.cancel(); detailTask = nil
        detailRevision += 1
        let request = revision, detailRequest = detailRevision, life = lifecycle, teamID = selectedTeamID
        refreshing += 1
        defer { refreshing -= 1 }
        async let listFetch = attempt { () async throws -> TeamsList in try await self.call() }
        async let detailFetch = fetchDetail(teamID)
        let (listResult, detailResult) = await (listFetch, detailFetch)
        guard request == revision, life == lifecycle, started, !Task.isCancelled else { return }
        switch listResult {
        case let .failure(failure):
            self.listed = true
            listError = Self.code(failure); error = listError; loadError = listError
            // Only a verdict hides what is shown; a connectivity failure keeps the last list and the open conversations.
            if Self.isVerdict(error) {
                detailRevision += 1; stopRoster(); directories = [:]
                detail = nil; teams = []; invitationLink = ""
            }
        case let .success(list):
            teams = list.teams; self.listed = true
            if !listError.isEmpty, loadError == listError { error = ""; loadError = "" }
            listError = ""
            // A selection follows the list: a team that is gone (left, removed, deleted) is dropped, one that merely failed to load is kept.
            if syncSelection() { await refreshSelectedDetail() }
            else { applyDetail(detailResult, teamID: teamID, request: detailRequest) }
        }
    }

    private func fetchDetail(_ teamID: String) async -> Result<TeamDetail?, Error> {
        guard !teamID.isEmpty else { return .success(nil) }
        return await attempt { try await self.call("/" + Self.pathComponent(teamID)) as TeamDetail }
    }

    private func scheduleDetailRefresh() {
        detailTask?.cancel()
        detailTask = Task { [weak self] in
            do { try await Task.sleep(for: Self.refreshDelay) } catch { return }
            await self?.refreshSelectedDetail()
        }
    }

    private func refreshSelectedDetail() async {
        guard started, pair == nil, !selectedTeamID.isEmpty else { return }
        detailRevision += 1
        let request = detailRevision, life = lifecycle, teamID = selectedTeamID
        refreshing += 1
        defer { refreshing -= 1 }
        let result = await fetchDetail(teamID)
        guard started, life == lifecycle, !Task.isCancelled else { return }
        applyDetail(result, teamID: teamID, request: request, verifyIndex: true)
    }

    private func applyDetail(_ result: Result<TeamDetail?, Error>, teamID: String, request: Int, verifyIndex: Bool = false) {
        guard request == detailRevision, selectedTeamID == teamID else { return }
        switch result {
        case let .failure(failure):
            let code = Self.code(failure)
            error = listError.isEmpty ? code : listError; loadError = error
            if Self.isVerdict(code) {
                detail = nil; invitationLink = ""
                directories.removeValue(forKey: teamID)
            }
            if verifyIndex, ["MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP", "SIGN_IN_REQUIRED", "INVALID_SESSION"].contains(code) {
                changed(lifecycle: lifecycle, invalidated: true)
            }
        case let .success(value):
            if let value, value.team.id != teamID || value.team.generation != messagingTeam?.generation {
                detail = nil; invitationLink = ""; directories.removeValue(forKey: teamID)
                error = "STALE_MEMBERSHIP"; loadError = error
                if verifyIndex { changed(lifecycle: lifecycle, invalidated: true) }
                return
            }
            detail = value; error = listError; loadError = listError
            if let value {
                teams = teams.map { $0.id == teamID ? value.team : $0 }
                messagingTeam = value.team
                directories[teamID] = value.members
                watchSelectedRoster(value.team)
            }
        }
    }

    /// The pair is the only team: select it and open its messaging (the pair workspace's counterpart of a list refresh).
    private func pin(_ pair: PairTeam) {
        teams = [pair.team]; selectedTeamID = pair.team.id; directories[pair.team.id] = pair.members; listed = true
        if messaging == nil { openMessaging(pair.team) }
    }

    /// The friend's name or username changed (D10): the same pair, new words.
    func updatePair(_ value: PairTeam) {
        guard started, let pair, pair.team.id == value.team.id, pair.team.generation == value.team.generation else { return }
        self.pair = value
        teams = [value.team]; directories[value.team.id] = value.members
        if messagingTeam?.id == value.team.id { messagingTeam = value.team }
    }

    func selectTeam(_ id: String) {
        guard started, id != selectedTeamID, let summary = teams.first(where: { $0.id == id }) else { return }
        remember(selection: id)
        error = ""
        openMessaging(summary)
        scheduleDetailRefresh()
    }

    func confirmChannelAccess(team: TeamSummary, conversationId: String, channelGeneration: Int? = nil,
                              isCurrent: () -> Bool) async -> Bool {
        while !Task.isCancelled, isCurrent(), self.team?.id == team.id, self.team?.generation == team.generation {
            if messaging?.revoked == true { return false }
            if let model = messaging, model.directoryFromServer, !model.revoked, let uid,
               model.resolveConversation(conversationId),
               let conversation = model.listedConversations.first(where: { $0.id == conversationId }),
               conversation.participants.contains("user:" + uid) {
                let current = conversation.channelGeneration(for: uid)
                if channelGeneration == nil || current == channelGeneration { return true }
                if let channelGeneration, current > channelGeneration { return false }
            }
            do { try await Task.sleep(for: .milliseconds(125)) } catch { return false }
        }
        return false
    }

    /// Run a team command: one at a time; ignored after an invalidation; refetches afterwards. `true` when applied.
    @discardableResult
    func execute(_ input: [String: Any]) async -> Bool {
        guard started, !busy, uid != nil else { return false }
        let life = lifecycle, authorized = authority
        let action = input["action"] as? String ?? ""
        let mutationGeneration = messagingTeam?.id == input["teamId"] as? String ? messagingTeam?.generation : nil
        busy = true; error = ""
        defer { if life == lifecycle { busy = false } }
        do {
            let path = action == "updateProfile" ? "/\(Self.pathComponent(input["teamId"] as? String ?? ""))/profile" : ""
            let result: TeamCommandResult = try await call(path, body: input)
            guard life == lifecycle, started else { return false }
            if (action == "leave" || action == "delete"), let uid = self.uid {
                AccountFirestoreCache.revoke(db, uid: uid)
            }
            if (action == "leave" || action == "delete"), let team = messagingTeam,
               input["teamId"] as? String == team.id, mutationGeneration == team.generation,
               authorized == authority {
                dropSelection()
                closeMessaging()
            }
            guard authorized == authority else { await refresh(); return false }
            if action == "revokeInvite", let inviteId = input["inviteId"] as? String,
               let revokedCode = detail?.invites.first(where: { $0.id == inviteId })?.code,
               invitationLink == TeamInvitation.link(revokedCode) { invitationLink = "" }
            if let code = result.code { invitationLink = TeamInvitation.link(code) }
            if let teamID = result.teamId, action == "create" || action == "join" {
                remember(selection: teamID)
            }
            await refresh()
            return true
        } catch {
            if life == lifecycle { self.error = Self.code(error) }
            return false
        }
    }

    func clearError() { error = "" }
    func clearActionError() { actionError = "" }
    func markPlatformNoticeShown() { platformNoticeShown = true }

    private func dropSelection() {
        detailRevision += 1
        stopRoster()
        selectedTeamID = ""; detail = nil; invitationLink = ""; collapsed = []
    }

    private func remember(selection id: String) {
        if selectedTeamID != id {
            detailRevision += 1
            stopRoster()
            detail = nil; invitationLink = ""
        }
        selectedTeamID = id
        guard let uid else { return }
        preferences.setSelectedTeam(id, uid: uid)
        collapsed = preferences.collapsed(uid: uid, teamID: id)
    }

    /// Makes the messaging model follow the selected team. Returns whether a new team was chosen and still needs its detail.
    private func syncSelection() -> Bool {
        var chose = false
        if !selectedTeamID.isEmpty, !teams.contains(where: { $0.id == selectedTeamID }) {
            directories.removeValue(forKey: selectedTeamID)
            dropSelection()
        }
        if selectedTeamID.isEmpty, !teams.isEmpty {
            remember(selection: teams.first(where: { $0.id == initialTeamID })?.id ?? teams[0].id)
            chose = true
        }
        initialTeamID = ""
        if let summary = teams.first(where: { $0.id == selectedTeamID }) {
            if messagingTeam?.id != summary.id || messagingTeam?.generation != summary.generation {
                if detail?.team.generation != summary.generation {
                    detail = nil; directories.removeValue(forKey: summary.id)
                    stopRoster()
                }
                openMessaging(summary)
            } else {
                messagingTeam = summary
            }
        } else {
            closeMessaging()
        }
        return chose
    }

    private func stopRoster() {
        memberListener?.registration.remove(); memberListener = nil
        confirmedInviteRevision = nil
        rosterRetryTask?.task.cancel(); rosterRetryTask = nil; rosterRetry.reset(); suspendedRoster = nil
        detailTask?.cancel(); detailTask = nil
    }

    private func watchSelectedRoster(_ team: TeamSummary) {
        if memberListener?.teamID == team.id, memberListener?.generation == team.generation { return }
        if rosterRetryTask?.teamID == team.id, rosterRetryTask?.generation == team.generation { return }
        if suspendedRoster?.teamID == team.id, suspendedRoster?.generation == team.generation { return }
        stopRoster()
        watchRoster(team)
    }

    private func watchRoster(_ team: TeamSummary) {
        guard let uid, currentRoster(team, uid: uid) else { return }
        let life = lifecycle, leaseID = UUID()
        let registration = db.collection("teams").document(team.id).collection("signals").document("membership")
            .addSnapshotListener(includeMetadataChanges: true) { [weak self] snapshot, error in
                let fromCache = snapshot?.metadata.isFromCache != false
                let failed = error != nil, retryable = error.map { ListenerRetry.allows($0) } == true
                let stamp = (snapshot?.get("updatedAt") as? Timestamp).map { "\($0.seconds):\($0.nanoseconds)" } ?? ""
                let inviteStamp = (snapshot?.get("inviteRevision") as? Timestamp).map { "\($0.seconds):\($0.nanoseconds)" } ?? ""
                Task { @MainActor in
                    guard let self, self.lifecycle == life, self.currentRoster(team, uid: uid),
                          self.memberListener?.id == leaseID else { return }
                    if failed {
                        self.confirmedInviteRevision = nil
                        let registration = self.memberListener?.registration
                        self.memberListener = nil
                        registration?.remove()
                        if !retryable {
                            self.suspendedRoster = (team.id, team.generation)
                            self.changed(lifecycle: life, invalidated: true)
                            return
                        }
                        let failure = self.rosterRetry.failed()
                        let retry = Task { [weak self] in
                            do { try await Task.sleep(for: failure.delay) } catch { return }
                            guard let self, !Task.isCancelled, self.lifecycle == life else { return }
                            self.rosterRetryTask = nil
                            self.watchRoster(team)
                        }
                        self.rosterRetryTask = (team.id, team.generation, retry)
                        if failure.invalidates { self.changed(lifecycle: life, invalidated: true) }
                        return
                    }
                    let wasVerified = self.memberListener?.verified == true
                    self.memberListener?.verified = !fromCache
                    if fromCache {
                        self.confirmedInviteRevision = nil
                        if wasVerified { self.changed(lifecycle: life, invalidated: true) }
                    } else {
                        self.confirmedInviteRevision = inviteStamp
                        self.rosterRetry.reset()
                        if self.detail?.rosterRevision != stamp {
                            self.detailRevision += 1
                            self.scheduleDetailRefresh()
                        }
                    }
                }
            }
        memberListener = (team.id, team.generation, leaseID, false, registration)
    }

    private func currentRoster(_ team: TeamSummary, uid: String) -> Bool {
        started && self.uid == uid && auth.currentUser?.uid == uid && selectedTeamID == team.id
            && messagingTeam?.id == team.id && messagingTeam?.generation == team.generation
    }

    // MARK: Messaging of the selected team

    private func openMessaging(_ team: TeamSummary) {
        guard let uid else { return }
        closeMessaging()
        let scope = TeamCommandScope(teamId: team.id, generation: team.generation)
        let model = TeamMessagingModel(apiRoot: messagingRoot, auth: auth, db: db)
        model.start(uid: uid, scope: scope, managedOutbox: usesAccountSenders)
        if usesAccountSenders {
            let senders = TeamAccountSenders.shared
            senders.start(uid: uid, apiRoot: messagingRoot, auth: auth, db: db)
            senders.attach(model, scope: scope, apiRoot: messagingRoot, auth: auth, db: db)
        }
        model.onRevoked = { [weak self, weak model] in
            guard let self, let model, self.messaging === model else { return }
            self.cancelUnfinishedUploads()
            self.scheduleRefresh()
        }
        messaging = model; messagingTeam = team; actionError = ""
        model.onThreadDenied = { [weak self, weak model] id in
            guard let self, let model, self.messaging === model else { return }
            let key = self.draftKey(id)
            for file in self.draftFiles[key] ?? [] {
                self.removeFile(file.uploadId, from: id)
            }
            if model.selected == id { TeamFileStore.purge() }
        }
        model.resumeViewing()
    }

    private func cancelUnfinishedUploads() {
        for task in uploads.values { task.cancel() }
        uploads = [:]
        let unsent = draftFiles.values.flatMap { $0.map(\.uploadId) }
        for task in retryExpiry.values { task.cancel() }
        retryExpiry = [:]
        if let owner = messaging?.uid, !unsent.isEmpty {
            Task { await TeamCommandFiles.shared.removeDraftSources(uid: owner, ids: unsent) }
        }
        draftFiles = [:]
        fileRefusals = [:]
    }

    private func closeMessaging() {
        cancelUnfinishedUploads()
        if let model = messaging, let team = messagingTeam {
            if !model.selected.isEmpty { conversationByTeam[team.id] = model.selected }
            model.onRevoked = nil
            model.onThreadDenied = nil
            if usesAccountSenders {
                TeamAccountSenders.shared.detach(model, scope: .init(teamId: team.id, generation: team.generation))
            }
            model.stop()
        }
        messaging = nil; messagingTeam = nil
    }

    /// Opens a conversation's thread (its messages listener); an empty id closes it.
    func openConversation(_ id: String) {
        guard let model = messaging else { return }
        if model.selected != id { model.select(id) }
        if let team = messagingTeam, !id.isEmpty { conversationByTeam[team.id] = id }
    }

    /// The conversation that was open when the team was last on screen (the wide layout restores it).
    func rememberedConversation(for teamID: String) -> String? {
        conversationByTeam[teamID]
    }

    /// The banner's Reconnect: ask again, restart what stopped, and let the SDK reconnect.
    func reconnect() {
        guard started else { return }
        if pair == nil, let uid {
            indexRetryTask?.cancel(); indexRetryTask = nil; indexRetry.reset()
            watchIndex(uid)
            rosterRetryTask?.task.cancel(); rosterRetryTask = nil; rosterRetry.reset(); suspendedRoster = nil
            if let team = messagingTeam, memberListener == nil { watchRoster(team) }
        }
        scheduleRefresh()
        // A revoked model never reopens; the list says whether the team is still ours.
        if let model = messaging, model.revoked, let team = messagingTeam { openMessaging(team) } else { messaging?.reconnect() }
    }

    /// The app came back to the foreground: retry what is pending and refetch after a failure.
    func foregrounded() {
        guard started else { return }
        if pair == nil && usesAccountSenders { TeamAccountSenders.shared.refresh() }
        messaging?.refresh()
        if !error.isEmpty || !loadError.isEmpty { scheduleRefresh() }
    }

    // MARK: List sections and drafts

    func toggleSection(_ section: TeamsSection) {
        guard let uid, !selectedTeamID.isEmpty else { return }
        if collapsed.contains(section) { collapsed.remove(section) } else { collapsed.insert(section) }
        preferences.setCollapsed(collapsed, uid: uid, teamID: selectedTeamID)
    }

    func draft(for conversationID: String) -> TeamComposerDraft {
        let key = draftKey(conversationID)
        if let uid, let data = InboxStore.shared.draft(for: key, uid: uid),
           let draft = try? JSONDecoder().decode(TeamComposerDraft.self, from: data) { return draft }
        return drafts[key] ?? TeamComposerDraft()
    }

    func setDraft(_ draft: TeamComposerDraft, for conversationID: String) {
        let key = draftKey(conversationID)
        if draft.isEmpty { drafts.removeValue(forKey: key) } else { drafts[key] = draft }
        if let uid {
            InboxStore.shared.saveDraft(draft.isEmpty ? nil : try? JSONEncoder().encode(draft), for: key, uid: uid)
        }
    }

    /// What an unsent message belongs to: the account, the team as the viewer is in it now, and the conversation.
    /// Anything that started under one key (an upload, words being spoken) is dropped when the key is another.
    func draftKey(_ conversationID: String) -> String {
        TeamComposerDraft.key(uid: uid ?? "", teamID: selectedTeamID, generation: team?.generation ?? 0, conversationID: conversationID)
    }

    // MARK: Files of an unsent message

    func files(for conversationID: String) -> [TeamDraftFile] { draftFiles[draftKey(conversationID)] ?? [] }
    func refusals(for conversationID: String) -> [TeamFileRefusal] { fileRefusals[draftKey(conversationID)] ?? [] }
    func dismissRefusals(for conversationID: String) { fileRefusals.removeValue(forKey: draftKey(conversationID)) }

    /// Adds chosen files to a conversation's unsent message and starts uploading the ones it takes; the others are kept as
    /// refusals with the reason for each. An upload reports to the draft it was started for and to no other: one of another
    /// conversation, team or account never sees it.
    func addFiles(_ chosen: [TeamChosenFile], to conversationID: String) {
        guard started, let model = messaging, model.selected == conversationID else { return }
        let admission: Int?
        do { admission = try model.writingChannelGeneration(conversationID) }
        catch { actionError = Self.code(error); return }
        let key = draftKey(conversationID)
        var prepared = TeamAttachments.Preparation(draft: (draftFiles[key] ?? []).map(\.byteLength))
        for file in chosen { prepared.append(file) }
        var refused: [TeamFileRefusal] = []
        for item in prepared.files {
            let name = TeamAttachments.name(item.name)
            if let error = item.error {
                refused.append(.init(name: name, code: error, byteLength: item.sourceSize))
                continue
            }
            guard let mime = TeamAttachments.type(name: item.name, declared: item.type) else { continue }
            let file = TeamDraftFile(uploadId: UUID().uuidString, name: name, mime: mime, byteLength: item.data.count,
                                     voicePreview: mime == "audio/wav" ? item.data : nil, voiceMessage: item.voiceMessage, channelGeneration: admission)
            draftFiles[key, default: []].append(file)
            startUpload(file, data: item.data, in: key, conversationID: conversationID, model: model)
        }
        fileRefusals[key] = refused.isEmpty ? nil : refused
    }

    func retryFile(_ uploadId: String, in conversationID: String) {
        let key = draftKey(conversationID)
        guard let model = messaging, model.selected == conversationID, uploads[uploadId] == nil,
              let file = draftFiles[key]?.first(where: { $0.uploadId == uploadId && $0.retryable }) else { return }
        do {
            guard try model.writingChannelGeneration(conversationID) == file.channelGeneration else {
                throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP")
            }
        } catch {
            removeFile(uploadId, from: conversationID)
            actionError = Self.code(error)
            return
        }
        retryExpiry.removeValue(forKey: uploadId)?.cancel()
        updateFile(uploadId, in: key) { $0.state = .uploading; $0.error = nil; $0.retryable = false }
        startUpload(file, data: nil, in: key, conversationID: conversationID, model: model)
    }

    private func expireUpload(_ id: String, key: String, owner: String) {
        retryExpiry[id] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(24 * 60 * 60)) } catch { return }
            guard let self, !Task.isCancelled, self.uid == owner else { return }
            self.retryExpiry[id] = nil
            self.updateFile(id, in: key) { $0.retryable = false; $0.error = "UPLOAD_EXPIRED" }
            await TeamCommandFiles.shared.removeDraftSources(uid: owner, ids: [id])
        }
    }

    private func startUpload(_ file: TeamDraftFile, data initial: Data?, in key: String, conversationID: String, model: TeamMessagingModel) {
        let id = file.uploadId, owner = model.uid
        uploads[id] = Task { [weak self] in
            defer { self?.uploads[id] = nil }
            let files = TeamCommandFiles.shared
            do {
                let data: Data
                if let initial {
                    try await files.storeAttachmentSource(initial, uid: owner, id: id)
                    data = initial
                } else {
                    do { data = try await files.resumeAttachment(uid: owner, id: id, byteLength: file.byteLength) }
                    catch { throw TeamMessageFailure(code: "UPLOAD_EXPIRED") }
                }
                try Task.checkCancellation()
                guard self?.messaging === model, self?.uid == owner, self?.draftKey(conversationID) == key,
                      try model.writingChannelGeneration(conversationID) == file.channelGeneration else {
                    throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP")
                }
                try await model.upload(conversationId: conversationID, uploadId: id, name: file.name, mime: file.mime,
                                       data: data, channelGeneration: file.channelGeneration, voiceMessage: file.voiceMessage) { sent in
                    self?.updateFile(id, in: key) { $0.sent = sent }
                }
                try Task.checkCancellation()
                self?.updateFile(id, in: key) {
                    $0.state = .ready; $0.sent = $0.byteLength
                    if file.mime == "audio/wav" { $0.voicePreview = data }
                }
            } catch {
                let code = Self.code(error, fallback: "UPLOAD_FAILED")
                var retryable = false
                if !Task.isCancelled && !TeamAttachments.isFinal(code) {
                    retryable = await files.hasDraftSource(uid: owner, id: id)
                }
                guard !Task.isCancelled, let self, self.messaging === model, self.uid == owner,
                      self.draftKey(conversationID) == key, model.mayDisplayConversation(conversationID) else {
                    await files.removeDraftSources(uid: owner, ids: [id])
                    return
                }
                if retryable { self.expireUpload(id, key: key, owner: owner) }
                else { await files.removeDraftSources(uid: owner, ids: [id]) }
                self.updateFile(id, in: key) {
                    $0.state = .failed
                    $0.error = code
                    $0.retryable = retryable
                    $0.voicePreview = nil
                }
            }
        }
    }

    private func updateFile(_ uploadId: String, in key: String, _ change: (inout TeamDraftFile) -> Void) {
        guard let index = draftFiles[key]?.firstIndex(where: { $0.uploadId == uploadId }) else { return }
        change(&draftFiles[key]![index])
    }

    /// Takes a file out of an unsent message and gives its upload up.
    func removeFile(_ uploadId: String, from conversationID: String) {
        let key = draftKey(conversationID)
        guard let index = draftFiles[key]?.firstIndex(where: { $0.uploadId == uploadId }) else { return }
        draftFiles[key]?.remove(at: index)
        if draftFiles[key]?.isEmpty == true { draftFiles.removeValue(forKey: key) }
        retryExpiry.removeValue(forKey: uploadId)?.cancel()
        let running = uploads.removeValue(forKey: uploadId)
        running?.cancel()
        if let model = messaging {
            let owner = model.uid
            Task {
                _ = await running?.value
                await TeamCommandFiles.shared.removeDraftSources(uid: owner, ids: [uploadId])
                await model.cancelUpload(uploadId)
            }
        }
    }

    /// The files a message was sent with leave the draft; they are the message's now.
    func filesSent(_ uploadIds: [String], in conversationID: String) {
        let key = draftKey(conversationID)
        draftFiles[key]?.removeAll { uploadIds.contains($0.uploadId) }
        if draftFiles[key]?.isEmpty == true { draftFiles.removeValue(forKey: key) }
    }

    func recoverFiles(for intent: TeamMessageIntent, ifCurrent: () -> Bool) async throws {
        let id = intent.conversationId
        guard let uid, let model = messaging, model.selected == id else { throw CancellationError() }
        let admission = try model.writingChannelGeneration(id)
        let key = draftKey(id)
        let sources = intent.recoveryFiles ?? []
        guard sources.count == (intent.attachments ?? []).count else { throw TeamMessageFailure(code: "ATTACHMENT_REQUIRED") }
        var recovered: [TeamDraftFile] = []
        do {
            for source in sources {
                let data = try await TeamCommandFiles.shared.attachmentSource(uid: uid, id: source.uploadId)
                let file = TeamDraftFile(uploadId: UUID().uuidString, name: source.name, mime: source.mime,
                                         byteLength: data.count, voicePreview: source.mime == "audio/wav" ? data : nil,
                                         voiceMessage: source.mime == "audio/wav" && source.voiceMessage == true,
                                         channelGeneration: admission)
                recovered.append(file)
                try await TeamCommandFiles.shared.storeAttachmentSource(data, uid: uid, id: file.uploadId)
            }
            guard self.uid == uid, messaging === model, model.selected == id, key == draftKey(id),
                  try model.writingChannelGeneration(id) == admission, ifCurrent() else { throw CancellationError() }
        } catch {
            await TeamCommandFiles.shared.removeDraftSources(uid: uid, ids: recovered.map(\.uploadId))
            throw error
        }
        for file in recovered {
            draftFiles[key, default: []].append(file)
            startUpload(file, data: nil, in: key, conversationID: id, model: model)
        }
    }

    // MARK: Messaging actions

    /// Runs a messaging action with the screen's lock: one at a time, a failure is kept as `actionError`.
    /// A second call while one runs does nothing and returns `false`.
    @discardableResult
    func run(_ action: @MainActor () async throws -> Void) async -> Bool {
        guard started, !messageBusy else { return false }
        let life = lifecycle
        messageBusy = true; actionError = ""
        defer { if life == lifecycle { messageBusy = false } }
        do {
            try await action()
            return true
        } catch {
            if life == lifecycle { actionError = Self.code(error, fallback: "UNKNOWN") }
            return false
        }
    }

    /// Opens a Bot document in the viewer. Takes no lock (a read), but reads one document once at a time: a repeated tap waits
    /// for the first read. A failure is kept as `actionError` only while the same team is open.
    func openArtifact(_ artifactId: String) async {
        guard started, let model = messaging, !openingArtifacts.contains(artifactId) else { return }
        let life = lifecycle
        openingArtifacts.insert(artifactId)
        defer { openingArtifacts.remove(artifactId) }
        actionError = ""
        do { try await model.openArtifact(artifactId) } catch {
            if life == lifecycle, messaging === model { actionError = Self.code(error, fallback: "UNKNOWN") }
        }
    }

    /// Creates a dm, group or channel with people and Bots and returns its id; the model selects it. Every Bot
    /// must be usable now (`BOT_USE_REQUIRED`).
    func createConversation(kind: String, title: String, parties: [String], botParties: [String] = []) async -> String? {
        var id: String?
        let done = await run {
            guard let model = self.messaging else { throw TeamMessageFailure(code: "INVALID_SESSION") }
            if botParties.contains(where: { key in !model.bots.contains { $0.sharedBotId == key && $0.selectable } }) { throw TeamMessageFailure(code: "BOT_USE_REQUIRED") }
            id = try await model.create(kind: kind, title: JSText.trim(title), uids: parties, sharedBotIds: botParties)
        }
        return done ? id : nil
    }

    /// Opens the viewer's Bot DM with a Bot, creating it when `fresh` or when there is none. Returns the
    /// conversation to show. Throws nothing: a Bot that is not usable fails with `BOT_USE_REQUIRED` in `actionError`.
    func openBotDM(_ bot: TeamBotCard, fresh: Bool = false, example: String? = nil) async -> String? {
        guard let model = messaging, let uid else { return nil }
        let life = lifecycle, scope = draftKey("")
        var opened: String?
        let done = await run {
            guard self.messaging === model, self.uid == uid,
                  let current = model.bots.first(where: { $0.sharedBotId == bot.sharedBotId }), current.selectable else {
                throw TeamMessageFailure(code: "BOT_USE_REQUIRED")
            }
            if !fresh {
                // A DM may be on a later ID page. Never infer that it is absent from a partial list.
                let deadline = ContinuousClock.now + .seconds(20)
                while true {
                    guard self.messaging === model, self.uid == uid, !model.revoked, !Task.isCancelled else { throw CancellationError() }
                    if let existing = TeamsListLogic.findBotDm(model.listedConversations, uid: uid, sharedBotId: current.sharedBotId, bots: model.bots) {
                        opened = existing.id
                        return
                    }
                    if model.completeDirectory { break }
                    guard model.directoryFromServer, model.error.isEmpty, ContinuousClock.now < deadline else {
                        throw TeamMessageFailure(code: "SERVICE_UNAVAILABLE")
                    }
                    model.loadMoreConversations()
                    try await Task.sleep(for: .milliseconds(100))
                }
            }
            let id = UUID().uuidString
            try await model.create(kind: "bot_dm", title: current.name, uids: [], sharedBotIds: [current.sharedBotId], id: id)
            opened = id
        }
        // A delayed create must never navigate or seed the next account/team's composer.
        guard done, started, lifecycle == life, self.uid == uid, messaging === model,
              draftKey("") == scope, let opened else { return nil }
        if let example, model.bots.first(where: { $0.sharedBotId == bot.sharedBotId })?.memberExamples.contains(example) == true {
            setDraft(draft(for: opened).fillingExample(example, hasFiles: !files(for: opened).isEmpty), for: opened)
        }
        return opened
    }

    @discardableResult
    func markRead(_ conversationID: String) async -> Bool {
        guard let model = messaging, let conversation = model.cache?.conversations.first(where: { $0.id == conversationID }),
              let row = model.inboxRow(for: conversation) else { return false }
        InboxStore.shared.markRead(row, through: conversation.lastSeq)
        return true
    }

    // MARK: HTTP

    private func attempt<T>(_ operation: @MainActor () async throws -> T) async -> Result<T, Error> {
        do { return .success(try await operation()) } catch { return .failure(error) }
    }

    func currentDutyMember(in team: TeamSummary, member: TeamMember) async throws -> TeamMember {
        let detail: TeamDetail = try await call("/" + Self.pathComponent(team.id))
        guard detail.team.id == team.id, detail.team.generation == team.generation, detail.team.role == "owner",
              let current = detail.members.first(where: { $0.uidBytes == member.uidBytes }),
              current.generation == member.generation, current.role != "owner" else { throw TeamMessageFailure(code: "STALE_MEMBERSHIP") }
        return current
    }

    func olderInvites(for team: TeamSummary, after cursor: String) async throws -> TeamInvitePage {
        try await call(body: ["action": "listInvites", "teamId": team.id, "afterInviteId": cursor])
    }

    func channel(team: TeamSummary, op: String, fields: [String: Any] = [:]) async throws -> ChannelSettingsResult {
        let request = fields.merging(["op": op]) { _, value in value }
        return try await call("/messages", body: ["action": "channelSettings", "teamId": team.id,
                                                 "generation": team.generation, "request": request])
    }

    /// Cold background launches only need a server-confirmed membership list.
    /// Do not select a conversation, start listeners, or drain the chat outbox.
    static func personalBotBackgroundWorkspace(owner: ConnectOwner) async throws -> TeamsWorkspace {
        let workspace = TeamsWorkspace()
        guard let uid = owner.uid, !uid.isEmpty, !IsolatedSimulatorTesting.enabled else { throw CancellationError() }
        workspace.uid = uid
        workspace.started = true
        let list: TeamsList = try await workspace.call {
            try Task.checkCancellation()
            guard FirebaseAccount.shared.connectOwner == owner, SafetyConsent.shared.termsAccepted else {
                throw CancellationError()
            }
        }
        workspace.teams = list.teams
        workspace.listed = true
        // Read only the explicitly enabled pairs, without opening a chat,
        // draining an outbox or treating cached cards as host authority.
        let pairs = Array(try PersonalBotTeamBindings.backgroundPairIDs(uid: uid))
        for start in stride(from: 0, to: pairs.count, by: 30) {
            try Task.checkCancellation()
            guard FirebaseAccount.shared.connectOwner == owner, SafetyConsent.shared.termsAccepted else {
                throw CancellationError()
            }
            let ids = Array(pairs[start..<min(start + 30, pairs.count)])
            let query = workspace.db.collection("users").document(uid).collection("friends").whereField("teamId", in: ids)
            guard let snapshot = try? await query.getDocuments(source: .server),
                  !snapshot.metadata.isFromCache, !snapshot.metadata.hasPendingWrites else { continue }
            let cards = snapshot.documents.compactMap {
                FriendCard.parse(uid: $0.documentID, data: $0.data(), millis: TeamMessagingModel.milliseconds)
            }
            workspace.backgroundBotPairs.merge(FriendsLogic.botPairs(for: cards, owner: uid)) { first, _ in first }
        }
        try Task.checkCancellation()
        guard FirebaseAccount.shared.connectOwner == owner, SafetyConsent.shared.termsAccepted else { throw CancellationError() }
        return workspace
    }

    /// Publishing a Bot does not switch the selected Team or reuse a chat's outbox.
    /// Check the captured membership again after fetching the bearer token.
    func personalBotCommand<T: Decodable>(uid: String, teamID: String, generation: Int, action: String,
                                           payload: [String: Any], commandID: String = UUID().uuidString,
                                           beforeSend: () throws -> Void = {}) async throws -> T {
        if teamID.hasPrefix("f_"), action == "deleteSharedBot" { throw TeamMessageFailure(code: "PAIR_TEAM") }
        let life = lifecycle
        var body: [String: Any] = ["teamId": teamID, "generation": generation, "action": action]
        if action == "history" {
            body["conversationId"] = payload["conversationId"]
            body["before"] = payload["before"]
        } else {
            body["schemaVersion"] = 1
            body["commandId"] = commandID
            body["payload"] = payload
        }
        return try await call("/messages", body: body) {
            try self.requireBotMembership(uid: uid, teamID: teamID, generation: generation, life: life)
            try beforeSend()
        }
    }

    func personalBotRoster(uid: String, team: TeamSummary) async throws -> [TeamMember] {
        let life = lifecycle
        let detail: TeamDetail = try await call("/" + Self.pathComponent(team.id)) {
            try self.requireBotMembership(uid: uid, teamID: team.id, generation: team.generation, life: life)
        }
        guard detail.team.id == team.id, detail.team.generation == team.generation else {
            throw TeamMessageFailure(code: "STALE_MEMBERSHIP")
        }
        if team.id.hasPrefix("f_") {
            let roster = Set(detail.members.map { TeamMemberRef(uid: $0.uid, generation: $0.generation) })
            guard detail.team.kind == "pair", detail.team.memberCount == 2, detail.members.count == 2,
                  botFriendPairs[team.id]?.matches(owner: uid, roster: roster) == true else {
                throw TeamMessageFailure(code: "STALE_MEMBERSHIP")
            }
        }
        return detail.members
    }

    func hasBotMembership(uid: String, teamID: String, generation: Int) -> Bool {
        guard started, self.uid == uid else { return false }
        if teamID.hasPrefix("f_") {
            guard let friend = botFriendPairs[teamID], friend.generation == generation else { return false }
            if let pair {
                return pair.team.id == teamID && pair.team.generation == generation && pair.friendUID == friend.uid &&
                    messaging?.revoked != true && !FriendsLogic.chatEnded(actionError)
            }
            return true
        }
        return pair == nil && teams.contains { $0.id == teamID && $0.generation == generation }
    }

    private func requireBotMembership(uid: String, teamID: String, generation: Int, life: Int) throws {
        try Task.checkCancellation()
        guard life == lifecycle, hasBotMembership(uid: uid, teamID: teamID, generation: generation) else {
            throw TeamMessageFailure(code: "STALE_MEMBERSHIP")
        }
    }

    private func call<T: Decodable>(_ path: String = "", body: [String: Any]? = nil,
                                     verify: () throws -> Void = {}) async throws -> T {
        guard let uid, let user = auth.currentUser, user.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        try verify()
        let token = try await user.getIDToken()
        guard auth.currentUser?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        try verify()
        guard let url = URL(string: apiRoot + path) else { throw TeamMessageFailure(code: "INVALID_INPUT") }
        var request = URLRequest(url: url)
        request.timeoutInterval = 20
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await session.data(for: request)
        guard auth.currentUser?.uid == uid else { throw TeamMessageFailure(code: "INVALID_SESSION") }
        try verify()
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw TeamMessageFailure(response: response as? HTTPURLResponse, data: data)
        }
        if let bytes = data as? T { return bytes }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private static func pathComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? value
    }

    /// The failure code of an error: a server verdict, or `fallback` for anything else (connectivity).
    private static func code(_ error: Error, fallback: String = "SERVICE_UNAVAILABLE") -> String {
        (error as? TeamMessageFailure)?.code ?? fallback
    }

    /// A server verdict (an explicit error code) rather than a connectivity failure.
    private static func isVerdict(_ code: String) -> Bool {
        code != "SERVICE_UNAVAILABLE" && code.range(of: "^[A-Z][A-Z_]{2,59}$", options: .regularExpression) != nil
    }
}
