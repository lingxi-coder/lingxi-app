import Foundation

/// Only fields needed by the published text-only worker are decoded. No device paths,
/// attachment contents, tool definitions or model choices come from a Team message.
enum MobileTeamBotWork {
    enum Failure: Error { case invalidTask, unsupportedInput, invalidResult }
    struct Request: Codable {
        struct Parent: Codable, Equatable { let parentBotId: String }
        struct Resume: Codable { let waitId: String; let delegation, refusal, target: String? }
        struct Waiting: Codable { let kind, waitId: String }
        let taskId, sharedBotId, conversationId, state: String
        let requester: TeamMemberRef
        let messageId: String?
        let messageSeq: Int?
        let epoch, deadline: Int
        let optional: Bool?
        let cancelRequestedAt: Int?
        let delegation: Parent?
        var activeSpentMs: Int?
        var resume: Resume?
        var wait: Waiting?
        var eligible: Bool {
            state == "queued" && epoch == 0 && resume == nil && optional != true && cancelRequestedAt == nil &&
                messageId?.isEmpty == false && (messageSeq ?? 0) > 0 && (messageSeq ?? 0) < Int.max
        }
        /// The backend grants five minutes of active time. Waiting consumes
        /// none. A heartbeat timestamp can lag by the network round trip.
        var startedAt: Int { deadline - 300_000 + min(300_000, max(0, activeSpentMs ?? 0)) }
    }

    struct Input: Decodable, Equatable {
        let grantId, resourceId, kind, digest: String
        let revision: Int
    }
    struct Deployment: Decodable, Equatable {
        struct Features: Decodable, Equatable { let durableWait: Bool }
        let deploymentId, hostId, hostSession, sharedBotId, instanceId, definitionDigest: String
        let accountEpoch, revision: Int
        let owner: TeamMemberRef
        let enabled: Bool
        var capabilities: Features?
    }
    struct Offer: Codable, Equatable {
        let sharedBotId, name: String
        let description: String?
        /// Derived locally from the publication, never trusted from a directory row.
        var canWait: Bool?
    }
    struct Context: Decodable {
        let task: Request
        let messageId: String
        let messageSeq: Int
        let deployment: Deployment
        let inputs: [Input]
        let sourceLastChangeSeq: Int?
        let sessionPartition, conversationKind: String?
        let delegates: [Offer]?
        var wait: MobileTeamBotWait.Result?

        /// A prepared task is never authority to run it. Recheck the entire binding
        /// and source identity in the start grant and each live validation.
        func verify(_ queued: Request, expected: Deployment, grant: Input,
                    running: Bool, partition: String?, now: Int, epoch: Int? = nil) throws {
            var live = deployment
            live.capabilities = nil
            guard queued.eligible, live == expected, inputs == [grant], grant.kind == "persona",
                  task.taskId == queued.taskId, task.conversationId == queued.conversationId,
                  task.sharedBotId == expected.sharedBotId, task.sharedBotId == queued.sharedBotId,
                  task.requester == queued.requester, task.delegation == queued.delegation,
                  task.optional != true, task.cancelRequestedAt == nil, task.deadline > now,
                  task.epoch == (epoch ?? (running ? 1 : 0)), task.state == (running ? "running" : "queued"),
                  messageId == queued.messageId, messageSeq == queued.messageSeq,
                  (!running && epoch == nil) || sessionPartition == partition else { throw Failure.invalidTask }
        }

        func offers(allowed: [String], durableWait: Bool = false) -> [Offer] {
            let ids = Set(allowed)
            return (delegates ?? []).filter {
                ids.contains($0.sharedBotId) && $0.sharedBotId != task.sharedBotId &&
                    !$0.name.isEmpty && $0.name.utf16.count <= 128 && ($0.description?.utf8.count ?? 0) <= 300
            }.map { row in
                var local = row
                local.canWait = durableWait && deployment.capabilities?.durableWait == true ? true : nil
                return local
            }
        }
    }

    struct History: Decodable {
        struct Message: Decodable {
            struct Author: Decodable { let kind: String; let uid, sharedBotId: String? }
            struct Attachment: Decodable { let revoked: Bool? }
            let id, text: String
            let seq, changeSeq: Int
            let author: Author
            let recalled, restrictedReply: Bool?
            let attachments: [Attachment]?
            let taskIds: [String]?
            var hasFiles: Bool { attachments?.contains { $0.revoked != true } ?? false }
        }
        let messages: [Message]
        let lastSeq, lastChangeSeq: Int

        /// history(before: seq + 1) is an authenticated server snapshot. In a
        /// group or a delegation, do not forward unrelated members' history.
        func prompt(for source: Context) throws -> Prompt {
            guard let watermark = source.sourceLastChangeSeq, watermark > 0,
                  lastChangeSeq >= watermark, lastSeq >= source.messageSeq,
                  let current = messages.last, current.id == source.messageId,
                  current.seq == source.messageSeq, current.changeSeq <= watermark, current.changeSeq > 0,
                  current.taskIds?.contains(source.task.taskId) == true,
                  current.recalled != true, current.restrictedReply != true else { throw Failure.invalidTask }
            let author = current.author
            let requester = source.task.requester.uid
            if let parent = source.task.delegation {
                guard author.kind == "shared_bot", author.sharedBotId == parent.parentBotId,
                      parent.parentBotId != source.task.sharedBotId else { throw Failure.invalidTask }
            } else {
                guard author.kind == "user", author.uid == requester else { throw Failure.invalidTask }
            }
            guard !current.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  current.text.utf8.count <= 8192, !current.text.utf8.contains(0) else { throw Failure.unsupportedInput }
            var context: [Prompt.Line] = []
            if source.conversationKind == "bot_dm", source.task.delegation == nil {
                var remaining = 16 * 1024
                for row in messages.dropLast().reversed().prefix(10) {
                    guard row.seq == current.seq - context.count - 1, row.seq > 0,
                          row.changeSeq > 0, row.changeSeq <= watermark, row.recalled != true,
                          row.restrictedReply != true, !row.hasFiles,
                          !row.text.isEmpty, row.text.utf8.count <= remaining, !row.text.utf8.contains(0),
                          (row.author.kind == "user" && row.author.uid == requester) ||
                            (row.author.kind == "shared_bot" && row.author.sharedBotId == source.task.sharedBotId)
                    else { break }
                    context.append(.init(author: row.author.kind, text: row.text))
                    remaining -= row.text.utf8.count
                }
            }
            return Prompt(context: context.reversed(), request: current.text)
        }
    }

    struct Prompt: Encodable {
        struct Line: Encodable { let author, text: String }
        struct Delegation: Encodable {
            let target: String
            let sent: Bool
            var outcome: String?
            var text: String?
        }
        let context: [Line]
        let request: String
        var delegation: Delegation?
    }

    enum Answer: Equatable {
        case text(String)
        case delegate(target: String, request: String)
        case wait(target: String, request: String)

        init(_ json: String, offers: [Offer]) throws {
            // The hosted FFI accepts 128 KiB of text. A JSON escape may take
            // up to six bytes per byte of input, before the envelope.
            guard json.utf8.count <= 6 * 128 * 1024 + 1024,
                  let root = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
                  root.count == 1 else { throw Failure.invalidResult }
            if let text = root["text"] as? String,
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               text.utf8.count <= 128 * 1024, !text.utf8.contains(0) {
                self = .text(Self.replyText(text))
            } else if let call = root["delegate"] as? [String: Any],
                      Set(call.keys).isSubset(of: ["target", "request", "expectReply"]),
                      let target = call["target"] as? String, offers.contains(where: { $0.sharedBotId == target }),
                      let request = call["request"] as? String, request.utf8.count <= 2000,
                      !request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !request.utf8.contains(0) {
                if let expect = call["expectReply"] {
                    guard let value = expect as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID()
                    else { throw Failure.invalidResult }
                    if value.boolValue {
                        guard offers.contains(where: { $0.sharedBotId == target && $0.canWait == true })
                        else { throw Failure.invalidResult }
                        self = .wait(target: target, request: request)
                        return
                    }
                }
                self = .delegate(target: target, request: request)
            } else { throw Failure.invalidResult }
        }

        private static func replyText(_ text: String) -> String {
            guard text.utf8.count > 8192 else { return text }
            let marker = "…"
            var end = text.utf8.index(text.utf8.startIndex, offsetBy: 8192 - marker.utf8.count)
            while text.utf8[end] & 0xc0 == 0x80 { end = text.utf8.index(before: end) }
            return String(decoding: text.utf8[..<end], as: UTF8.self) + marker
        }
    }
}

#if canImport(UIKit)
import CryptoKit

extension MobileTeamBotWait.Store {
    init(for binding: PersonalBotTeamBinding) throws {
        var authority = binding
        // Changing the foreground lease or opting in to background execution
        // does not transfer a checkpoint to another published role.
        authority.accountEpoch = 0
        authority.backgroundEnabled = nil
        try self.init(authority: MobileTeamBotWait.hash(authority))
    }

    @MainActor static func discard(for binding: PersonalBotTeamBinding) {
        guard let store = try? Self(for: binding),
              let records = try? store.load() else { return }
        for record in records { try? store.remove(record) }
    }
}

/// The scene owns this loop. A machine-wide phase fences a delayed sleep
/// heartbeat from a newer foreground session, even with multiple deployments.
@MainActor
final class MobileTeamBotHost {
    typealias Inference = @MainActor (String, String, String, String) async throws -> String
    static let shared = MobileTeamBotHost()
    private var phase = 0
    private var sequence = 0
    private init() {}

    fileprivate func order(session: String, phase: Int) -> [String: Any] {
        sequence += 1
        return ["session": session, "phase": phase, "sequence": sequence]
    }

    private var workers: [String: MobileTeamBotWorker] = [:]
    private var backgroundOnly = false

    func stop() {
        phase += 1
        for worker in workers.values {
            worker.stop()
            worker.withdraw(phase: phase)
        }
        workers.removeAll()
        backgroundOnly = false
    }

    /// Keep an in-flight turn only for deployments that explicitly opted in.
    /// A ready:false heartbeat takes the *whole host* offline, so withdraw
    /// collectively on stop rather than invalidating still-active siblings.
    func limitToBackground() -> Bool {
        backgroundOnly = true
        let allowed = workers.filter { $0.value.binding.hostsInBackground }
        guard !allowed.isEmpty else { return false }
        for (id, worker) in workers where allowed[id] == nil { worker.stop() }
        workers = allowed
        return true
    }

    func resumeForeground() { backgroundOnly = false }

    func backgroundGrantChanged(from previous: PersonalBotTeamBinding, to next: PersonalBotTeamBinding) {
        var candidate = previous
        candidate.backgroundEnabled = next.backgroundEnabled
        guard candidate == next, let worker = workers[previous.deploymentID], worker.binding == previous else { return }
        worker.setBackgroundEnabled(next.backgroundEnabled)
        if backgroundOnly && !next.hostsInBackground {
            workers.removeValue(forKey: next.deploymentID)?.stop()
            if workers.isEmpty { worker.withdraw(phase: phase) }
        }
    }

    func run(projects: ProjectStore, teams: TeamsWorkspace, owner: ConnectOwner,
             available: @escaping @MainActor (String) -> Bool, infer: @escaping Inference) async {
        guard let uid = owner.uid, !uid.isEmpty, !Task.isCancelled else { return }
        phase += 1
        let current = phase
        defer { if phase == current { stop() } }
        while !Task.isCancelled, current == phase, owner == FirebaseAccount.shared.connectOwner {
            let active = teams.uid == uid ? PersonalBotTeamBindings.active(
                uid: uid, projects: projects.projects, teams: teams.teams
            ).filter { !backgroundOnly || $0.hostsInBackground } : []
            for (id, worker) in workers where !active.contains(worker.binding) {
                workers.removeValue(forKey: id)?.stop()
                if active.isEmpty { worker.withdraw(phase: current) }
            }
            for binding in active where workers[binding.deploymentID] == nil {
                guard let session = try? PersonalBotTeamBindings.hostSession(uid: uid) else { continue }
                let worker = MobileTeamBotWorker(
                    binding: binding, projects: projects, teams: teams, session: session, phase: current,
                    current: { [weak self] in
                        guard let self, self.phase == current, owner == FirebaseAccount.shared.connectOwner else { return false }
                        return !self.backgroundOnly || self.workers[binding.deploymentID]?.binding.hostsInBackground == true
                    }, available: available, infer: infer
                )
                workers[binding.deploymentID] = worker
                worker.start()
            }
            try? await Task.sleep(for: .seconds(2))
        }
    }

    #if canImport(harness_runtimeFFI)
    /// A processing wake gets a bounded pass over authorized deployments.
    /// It never starts a foreground polling loop or a second copy of a worker.
    func runOnce(projects: ProjectStore, teams: TeamsWorkspace, owner: ConnectOwner,
                 engine: MobileTeamBotBackgroundEngine) async throws {
        guard let uid = owner.uid, !uid.isEmpty, workers.isEmpty, teams.uid == uid else { throw CancellationError() }
        let bindings = PersonalBotTeamBindings.active(uid: uid, projects: projects.projects, teams: teams.teams)
            .filter(\.hostsInBackground)
        guard !bindings.isEmpty else { return }
        let session = try PersonalBotTeamBindings.hostSession(uid: uid)
        phase += 1
        let current = phase
        defer { if phase == current { stop() } }
        for binding in bindings {
            try Task.checkCancellation()
            guard current == phase, owner == FirebaseAccount.shared.connectOwner else { throw CancellationError() }
            guard PersonalBotTeamBindings.authorized(binding, projects: projects.projects, teams: teams.teams) else { continue }
            do {
                try await engine.prepare(model: binding.model)
                try Task.checkCancellation()
                guard current == phase, owner == FirebaseAccount.shared.connectOwner else { throw CancellationError() }
                let worker = MobileTeamBotWorker(
                    binding: binding, projects: projects, teams: teams, session: session, phase: current,
                    current: { [weak self] in
                        self?.phase == current && owner == FirebaseAccount.shared.connectOwner &&
                            self?.workers[binding.deploymentID]?.binding.hostsInBackground == true
                    },
                    available: engine.available, infer: engine.infer
                )
                workers[binding.deploymentID] = worker
                try await worker.runOnce()
            } catch {
                // An offline provider or revoked deployment must not starve
                // unrelated team publications. Never retry a dispatched turn.
                try Task.checkCancellation()
            }
        }
    }
    #endif
}

@MainActor
private final class MobileTeamBotWorker {
    typealias Work = MobileTeamBotWork
    typealias Ticket = MobileTeamBotWait
    typealias Body = [String: Any]
    private(set) var binding: PersonalBotTeamBinding
    private let projects: ProjectStore
    private let teams: TeamsWorkspace
    private let session: String
    private let phase: Int
    private let current: () -> Bool
    private let available: @MainActor (String) -> Bool
    private let infer: MobileTeamBotHost.Inference
    private var task: Task<Void, Never>?
    private var activated = false
    private var reported = false
    private var lastBeat: TimeInterval?
    private var serverOffset = 0
    private var cursor: String?
    private var waitDirectory: Ticket.Store?
    private var activeDispatch: Ticket?
    private var nextInspection: [String: Int] = [:]

    init(binding: PersonalBotTeamBinding, projects: ProjectStore, teams: TeamsWorkspace,
         session: String, phase: Int, current: @escaping () -> Bool, available: @escaping @MainActor (String) -> Bool,
         infer: @escaping MobileTeamBotHost.Inference) {
        self.binding = binding
        self.projects = projects
        self.teams = teams
        self.session = session
        self.phase = phase
        self.current = current
        self.available = available
        self.infer = infer
    }

    private var uptime: TimeInterval { ProcessInfo.processInfo.systemUptime }
    private var now: Int { Int(uptime * 1000) + serverOffset }
    private var fields: Body {
        ["deploymentId": binding.deploymentID, "hostId": binding.hostID, "accountEpoch": binding.accountEpoch]
    }
    private func check() throws {
        try Task.checkCancellation()
        guard current(), teams.uid == binding.uid,
              PersonalBotTeamBindings.authorized(binding, projects: projects.projects, teams: teams.teams)
        else { throw CancellationError() }
    }

    private func command<T: Decodable>(_ action: String, _ body: Body, id: String = UUID().uuidString) async throws -> T {
        try check()
        return try await teams.personalBotCommand(uid: binding.uid, teamID: binding.teamID, generation: binding.generation,
                                                  action: action, payload: body, commandID: id, beforeSend: check)
    }

    func start() {
        task = Task {
            while !Task.isCancelled {
                do {
                    try await runOnce()
                } catch {
                    // Transient failures retry discovery, never the model dispatch.
                    cursor = nil
                }
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    func runOnce() async throws {
        try check()
        // A short session switch should not consume a task with no provider.
        guard available(binding.model) else { return }
        if !activated { try await activate() }
        try await heartbeat()
        try await readQueue()
    }

    func setBackgroundEnabled(_ value: Bool?) {
        binding.backgroundEnabled = value
    }

    func stop() {
        task?.cancel()
        task = nil
        preserveInterruption()
    }

    /// A finite window can end before a network call is possible. Record
    /// the actual cancellation time so the next authorized wake can settle
    /// this grant even if the five-minute execution window has since elapsed.
    private func preserveInterruption() {
        guard let record = activeDispatch else { return }
        activeDispatch = nil
        guard PersonalBotTeamBindings.authorized(binding, projects: projects.projects, teams: teams.teams),
              let failed = try? record.completed(nil, at: now, fallback: String(localized: "local_bot_host_failed"))
        else { return }
        // A failed write leaves the original .dispatched marker. Recovery
        // may settle that attempt, but must never start a second model call.
        try? directory().save(failed)
    }

    /// This cleanup only withdraws presence. It cannot fetch or deliver work.
    func withdraw(phase: Int) {
        guard reported else { return }
        let payload = fields.merging(["order": MobileTeamBotHost.shared.order(session: session, phase: phase),
                                      "ready": false]) { _, new in new }
        Task { [binding, teams] in
            let _: Data? = try? await teams.personalBotCommand(
                uid: binding.uid, teamID: binding.teamID, generation: binding.generation,
                action: "heartbeatDeployment", payload: payload
            )
        }
    }

    private static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func activate() async throws {
        struct Activation: Decodable { let accountEpoch: Int }
        guard (1..<9_007_199_254_740_991).contains(binding.accountEpoch),
              PersonalBotTeamDraft.validModel(binding.model),
              Self.digest(Data(binding.role.utf8)) == binding.roleDigest else { throw Work.Failure.invalidTask }
        let next = binding.accountEpoch + 1
        let id = Self.digest(try JSONSerialization.data(withJSONObject: [binding.deploymentID, next, "activate", session] as [Any]))
        let reply: Activation = try await command("activateDeployment", [
            "deploymentId": binding.deploymentID, "hostId": binding.hostID, "expectedAccountEpoch": binding.accountEpoch,
            "newAccountEpoch": next, "hostSession": session
        ], id: id)
        try check()
        binding = try PersonalBotTeamBindings.activate(binding, accountEpoch: reply.accountEpoch)
        activated = true
    }

    private func heartbeat() async throws {
        struct Beat: Decodable { let now, onlineUntil: Int; let stale, retired: Bool? }
        if let lastBeat, uptime - lastBeat < 30 { return }
        let sent = uptime
        var payload = fields
        payload["order"] = MobileTeamBotHost.shared.order(session: session, phase: phase)
        payload["ready"] = true
        payload["chatSchedules"] = false
        reported = true
        let response: Beat = try await command("heartbeatDeployment", payload)
        guard response.stale != true, response.retired != true,
              response.now > 0, response.onlineUntil > response.now else { throw Work.Failure.invalidTask }
        serverOffset = response.now - Int(uptime * 1000)
        lastBeat = sent
    }

    private func readQueue() async throws {
        struct Queue: Decodable { let tasks: [Work.Request]; let nextCursor: String? }
        var page = fields
        if let cursor { page["after"] = cursor }
        let queue: Queue = try await command("listHostTasks", page)
        guard queue.tasks.count <= 100 else { throw Work.Failure.invalidTask }
        cursor = queue.nextCursor
        let starts = try await recoverTasks(queued: queue.tasks)
        for request in queue.tasks where request.eligible && request.sharedBotId == binding.sharedBotID {
            try check()
            if request.deadline <= now { continue }
            do {
                if try await claim(request, retryNonce: starts[request.taskId]) { break }
            } catch {
                // A changed or locked conversation does not block the next chat.
                if let failure = error as? TeamMessageFailure,
                   ["SOURCE_CHANGED", "TASK_ALREADY_STARTED", "TASK_REVOKED", "CHAT_BUSY"].contains(failure.code) { continue }
                throw error
            }
        }
    }

    private func verify(_ context: Work.Context, _ request: Work.Request, running: Bool, partition: String? = nil,
                        epoch: Int? = nil) throws {
        try check()
        guard binding.grantIDs.count == 1, let id = binding.grantIDs.first else { throw Work.Failure.invalidTask }
        try context.verify(request, expected: .init(
            deploymentId: binding.deploymentID, hostId: binding.hostID, hostSession: session,
            sharedBotId: binding.sharedBotID, instanceId: binding.projectID, definitionDigest: binding.definitionDigest,
            accountEpoch: binding.accountEpoch, revision: binding.revision,
            owner: .init(uid: binding.uid, generation: binding.generation), enabled: true
        ), grant: .init(grantId: id, resourceId: binding.resourceID, kind: "persona", digest: binding.roleDigest,
                        revision: binding.documentRevision), running: running, partition: partition, now: now, epoch: epoch)
    }

    private struct Permit {
        let request: Work.Request
        let fields: Body
        let permitID: String
        let epoch: Int
        let watermark: Int
        let partition: String?
        let deadline: Int
        let hasFiles: Bool
    }

    private func claim(_ request: Work.Request, retryNonce: String?) async throws -> Bool {
        struct Admission: Decodable { let execute: Bool; let permitId: String? }
        var payload = fields
        payload["taskId"] = request.taskId
        let source: Work.Context = try await command("prepareTask", payload)
        try verify(source, request, running: false)
        guard let watermark = source.sourceLastChangeSeq, watermark > 0 else { throw Work.Failure.invalidTask }
        let history: Work.History = try await command("history", [
            "conversationId": request.conversationId, "before": source.messageSeq + 1
        ])
        let prompt: Work.Prompt?
        do { prompt = try history.prompt(for: source) }
        catch Work.Failure.unsupportedInput { prompt = nil }

        var start = payload
        start["expectedLastChangeSeq"] = watermark
        start["expectedMessageSeq"] = source.messageSeq
        start["expectedSessionPartition"] = source.sessionPartition
        // Never replay a grant. After an ambiguous network failure only the
        // matching per-attempt nonce can recover this exact permit by validation.
        let nonce = retryNonce ?? SymmetricKey(size: .bits256).withUnsafeBytes { Self.digest(Data($0)) }
        let permit = Self.digest(try JSONSerialization.data(withJSONObject: [
            "lingxi-team-grant-permit-v1", "team", binding.teamID, binding.deploymentID, request.taskId, 1, nonce
        ] as [Any], options: [.withoutEscapingSlashes]))
        start["permitNonce"] = nonce
        payload["permitId"] = permit
        let context: Work.Context
        try check()
        guard available(binding.model) else { return false }
        let store = try directory()
        let identity = Ticket.Source(authority: store.authority, task: request, watermark: watermark,
                                     partition: source.sessionPartition, hasFiles: history.messages.last?.hasFiles == true)
        var record = try Ticket(starting: identity, nonce: nonce, permitID: permit)
        try store.save(record)
        do {
            let response: Data = try await command("startTask", start)
            let granted = try JSONDecoder().decode(Admission.self, from: response)
            guard granted.execute else {
                try check()
                if retryNonce == nil { try store.remove(record) }
                return false
            }
            guard granted.permitId == permit else { throw Work.Failure.invalidTask }
            context = try JSONDecoder().decode(Work.Context.self, from: response)
        } catch let error as URLError where error.code != .cancelled {
            var recovery = payload
            recovery["expectedLastChangeSeq"] = watermark
            context = try await command("validateTask", recovery)
        }
        try verify(context, request, running: true, partition: source.sessionPartition)
        record.dispatched(deadline: context.task.deadline, startedAt: context.task.startedAt)
        try store.save(record)
        activeDispatch = record
        defer { preserveInterruption() }
        let lease = lease(record)
        let output: String?
        do {
            guard let prompt else { throw Work.Failure.unsupportedInput }
            guard let result = try await execute(lease, prompt: prompt) else { return true }
            output = result
        } catch {
            // The server settles a cancelled permit without posting. Never put
            // a provider error, the role or private device details in its reply.
            output = nil
        }
        try check()
        try await deliver(record, output: output)
        return true
    }

    private func validate(_ permit: Permit) async throws -> Work.Context {
        try check()
        guard now < permit.deadline else { throw Work.Failure.invalidTask }
        try await heartbeat()
        var payload = permit.fields
        payload["expectedLastChangeSeq"] = permit.watermark
        let context: Work.Context = try await command("validateTask", payload)
        try verify(context, permit.request, running: true, partition: permit.partition, epoch: permit.epoch)
        guard context.task.deadline == permit.deadline else { throw Work.Failure.invalidTask }
        return context
    }

    /// No access to ConversationSource, the user's project, MCP or device tools.
    /// A waiting delegation releases its execution slot without completing the task.
    private func execute(_ permit: Permit, prompt: Work.Prompt) async throws -> String? {
        struct Sent: Decodable { let sent: Bool }
        let offers = try await validate(permit).offers(allowed: binding.delegateTo, durableWait: binding.durableWait == true)
        let result = try await generate(permit, prompt: prompt, offers: offers)
        // completeTask checks the source and audience transactionally. Save
        // plain output before any further network operation can lose it.
        switch result {
        case .text(let text): return text
        case .wait(let target, let request):
            let live = try await validate(permit).offers(allowed: binding.delegateTo, durableWait: binding.durableWait == true)
            guard live.contains(where: { $0.sharedBotId == target && $0.canWait == true }) else {
                throw Work.Failure.invalidTask
            }
            try await pause(permit, target: target, question: request)
            return nil
        case .delegate(let target, let request):
            let live = try await validate(permit).offers(allowed: binding.delegateTo)
            guard live.contains(where: { $0.sharedBotId == target }) else { throw Work.Failure.invalidTask }
            var payload = outputFields(permit)
            payload["logicalStepId"] = permit.request.taskId + "/delegate/1"
            payload["target"] = target
            payload["request"] = request
            let sent: Sent = try await command("delegateTask", payload)
            _ = try await validate(permit)
            var final = prompt
            final.delegation = .init(target: target, sent: sent.sent)
            guard case let .text(text) = try await generate(permit, prompt: final, offers: []) else {
                throw Work.Failure.invalidResult
            }
            return text
        }
    }

    private func generate(_ permit: Permit, prompt: Work.Prompt, offers: [Work.Offer]) async throws -> Work.Answer {
        struct Status: Decodable { let active: Bool }
        let input = String(decoding: try JSONEncoder().encode(prompt), as: UTF8.self)
        let choices = String(decoding: try JSONEncoder().encode(offers), as: UTF8.self)
        let model = Task {
            try check()
            return try await infer(binding.model, binding.role, input, choices)
        }
        let monitor = Task {
            do {
                while !Task.isCancelled {
                    try await Task.sleep(for: .seconds(2))
                    try check()
                    guard now < permit.deadline else { throw Work.Failure.invalidTask }
                    try await heartbeat()
                    let status: Status = try await command("checkTask", permit.fields)
                    guard status.active else { throw Work.Failure.invalidTask }
                }
            } catch { if !Task.isCancelled { model.cancel() } }
        }
        defer { model.cancel(); monitor.cancel() }
        return try await withTaskCancellationHandler {
            let json = try await model.value
            try check()
            guard !model.isCancelled else { throw CancellationError() }
            return try Work.Answer(json, offers: offers)
        } onCancel: {
            model.cancel()
            monitor.cancel()
        }
    }

    private func outputFields(_ lease: Permit) -> Body {
        var payload = lease.fields
        payload["inputGrantIds"] = binding.grantIDs
        payload["outputAudience"] = ["mode": "published_inputs"]
        return payload
    }

    private func finish(_ lease: Permit, delivery: Ticket.Delivery, id: String) async throws {
        var payload = outputFields(lease)
        payload["outcome"] = delivery.success ? "completed" : "failed"
        payload["text"] = delivery.text
        payload["usage"] = ["status": "missing"]
        payload["finishedAt"] = delivery.finishedAt
        if lease.hasFiles { payload["fileInputLimited"] = true }
        // Identical command and body on retry, including the completion time.
        for attempt in 0...2 {
            do {
                let _: Data = try await command("completeTask", payload, id: id)
                return
            } catch {
                try check()
                guard attempt < 2, error is URLError || (error as? TeamMessageFailure)?.code == "SERVICE_UNAVAILABLE"
                else { throw error }
                try await Task.sleep(for: .seconds(attempt + 1))
            }
        }
    }
}

/// Durable waits are scoped to an exact publication and its private local
/// authorization. A new login session can revalidate the same publication but
/// a new owner, project, grant set, model or consent cannot adopt its tasks.
private extension MobileTeamBotWorker {
    func directory() throws -> Ticket.Store {
        if let waitDirectory { return waitDirectory }
        let store = try Ticket.Store(for: binding)
        waitDirectory = store
        return store
    }

    private func lease(_ record: Ticket) -> Permit {
        var body = fields
        body["taskId"] = record.source.task.taskId
        body["permitId"] = record.permitID
        return Permit(request: record.source.task, fields: body, permitID: record.permitID, epoch: record.epoch,
                      watermark: record.source.watermark, partition: record.source.partition,
                      deadline: record.deadline, hasFiles: record.source.hasFiles)
    }

    private func pause(_ permit: Permit, target: String, question: String) async throws {
        let store = try directory()
        let source = Ticket.Source(authority: store.authority, task: permit.request, watermark: permit.watermark,
                                   partition: permit.partition, hasFiles: permit.hasFiles,
                                   waitId: UUID().uuidString, target: target, question: question)
        let record = try Ticket(source: source, permitID: permit.permitID, deadline: permit.deadline,
                                accountEpoch: binding.accountEpoch, pausedAt: max(now, permit.deadline - 300_000))
        try store.save(record)
        activeDispatch = nil
        // The owner of completion is now the durable record. In particular an
        // ambiguous pause must never be followed by an unconditional failure.
        do { try await sendPause(record) }
        catch { try check() }
    }

    func sendPause(_ record: Ticket) async throws {
        struct Receipt: Decodable {
            let taskId, waitId, state: String
            let expiresAt, holdsUntil: Int?
        }
        guard case .pausing(let pausedAt, _) = record.state else { throw Work.Failure.invalidTask }
        let source = record.source
        guard let waitID = source.waitId, let target = source.target, let question = source.question else {
            throw Work.Failure.invalidTask
        }
        var payload = outputFields(lease(record))
        payload["waitId"] = waitID
        payload["kind"] = "delegation"
        payload["delegation"] = ["target": target, "request": question, "logicalStepId": source.step]
        payload["requestDigest"] = try Ticket.hash([source.step, target, question])
        payload["checkpointDigest"] = record.checkpointDigest
        payload["pausedAt"] = pausedAt
        payload["expiresInMs"] = 600_000
        payload["dispatchedRequests"] = 1
        let receipt: Receipt = try await command("pauseTask", payload, id: record.commandID("pauseTask", accountEpoch: binding.accountEpoch))
        guard receipt.taskId == source.task.taskId, receipt.waitId == source.waitId else { throw Work.Failure.invalidTask }
        if ["queued", "waiting"].contains(receipt.state), let expires = receipt.expiresAt,
           let until = receipt.holdsUntil, expires > 0, expires <= until {
            var saved = record
            saved.state = .waiting(expiresAt: expires, holdsUntil: until)
            saved.deadline = until
            try directory().save(saved)
        } else if receipt.expiresAt == nil && Self.terminal.contains(receipt.state) {
            // The audience gate settled the task instead of creating a wait.
            try directory().remove(record)
        }
    }

    static var terminal: Set<String> {
        ["completed", "failed", "cancelled", "expired", "declined", "interrupted",
         "revoked", "authorization_required", "needs_reconciliation"]
    }

    func recoverTasks(queued: [Work.Request]) async throws -> [String: String] {
        let store = try directory()
        var starts: [String: String] = [:]
        for record in try store.load() {
            try check()
            let source = record.source
            let taskID = source.task.taskId
            guard source.task.sharedBotId == binding.sharedBotID,
                  source.allowsRecovery(durableWait: binding.durableWait == true, delegateTo: binding.delegateTo)
            else { continue }
            let row = queued.first { $0.taskId == taskID }
            if case .waiting(let expiry, _) = record.state, row == nil, expiry > now,
               (nextInspection[taskID] ?? 0) > now { continue }
            do {
                let status: Work.Request
                if let row { status = row }
                else {
                    var payload = fields
                    payload["taskId"] = taskID
                    status = try await command("getHostTask", payload)
                }
                if let delivery = try record.savedDelivery(for: status) {
                    try await sendDelivery(record, delivery: delivery)
                    continue
                }
                if Self.terminal.contains(status.state) {
                    try store.remove(record)
                    nextInspection.removeValue(forKey: taskID)
                    continue
                }
                if status.eligible, let nonce = record.startNonce {
                    starts[taskID] = nonce
                    continue
                }
                if status.state == "waiting" {
                    guard let waitID = source.waitId, status.epoch == record.epoch, status.wait?.waitId == waitID,
                          status.wait?.kind == "delegation" else { throw Work.Failure.invalidTask }
                    if case .waiting(let expiry, let until) = record.state {
                        if now >= until { try store.remove(record); continue }
                        if expiry <= now {
                            var body = fields
                            body["taskId"] = taskID
                            body["waitId"] = waitID
                            let _: Data = try await command("detachDelegation", body,
                                id: record.commandID("detachDelegation", accountEpoch: binding.accountEpoch))
                        }
                        nextInspection[taskID] = now + 30_000
                    } else if case .pausing = record.state {
                        // The first receipt was lost. The same wait ID is a read
                        // of the original pause, even after account reactivation.
                        try await sendPause(record)
                    }
                    continue
                }
                nextInspection.removeValue(forKey: taskID)
                try await reconcile(record, status: status)
            } catch let error as TeamMessageFailure {
                try check()
                do {
                    try await store.reconcileFailure(error.code, record: record) { taskID in
                        let receipt: Ticket.Store.Cancellation = try await self.command("cancelTask",
                            ["taskId": taskID], id: record.commandID("cancelTask", accountEpoch: self.binding.accountEpoch))
                        try self.check()
                        return receipt
                    }
                } catch { try check() }
            } catch {
                // One transient failure must not starve an unrelated chat.
                try check()
            }
        }
        return starts
    }

    func reconcile(_ saved: Ticket, status: Work.Request) async throws {
        var record = saved
        guard status.state == "queued" || status.state == "running", status.deadline > now,
              status.epoch >= record.epoch, status.epoch <= record.epoch + 1 else { throw Work.Failure.invalidTask }
        if status.state == "queued" {
            guard status.epoch == record.epoch, status.cancelRequestedAt == nil else { throw Work.Failure.invalidTask }
            if case .pausing = record.state { try await sendPause(record); return }
            guard record.answer == nil || record.answer?.waitId == record.source.waitId else { throw Work.Failure.invalidTask }
            var payload = fields
            payload["taskId"] = status.taskId
            let context: Work.Context = try await command("prepareTask", payload)
            try verify(context, record.source.task, running: false, partition: record.source.partition, epoch: record.epoch)
            guard context.deployment.capabilities?.durableWait == true,
                  let answer = context.wait, record.answer == nil || record.answer == answer
            else { throw Work.Failure.invalidTask }
            _ = try answer.checked(for: record.source, resume: status.resume)
            record.answer = answer
            try await resume(record, reason: "answer")
            return
        }

        // The server has granted a continuation but the response was lost.
        // Only a previously saved nonce for this exact epoch may recover it.
        if status.epoch > record.epoch {
            guard case .continuing(let attempt) = record.state,
                  attempt.expectedEpoch == record.epoch else { throw Work.Failure.invalidTask }
            record.epoch = status.epoch
            record.deadline = status.deadline
            record.startedAt = status.startedAt
            record.permitID = try candidate(record, epoch: status.epoch, nonce: attempt.nonce)
            record.state = .admitted
            try directory().save(record)
        }
        switch record.state {
        case .delivering:
            // Valid retries are handled before checking the execution deadline.
            throw Work.Failure.invalidTask
        case .starting:
            // A missing start acknowledgement cannot prove permission to run
            // the model. Close only if the server recognizes our exact permit.
            guard status.epoch == 1 else { throw Work.Failure.invalidTask }
            record.deadline = status.deadline
            record.startedAt = status.startedAt
            try await deliver(record, output: nil)
        case _ where status.cancelRequestedAt != nil:
            try await deliver(record, output: nil)
        case .dispatched:
            // A crash during inference cannot prove that nothing was sent.
            // Do not charge the provider for the same work twice.
            try await deliver(record, output: nil)
        case .pausing(_, let epoch) where epoch == binding.accountEpoch:
            try await sendPause(record)
        case .admitted:
            do {
                let validated = try await validate(lease(record))
                try await performContinuation(record, verified: validated)
            } catch let error as TeamMessageFailure where error.code == "TASK_REVOKED" {
                // A changed host phase or account epoch invalidated the old grant.
                // A fresh transaction will recheck user access and the original cursor.
                try await resume(record, reason: "recovery")
            }
        case .continuing, .pausing:
            try await resume(record, reason: "recovery")
        case .waiting:
            throw Work.Failure.invalidTask
        }
    }

    func candidate(_ record: Ticket, epoch: Int, nonce: String) throws -> String {
        Self.digest(try JSONSerialization.data(withJSONObject: [
            "lingxi-team-grant-permit-v1", "team", binding.teamID, binding.deploymentID, record.source.task.taskId, epoch, nonce
        ] as [Any], options: [.withoutEscapingSlashes]))
    }

    func resume(_ saved: Ticket, reason: String) async throws {
        struct Grant: Decodable { let execute: Bool; let permitId: String? }
        var record = saved
        let attempt: Ticket.Attempt
        if case .continuing(let pending) = saved.state,
           pending.reason == reason && pending.expectedEpoch == saved.epoch && pending.accountEpoch == binding.accountEpoch {
            attempt = pending
        } else {
            attempt = .init(expectedEpoch: saved.epoch, accountEpoch: binding.accountEpoch,
                            nonce: SymmetricKey(size: .bits256).withUnsafeBytes { Self.digest(Data($0)) }, reason: reason)
            record.state = .continuing(attempt)
            try directory().save(record)
        }
        var payload = fields
        payload["taskId"] = saved.source.task.taskId
        payload["expectedEpoch"] = saved.epoch
        payload["checkpointDigest"] = saved.checkpointDigest
        payload["reason"] = reason
        payload["dispatchedRequests"] = 1
        payload["permitNonce"] = attempt.nonce
        let response: Data = try await command("continueTask", payload, id: saved.commandID("continueTask", accountEpoch: binding.accountEpoch))
        let grant = try JSONDecoder().decode(Grant.self, from: response)
        guard grant.execute else { return }
        let context = try JSONDecoder().decode(Work.Context.self, from: response)
        let epoch = saved.epoch + 1
        let permit = try candidate(saved, epoch: epoch, nonce: attempt.nonce)
        try verify(context, saved.source.task, running: true, partition: saved.source.partition, epoch: epoch)
        guard grant.permitId == permit, context.deployment.capabilities?.durableWait == true,
              reason != "answer" || (saved.answer != nil && saved.answer == context.wait)
        else { throw Work.Failure.invalidTask }
        record.epoch = epoch
        record.permitID = permit
        record.deadline = context.task.deadline
        record.startedAt = context.task.startedAt
        record.state = .admitted
        try directory().save(record)
        let live = try await validate(lease(record))
        try await performContinuation(record, verified: live)
    }

    func performContinuation(_ saved: Ticket, verified: Work.Context) async throws {
        guard verified.deployment.capabilities?.durableWait == true else { throw Work.Failure.invalidTask }
        var record = saved
        let permit = lease(saved)
        guard let answer = saved.answer else {
            // The app went away before the first pause reached the server.
            guard verified.offers(allowed: binding.delegateTo).contains(where: { $0.sharedBotId == saved.source.target })
            else { try await deliver(saved, output: nil); return }
            record.state = .pausing(pausedAt: max(now, record.startedAt), accountEpoch: binding.accountEpoch)
            try directory().save(record)
            try await sendPause(record)
            return
        }
        let delegation = try answer.checked(for: saved.source, resume: nil)
        let history: Work.History = try await command("history", [
            "conversationId": saved.source.task.conversationId, "before": verified.messageSeq + 1
        ])
        var prompt = try history.prompt(for: verified)
        prompt.delegation = delegation
        _ = try await validate(permit)
        guard available(binding.model) else { return }
        record.state = .dispatched
        try directory().save(record)
        activeDispatch = record
        defer { preserveInterruption() }
        let output: String?
        do {
            guard case .text(let text) = try await generate(permit, prompt: prompt, offers: []) else {
                throw Work.Failure.invalidResult
            }
            output = text
        } catch {
            try check()
            output = nil
        }
        try await deliver(record, output: output)
    }

    func deliver(_ record: Ticket, output: String?) async throws {
        try check()
        let pending = try record.completed(output, at: now, fallback: String(localized: "local_bot_host_failed"))
        guard case .delivering(let delivery) = pending.state else { throw Work.Failure.invalidTask }
        try directory().save(pending)
        activeDispatch = nil
        try await sendDelivery(pending, delivery: delivery)
    }

    func sendDelivery(_ record: Ticket, delivery: Ticket.Delivery) async throws {
        try await finish(lease(record), delivery: delivery,
                         id: record.commandID("completeTask", accountEpoch: binding.accountEpoch))
        try check()
        try directory().remove(record)
    }
}
#endif
