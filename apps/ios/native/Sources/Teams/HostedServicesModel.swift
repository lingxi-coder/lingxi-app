import FirebaseAuth
import Foundation
import Observation

/// Bot services on a phone (Desktop and Web: `packages/teams/HostedServices.tsx`): the services the person entered, a
/// service looked up by its link, and the open session with its Bot. A phone hosts no Bots and offers no service.
///
/// Nothing of a service can be watched: the open session is read through the API on a timer, every 2 s while the Bot
/// is answering and every 10 s otherwise, and not at all while the screen is away. Another account closes everything.
@MainActor @Observable
final class HostedServicesModel {
    private(set) var entered: [HostedServiceView] = []
    private(set) var listed = false
    /// A service looked up and not entered: its terms are shown, nothing is sent until the person agrees.
    var candidate: HostedServiceView?
    /// The service whose sessions are on screen.
    private(set) var open: HostedServiceView?
    private(set) var sessions: [HostedServiceSession] = []
    private(set) var session: String?
    private var sessionsLoaded = false
    private(set) var messages: [TeamMessage] = []
    var artifact: TeamArtifact?
    private(set) var tasks: [TeamTask] = []
    private(set) var hasOlder = false
    private(set) var loadingOlder = false
    private var verifiedSessionAt: Int64?
    /// The last refusal, as a code (`HostedService.errorKey` gives its words).
    var error = ""
    private(set) var busy = false

    @ObservationIgnored private var log = HostedServiceLog()
    @ObservationIgnored private var legacyPolling = false
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private var lifecycle = 0
    @ObservationIgnored private var authListener: NSObjectProtocol?
    @ObservationIgnored private var uid = ""
    private let auth: Auth
    private let base: URL
    private let http = URLSession(configuration: .ephemeral, delegate: TeamMessageRedirectPolicy(), delegateQueue: nil)

    init(base: URL = TeamsApiOrigin.url, auth: Auth = Auth.auth()) {
        self.base = base; self.auth = auth
    }

    var signedIn: Bool { !uid.isEmpty }
    var viewer: String { uid }

    func authorizesNotificationSource(_ ref: InboxRef) -> Bool {
        ref.kind == .service && open?.serviceId == ref.sourceId && open?.generation == ref.generation &&
            session == ref.conversationId && auth.currentUser?.uid == uid &&
            verifiedSessionAt.map { $0 + InboxCachedRow.lease > InboxPush.now } == true
    }
    /// A request of the open session is under way: the session is read quickly.
    var live: Bool { tasks.contains { !$0.terminal } }
    var draftScope: HostedServiceDraft.Scope? {
        guard sessionsLoaded, let open, let generation = open.generation, !uid.isEmpty,
              InboxStore.shared.uid == uid, InboxStore.shared.storageAvailable else { return nil }
        return .init(uid: uid, serviceId: open.serviceId, generation: generation,
                     sharedBotId: open.sharedBotId, sessionId: session)
    }

    var canType: Bool { draftScope != nil && (session == nil || verifiedSessionAt != nil) }

    func draft(_ scope: HostedServiceDraft.Scope) -> HostedServiceDraft? {
        guard scope.uid == uid, InboxStore.shared.uid == uid else { return nil }
        guard let bytes = InboxStore.shared.draft(for: scope.key, uid: uid) else {
            return HostedServiceDraft(scope: scope)
        }
        guard let saved = try? JSONDecoder().decode(HostedServiceDraft.self, from: bytes),
              saved.scope == scope else { return nil }
        return saved
    }

    func edit(_ value: String, in scope: HostedServiceDraft.Scope) {
        guard canType, draftScope == scope, var draft = draft(scope) else { return }
        draft.edit(value, tasks: tasks)
        do { InboxStore.shared.saveDraft(try encoded(draft), for: scope.key, uid: scope.uid) }
        catch { self.error = "STORAGE_FAILED" }
    }

    private func encoded(_ draft: HostedServiceDraft) throws -> Data? {
        draft.text.isEmpty && draft.pending == nil ? nil : try JSONEncoder().encode(draft)
    }

    private func persist(_ draft: HostedServiceDraft) async throws {
        try await InboxStore.shared.persistDraft(encoded(draft), for: draft.scope.key, uid: draft.scope.uid)
    }

    func discard(_ attempt: HostedServiceDraft.Pending) async {
        guard !busy, attempt.scope == draftScope, var current = draft(attempt.scope), current.pending == attempt else { return }
        current.finish(attempt)
        do { try await persist(current) } catch { fail(error) }
    }

    var approval: TeamTask? { open?.generation.flatMap { HostedServiceCommands.approval(in: tasks, uid: uid, generation: $0) } }

    /// The screen is on: the account is followed, the list is read, and the link the person followed is looked up.
    func start(link: String? = nil) {
        if authListener == nil {
            authListener = auth.addStateDidChangeListener { [weak self] _, user in
                let current = user?.uid ?? ""
                Task { @MainActor in guard let self, current != self.uid else { return }; self.reset(uid: current) }
            }
        }
        if uid != (auth.currentUser?.uid ?? "") { reset(uid: auth.currentUser?.uid ?? "") }
        Task {
            await attempt { try await self.refresh() }
            if let link { await lookup(link) }
        }
        if open != nil { watch() }
    }
    /// The screen is away: nothing is read until it is back.
    func pause() { poll?.cancel(); poll = nil }
    func stop() {
        pause()
        if let authListener { auth.removeStateDidChangeListener(authListener) }
        authListener = nil
    }
    private func reset(uid: String) {
        legacyPolling = false
        pause(); lifecycle += 1; self.uid = uid
        entered = []; listed = false; candidate = nil; closeService(); error = ""; busy = false
    }

    // MARK: The service

    func refresh() async throws {
        let list: HostedServiceList = try await call("/v1/services", try HostedServiceCommands.service("listServices"))
        entered = list.entered; listed = true
    }
    /// Looks a service up by a link or an id. Looking enters nothing.
    func lookup(_ input: String) async {
        guard let serviceId = HostedService.serviceId(from: input) else { error = "INVALID_SERVICE_LINK"; return }
        await attempt {
            switch try await self.call("/v1/services", try HostedServiceCommands.service("getService", serviceId: serviceId)) as HostedServiceLookup {
            case .mine: self.candidate = nil; self.error = "OWN_SERVICE"
            case let .service(view): if view.entered { self.candidate = nil; self.show(view) } else { self.candidate = view }
            }
        }
    }
    /// The person agreed to the terms they were shown.
    func enter() async {
        guard let candidate else { return }
        await attempt {
            let entry: HostedServiceEntry = try await self.call("/v1/services", try HostedServiceCommands.service("enterService", serviceId: candidate.serviceId, more: ["acknowledged": true]))
            var view = entry.service; view.entered = true; view.generation = entry.generation
            self.candidate = nil; self.show(view)
            try? await self.refresh()
        }
    }
    func show(_ view: HostedServiceView) {
        closeService(); open = view
        Task { await attempt { try await self.loadSessions(selectLast: true) } }
        watch()
    }
    func closeService() {
        pause(); open = nil; sessions = []; sessionsLoaded = false; session = nil; messages = []; tasks = []; log = HostedServiceLog()
        artifact = nil
        verifiedSessionAt = nil
        hasOlder = false; loadingOlder = false
    }
    func leave() async -> Bool {
        guard let open else { return false }
        return await attempt {
            let _: HostedServiceAck = try await self.call("/v1/services", try HostedServiceCommands.service("leaveService", serviceId: open.serviceId))
            self.closeService(); try? await self.refresh()
        }
    }
    func openArtifact(_ artifactId: String) async {
        guard !busy, let open, let generation = open.generation, let session,
              canOpenArtifact(artifactId) else { return }
        await attempt {
            let result: TeamArtifact = try await self.call("/v1/teams/messages", try HostedServiceCommands.task(
                serviceId: open.serviceId, generation: generation, action: "readArtifact", payload: ["artifactId": artifactId]))
            guard self.open?.serviceId == open.serviceId, self.open?.generation == generation,
                  self.session == session, self.canOpenArtifact(artifactId) else { return }
            guard result.artifactId == artifactId else { throw TeamMessageFailure(code: "INVALID_DATA") }
            self.artifact = result
        }
    }
    private func canOpenArtifact(_ artifactId: String) -> Bool {
        messages.contains { $0.artifactId == artifactId && $0.recalled != true }
    }
    func report(reason: String, text: String, withSession: Bool, reportId: String) async -> Bool {
        guard let open else { return false }
        return await attempt {
            let _: HostedServiceAck = try await self.call("/v1/services", try HostedServiceCommands.report(serviceId: open.serviceId, reportId: reportId, reason: reason, text: text,
                                                                                                         sessionId: withSession ? self.session : nil))
        }
    }

    // MARK: Sessions

    private func loadSessions(selectLast: Bool) async throws {
        guard let open, let generation = open.generation else { return }
        let found: HostedServiceSessions = try await call("/v1/teams/messages", try HostedServiceCommands.sessions(serviceId: open.serviceId, generation: generation))
        guard self.open?.serviceId == open.serviceId, self.open?.generation == generation else { return }
        sessions = found.conversations
        sessionsLoaded = true
        if selectLast, session == nil, let last = found.conversations.last {
            // Keep the provisional first session reachable after a lost creation or send receipt.
            if let scope = draftScope, let current = draft(scope), current.pending != nil || !current.text.isEmpty { return }
            select(last.id)
        }
    }
    func select(_ id: String) {
        guard id != session else { return }
        session = id; log = HostedServiceLog(); messages = []; tasks = []
        artifact = nil
        verifiedSessionAt = nil
        hasOlder = false; loadingOlder = false
        watch()
    }
    func newSession(title: String) async -> Bool {
        await attempt { _ = try await self.makeSession(title: title) }
    }
    private func makeSession(title: String) async throws -> String {
        guard let open, let generation = open.generation else { throw TeamMessageFailure(code: "SERVICE_ENTRY_REQUIRED") }
        let id = UUID().uuidString
        let _: HostedServiceAck = try await call("/v1/teams/messages", try HostedServiceCommands.newSession(serviceId: open.serviceId, generation: generation, sharedBotId: open.sharedBotId,
                                                                                                        sessionId: id, title: title, uid: uid))
        // The session exists from here on, whatever becomes of the request: a refused request is sent again into it.
        try await loadSessions(selectLast: false); select(id)
        return id
    }
    /// Persist the request before any network call. A missing receipt keeps the exact same request available.
    func send(_ submitted: HostedServiceDraft) async {
        let scope = submitted.scope
        let route = AISharingRoute(bots: [scope.sharedBotId], scope: scope.serviceId + "/" + String(scope.generation))
        guard !busy, draftScope == scope, await SafetyConsent.shared.request(route),
              !busy, draftScope == scope, var current = draft(scope), current == submitted else { return }
        await attempt {
            let pending = try current.prepare(tasks: self.tasks)
            try await self.persist(current)
            guard self.draftScope == scope else { return }
            if scope.sessionId == nil {
                let creation = try HostedServiceCommands.newSession(serviceId: scope.serviceId, generation: scope.generation,
                    sharedBotId: scope.sharedBotId, sessionId: pending.sessionId, title: HostedService.sessionTitle(pending.text),
                    uid: scope.uid, commandId: pending.creationId)
                let _: HostedServiceAck = try await self.call("/v1/teams/messages", creation, sharing: route)
                guard self.draftScope == scope else { return }
            }
            guard SafetyConsent.shared.permits(route) else { throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED") }
            let _: HostedServiceAck = try await self.call("/v1/teams/messages", pending.command(), sharing: route)
            guard var latest = self.draft(scope), latest.pending == pending else { return }
            latest.finish(pending)
            try await self.persist(latest)
            guard self.draftScope == scope else { return }
            if scope.sessionId == nil {
                if self.draft(scope)?.text.isEmpty == true { self.select(pending.sessionId) }
                try await self.loadSessions(selectLast: false)
            }
            await self.readNow()
        }
    }
    func decide(approve: Bool) async {
        guard let open, let generation = open.generation, let session, let task = approval, let wait = task.wait else { return }
        await attempt {
            var sharing: AISharingRoute?
            if approve {
                guard task.conversationId == session, task.sharedBotId == open.sharedBotId, !task.sharedBotId.isEmpty
                else { throw TeamMessageFailure(code: "WAIT_CLOSED") }
                let scope = AISharingRoute.hash([open.serviceId, String(generation), session, task.taskId, wait.waitId])
                let route = AISharingRoute(bots: [task.sharedBotId], scope: scope)
                guard await SafetyConsent.shared.request(route) else { throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED") }
                guard self.open?.serviceId == open.serviceId, self.open?.generation == generation,
                      self.session == session, self.approval?.taskId == task.taskId,
                      self.approval?.sharedBotId == task.sharedBotId, self.approval?.wait?.waitId == wait.waitId
                else { throw TeamMessageFailure(code: "WAIT_CLOSED") }
                sharing = route
            }
            let _: HostedServiceAck = try await self.call("/v1/teams/messages", try HostedServiceCommands.task(serviceId: open.serviceId, generation: generation, action: "decideWait", payload: [
                "conversationId": session, "waitId": wait.waitId, "messageId": UUID().uuidString, "changeId": UUID().uuidString, "decision": approve ? "approve" : "deny"]), sharing: sharing)
            await self.readNow()
        }
    }
    func cancel(_ taskId: String) async {
        guard let open, let generation = open.generation else { return }
        await attempt {
            do { let _: HostedServiceAck = try await self.call("/v1/teams/messages", try HostedServiceCommands.task(serviceId: open.serviceId, generation: generation, action: "cancelTask", payload: ["taskId": taskId])) }
            catch let failure as TeamMessageFailure where failure.code == "TASK_FINISHED" {}
            await self.readNow()
        }
    }

    /// Reads the open session on a timer while the screen is on.
    private func watch() {
        pause()
        guard open != nil else { return }
        let life = lifecycle
        poll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.lifecycle == life else { return }
                await self.read()
                let wait: Duration = self.live ? .seconds(2) : .seconds(10)
                do { try await Task.sleep(for: wait) } catch { return }
            }
        }
    }
    func loadOlder() async {
        guard !loadingOlder, let open, let generation = open.generation,
              let session, let before = log.next else { return }
        loadingOlder = true
        defer { if self.session == session { loadingOlder = false } }
        do {
            let page = try await history(serviceID: open.serviceId, generation: generation, session: session, before: before)
            guard self.session == session, self.open?.serviceId == open.serviceId else { return }
            try log.load(page, uid: uid, bot: open.sharedBotId)
            messages = log.messages
            hasOlder = log.next != nil
        } catch { fail(error) }
    }

    private func history(serviceID: String, generation: Int, session: String, before: Int? = nil) async throws -> HostedServiceHistory {
        var body: [String: Any] = ["action": "history", "serviceId": serviceID, "generation": generation, "conversationId": session]
        if let before { body["before"] = before }
        return try await call("/v1/teams/messages", body)
    }

    private func readNow() async { await read() }
    private func read() async {
        guard let open, let generation = open.generation else { return }
        do {
            var update: HostedSessionUpdate?
            if let session {
                var next = log
                let startingCursor = (next.initialized, next.after, next.next)
                if !next.initialized {
                    try await next.seed(history(serviceID: open.serviceId, generation: generation, session: session),
                                        uid: uid, bot: open.sharedBotId)
                } else {
                    if !legacyPolling {
                        do {
                            let payload = try HostedServiceCommands.sync(serviceId: open.serviceId, generation: generation,
                                                                         sessionId: session, after: next.after, combined: true)
                            update = try await call("/v1/teams/messages", payload)
                        } catch let failure as TeamMessageFailure where HostedSessionUpdate.unsupported(failure) {
                            legacyPolling = true
                        }
                    }
                    let page: HostedServiceSync
                    if let update {
                        guard case let .service(view) = update.service, view.serviceId == open.serviceId,
                              view.sharedBotId == open.sharedBotId else { throw TeamMessageFailure(code: "INVALID_DATA") }
                        page = update.sync
                    } else {
                        page = try await call("/v1/teams/messages", try HostedServiceCommands.sync(serviceId: open.serviceId,
                            generation: generation, sessionId: session, after: next.after))
                    }
                    _ = try next.apply(page, uid: uid, sharedBotId: open.sharedBotId)
                }
                let listed: HostedServiceTasks
                if let update {
                    listed = HostedServiceTasks(tasks: update.tasks)
                } else {
                    listed = try await call("/v1/teams/messages", try HostedServiceCommands.task(serviceId: open.serviceId,
                        generation: generation, action: "listTasks", payload: ["conversationId": session]))
                }
                guard self.open?.serviceId == open.serviceId, self.open?.generation == generation,
                      self.session == session, !Task.isCancelled, !loadingOlder,
                      (log.initialized, log.after, log.next) == startingCursor else { return }
                verifiedSessionAt = InboxPush.now
                if !log.initialized || next.after != log.after {
                    log = next
                    messages = next.messages
                    hasOlder = next.next != nil
                }
                tasks = listed.tasks.sorted { $0.createdAt < $1.createdAt }
                if let artifact, !canOpenArtifact(artifact.artifactId) { self.artifact = nil }
            }
            let lookup: HostedServiceLookup
            if let update { lookup = update.service }
            else { lookup = try await call("/v1/services", try HostedServiceCommands.service("getService", serviceId: open.serviceId)) }
            switch lookup {
            case let .service(now) where self.open?.serviceId == open.serviceId:
                guard now.entered, now.generation == nil || now.generation == generation else {
                    closeService(); return
                }
                var view = now; view.generation = view.generation ?? generation; self.open = view
            default: break
            }
        } catch {
            if verifiedSessionAt.map({ $0 + InboxCachedRow.lease <= InboxPush.now }) == true { verifiedSessionAt = nil }
            // A broken page is read again from the start next time.
            if (error as? TeamMessageFailure)?.code == "CHANGE_GAP" || (error as? TeamMessageFailure)?.code == "INVALID_DATA" { log = HostedServiceLog() }
            fail(error)
        }
    }

    // MARK: The API

    @discardableResult
    private func attempt(_ step: @escaping () async throws -> Void) async -> Bool {
        busy = true; error = ""
        defer { busy = false }
        do { try await step(); return true } catch { fail(error); return false }
    }
    private func fail(_ failure: Error) {
        let code = (failure as? TeamMessageFailure)?.code ?? (failure is DecodingError ? "INVALID_DATA" : "SERVICE_UNAVAILABLE")
        error = code
        // Out of the service: its sessions are no longer shown.
        if open != nil, HostedService.isAccessLoss(code) { closeService(); Task { try? await self.refresh() } }
    }
    private func call<T: Decodable>(_ path: String, _ body: [String: Any], sharing: AISharingRoute? = nil) async throws -> T {
        let life = lifecycle
        guard let user = auth.currentUser, user.uid == uid, !uid.isEmpty else { throw TeamMessageFailure(code: "SIGN_IN_REQUIRED") }
        let sharingEpoch = SafetyConsent.shared.revocation
        let token = try await user.getIDToken()
        guard life == lifecycle, auth.currentUser?.uid == uid else { throw TeamMessageFailure(code: "SIGN_IN_REQUIRED") }
        if let sharing, sharingEpoch != SafetyConsent.shared.revocation || !SafetyConsent.shared.permits(sharing) {
            throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED")
        }
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = "POST"; request.timeoutInterval = 20; request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization"); request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await http.data(for: request)
        // An answer for an account that is no longer signed in here is dropped.
        guard life == lifecycle, auth.currentUser?.uid == uid else { throw TeamMessageFailure(code: "SIGN_IN_REQUIRED") }
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200...299).contains(status) else {
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw TeamMessageFailure(code: (object?["error"] as? [String: Any])?["code"] as? String ?? "SERVICE_UNAVAILABLE",
                                     statusCode: (response as? HTTPURLResponse)?.statusCode)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
