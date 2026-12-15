import SwiftUI

struct TeamDirectoryChannel: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let description: String
    let visibility: String
    let admission: String
    let joined: Bool?
    let posting: ChannelPostingSettings?
    let channelGeneration: Int?
    let applicationRevision: Int?
}

struct ChannelPostingSettings: Decodable, Equatable {
    var mode: String
    var senders: String
    var selected: [String]
    var replies: String
}

struct ChannelApplication: Decodable, Identifiable {
    let id: String
    let uid: String?
    let conversationId: String?
    let displayName: String?
    let title: String?
    let inviteName: String?
    let status: String?
    let channelGeneration: Int?
    let directoryAdmission: String?
    let channelApplicationRevision: Int?
}

struct ChannelSettingsResult: Decodable {
    let channel: TeamDirectoryChannel?
    let channels: [TeamDirectoryChannel]?
    let nextChannelId: String?
    let channelMemberGenerations: [String: Int]?
    let channelGeneration: Int?
    let inviteRevision: Int?
    let canArchive: Bool?
    let members: [String]?
    let grants: [String: ChannelDutyGrant]?
    let duties: [String]?
    let delegate: Bool?
    let assign: Bool?
    let invites: [ChannelInviteRecord]?
    let nextInviteId: String?
    let applications: [ChannelApplication]?
    let nextCursor: String?
    let nextRefreshAt: Double?
    let applicationRevision: Int?
    let status: String?
    let joined: Bool?
    let blockedBy: [BlockedBot]?
    struct BlockedBot: Decodable { let name: String }
}

/// Revalidate exactly the server pages already opened, including pages whose applications were all filtered out.
@MainActor @Observable
final class ChannelApplicationList {
    private(set) var rows: [ChannelApplication] = []
    private(set) var nextCursor: String?
    private(set) var nextRefreshAt: Double?
    private(set) var pageCount = 0
    private var active: Task<Void, Error>?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var refreshQueued = false

    var loading: Bool { active != nil }

    func reset() {
        revision += 1
        active?.cancel()
        active = nil
        refreshQueued = false
        clearPages()
    }

    private func clearPages() {
        rows = []
        nextCursor = nil
        nextRefreshAt = nil
        pageCount = 0
    }

    func load(after cursor: String? = nil, isCurrent: @escaping @MainActor () -> Bool,
              read: @escaping @MainActor (String?) async throws -> ChannelSettingsResult) async throws {
        let scope = revision
        func checkScope() throws {
            try Task.checkCancellation()
            guard scope == revision, isCurrent() else { throw CancellationError() }
        }
        try checkScope()
        guard cursor == nil || nextCursor == cursor else { return }
        if let active {
            if cursor == nil { refreshQueued = true }
            try await active.value
            try checkScope()
            if let cursor, nextCursor == cursor { try await load(after: cursor, isCurrent: isCurrent, read: read) }
            return
        }
        let work = Task { @MainActor in
            defer { if scope == revision { self.active = nil; refreshQueued = false } }
            var start = cursor
            do {
                repeat {
                    refreshQueued = false
                    var result = start == nil ? [] : rows
                    var seen = Set(result.map(\.id))
                    var expiry = start == nil ? nil : nextRefreshAt
                    var count = start == nil ? 0 : pageCount
                    var after = start
                    let limit = start == nil ? max(1, pageCount) : 1
                    for _ in 0..<limit {
                        try checkScope()
                        let page = try await read(after)
                        try checkScope()
                        result.append(contentsOf: (page.applications ?? []).filter { seen.insert($0.id).inserted })
                        if let deadline = page.nextRefreshAt { expiry = min(expiry ?? deadline, deadline) }
                        count += 1
                        let previous = after
                        after = page.nextCursor
                        if after == previous { after = nil }
                        if after == nil { break }
                    }
                    rows = result
                    nextCursor = after
                    nextRefreshAt = expiry
                    pageCount = count
                    start = nil
                } while refreshQueued
            } catch {
                try checkScope()
                if let code = (error as? TeamMessageFailure)?.code,
                   ["INVALID_SESSION", "SIGN_IN_REQUIRED", "MEMBERSHIP_REQUIRED", "STALE_MEMBERSHIP",
                    "CHANNEL_ADMIN_REQUIRED", "CHANNEL_TEAM_REQUIRED", "CHANNEL_UNAVAILABLE", "CONVERSATION_REQUIRED", "STALE_CHANNEL_MEMBERSHIP"].contains(code) {
                    clearPages()
                }
                throw error
            }
        }
        self.active = work
        try await work.value
    }
}

struct ChannelInviteRecord: Decodable, Identifiable {
    let id: String
    let name: String
    let code: String
    let expiresAt: String
    let uses: Int
    let maxUses: Int
    var revoked: Bool
}

enum NativeDuties {
    static let team = ["editProfile", "manageMembers", "manageInvites", "assignChannelDuties"]
    static let channel = ["editProfile", "manageMembers", "manageAccess", "approveMembers", "manageInvites", "managePosting", "manageBots"]
    static func label(_ value: String) -> LocalizedStringKey {
        switch value {
        case "editProfile": "teams_settings_duty_profile"
        case "manageMembers": "teams_settings_duty_members"
        case "manageInvites": "teams_settings_duty_invites"
        case "assignChannelDuties": "teams_settings_duty_assign_channel"
        case "manageAccess": "teams_settings_duty_access"
        case "approveMembers": "teams_settings_duty_approve"
        case "managePosting": "teams_settings_channel_posting"
        default: "teams_settings_duty_bots"
        }
    }

    static func channelGrant(_ conversation: TeamMessageConversation, team: TeamSummary, uid: String) -> ChannelDutyGrant? {
        guard conversation.participants.contains("user:" + uid) else { return nil }
        if team.role == "owner" { return ChannelDutyGrant(generation: team.generation, duties: channel, delegate: false) }
        let grant = conversation.channelGrants["user:" + uid]
        return grant?.generation == team.generation && (grant?.duties.isEmpty == false || grant?.delegate == true) ? grant : nil
    }
}

private func applicationStatus(_ status: String?) -> LocalizedStringKey {
    switch status {
    case "pending": "teams_settings_application_pending"
    case "invalid": "teams_settings_application_invalid"
    case "rejected": "teams_settings_application_rejected"
    default: "teams_settings_application_joined"
    }
}

private func channelError(_ error: Error) -> LocalizedStringKey {
    switch (error as? TeamMessageFailure)?.code {
    case "CHANNEL_TEAM_REQUIRED": "teams_settings_channel_team_required"
    case "CHANNEL_INVITE_INVALID": "teams_settings_channel_invite_invalid"
    case "CHANNEL_INVITE_REVOKED": "teams_settings_channel_invite_revoked"
    case "CHANNEL_INVITE_EXPIRED": "teams_settings_channel_invite_expired"
    case "CHANNEL_INVITE_EXHAUSTED": "teams_settings_channel_invite_exhausted"
    case "CHANNEL_APPLICATION_INVALID": "teams_settings_application_invalid"
    case "CHANNEL_ADMIN_REQUIRED": "teams_settings_channel_admin_required"
    case "CHANNEL_MEMBER_LIMIT": "teams_settings_channel_member_limit"
    case let code? where ["STALE_CHANNEL_MEMBERSHIP", "DUTIES_CHANGED", "TEAM_MEMBERSHIP_CLEANUP_PENDING", "CHANNEL_ARCHIVE_REQUIRES_ORPHAN"].contains(code):
        LocalizedStringKey(TeamsErrors.key(code))
    default: "teams_settings_channel_action_failed"
    }
}

struct NativeDutyChoices: View {
    let options: [String]
    @Binding var duties: [String]
    var allowed: (String) -> Bool = { _ in true }
    var body: some View {
        ForEach(options, id: \.self) { value in
            Toggle(NativeDuties.label(value), isOn: Binding(get: { duties.contains(value) }, set: { enabled in
                if enabled { duties.append(value) } else { duties.removeAll { $0 == value } }
            })).disabled(!allowed(value))
        }
    }
}

struct TeamChannelDirectorySection: View {
    @Environment(TeamsWorkspace.self) private var workspace
    let team: TeamSummary
    let open: (String) -> Void
    var navigationRevision: () -> Int = { 0 }
    @State private var rows: [TeamDirectoryChannel] = []
    @State private var applicationList = ChannelApplicationList()
    @State private var applicationError: LocalizedStringKey?
    @State private var error: LocalizedStringKey?
    @State private var busy = false
    @State private var visibilityID: UUID?
    @State private var nextChannelId: String?
    @State private var navigationTask: Task<Void, Never>?
    @State private var waitingForChannel = false
    @State private var joinAttempts: [String: (generation: Int, id: String)] = [:]

    var body: some View {
        let applications = applicationList.rows
        let applicationsByChannel = Dictionary(applications.compactMap { app in app.conversationId.map { ($0, app) } },
            uniquingKeysWith: { first, _ in first })
        let channelIDs = Set(rows.map(\.id))
        Section("teams_settings_channel_directory") {
            if let error { Text(error).foregroundStyle(.red) }
            ForEach(rows) { row in
                let application = applicationsByChannel[row.id]
                let joined = row.joined == true || application?.status == "joined"
                let observedAdmission = (application?.channelApplicationRevision ?? -1) >= (row.applicationRevision ?? 0)
                    ? application?.directoryAdmission : nil
                let admission = observedAdmission ?? row.admission
                let status = application?.status == "pending" && admission == "direct" ? "invalid" : application?.status
                VStack(alignment: .leading, spacing: 6) {
                    Text(row.title).font(.headline)
                    if !row.description.isEmpty { Text(row.description).foregroundStyle(.secondary) }
                    if !joined, let status { Text(applicationStatus(status)) }
                    let title: LocalizedStringKey = joined ? "teams_settings_open_channel" : admission == "approval" ? "teams_settings_request_channel" : "teams_settings_channel_join"
                    Button(title) {
                        if joined {
                            startOpen(row.id, generation: application?.channelGeneration ?? row.channelGeneration)
                        } else {
                            navigationTask = Task { await join(row) }
                        }
                    }.disabled(busy || (!joined && status == "pending"))
                    .accessibilityLabel(Text(title) + Text(" ") + Text(row.title))
                }
            }
            ForEach(applications.filter { !channelIDs.contains($0.conversationId ?? "") }) { app in
                VStack(alignment: .leading) {
                    Text(app.title ?? "")
                    Text(applicationStatus(app.status))
                    if app.status == "joined", let id = app.conversationId {
                        Button("teams_settings_open_channel") { startOpen(id, generation: app.channelGeneration) }.disabled(busy)
                    }
                }
            }
            if let applicationError { Text(applicationError).foregroundStyle(.red) }
            if let cursor = applicationList.nextCursor {
                Button("teams_live_load_more") { Task { await loadOwnApplications(after: cursor) } }
                    .disabled(applicationList.loading)
            }
            if let cursor = nextChannelId {
                Button("teams_live_load_more") { Task { await loadMore(cursor) } }.disabled(busy)
            }
            if waitingForChannel {
                ProgressView("teams_loading")
                Button("common_cancel") { navigationTask?.cancel() }
            }
            Button("teams_settings_refresh", systemImage: "arrow.clockwise") { Task { await refresh() } }.disabled(busy)
        }
        .onAppear { visibilityID = UUID() }
        .onDisappear { visibilityID = nil; navigationTask?.cancel(); applicationList.reset() }
        .task(id: "\(workspace.uid ?? ""):\(team.id):\(team.generation)") {
            rows = []; error = nil; nextChannelId = nil; joinAttempts = [:]
            applicationList.reset(); applicationError = nil
            await refresh()
        }
        .task(id: applicationList.nextRefreshAt) {
            guard let applicationRefreshAt = applicationList.nextRefreshAt else { return }
            try? await Task.sleep(for: .seconds(max(0.1, applicationRefreshAt / 1000 - Date().timeIntervalSince1970)))
            if !Task.isCancelled { await loadOwnApplications() }
        }
    }

    private func refresh() async {
        guard let uid = workspace.uid else { return }
        error = nil
        async let own: Void = loadOwnApplications()
        do {
            let nextRows = try await workspace.channel(team: team, op: "directory")
            try Task.checkCancellation()
            guard isCurrent(uid: uid) else { return }
            rows = nextRows.channels ?? []
            nextChannelId = nextRows.nextChannelId
        } catch is CancellationError {} catch { if isCurrent(uid: uid) { self.error = channelError(error) } }
        await own
    }

    private func isCurrent(uid: String) -> Bool {
        workspace.uid == uid && workspace.team?.id == team.id && workspace.team?.generation == team.generation
    }

    private func loadOwnApplications(after cursor: String? = nil) async {
        guard let uid = workspace.uid else { return }
        applicationError = nil
        do {
            try await applicationList.load(after: cursor, isCurrent: { isCurrent(uid: uid) }) { after in
                try await workspace.channel(team: team, op: "myApplications", fields: after.map { ["cursor": $0] } ?? [:])
            }
        } catch is CancellationError {} catch { if isCurrent(uid: uid) { applicationError = channelError(error) } }
    }

    private func loadMore(_ cursor: String) async {
        guard !busy, let visible = visibilityID else { return }
        busy = true
        defer { busy = false }
        do {
            let page = try await workspace.channel(team: team, op: "directory", fields: ["afterChannelId": cursor])
            guard visibilityID == visible, !Task.isCancelled else { return }
            var ids = Set(rows.map(\.id))
            rows += (page.channels ?? []).filter { ids.insert($0.id).inserted }
            nextChannelId = page.nextChannelId
        } catch { if visibilityID == visible { self.error = channelError(error) } }
    }

    private func startOpen(_ id: String, generation: Int? = nil) {
        guard !busy, let visible = visibilityID, let uid = workspace.uid else { return }
        let navigation = navigationRevision()
        navigationTask = Task {
            busy = true; waitingForChannel = true
            defer { busy = false; waitingForChannel = false }
            if await workspace.confirmChannelAccess(team: team, conversationId: id, channelGeneration: generation, isCurrent: {
                visibilityID == visible && workspace.uid == uid && navigationRevision() == navigation
            }) { open(id) }
        }
    }

    private func join(_ row: TeamDirectoryChannel) async {
        guard !busy, let visible = visibilityID, let uid = workspace.uid else { return }
        busy = true; error = nil
        defer { busy = false; waitingForChannel = false }
        let generation = row.channelGeneration ?? 0
        let navigation = navigationRevision()
        let requestId = joinAttempts[row.id].flatMap { $0.generation == generation ? $0.id : nil } ?? UUID().uuidString
        joinAttempts[row.id] = (generation, requestId)
        let isCurrent = { visibilityID == visible && workspace.uid == uid && workspace.team?.id == team.id &&
            workspace.team?.generation == team.generation && navigationRevision() == navigation }
        do {
            let result = try await workspace.channel(team: team, op: "join", fields: ["conversationId": row.id, "requestId": requestId, "channelGeneration": generation])
            joinAttempts[row.id] = nil
            guard isCurrent(), !Task.isCancelled else { return }
            if result.status == "joined" {
                waitingForChannel = true
                if await workspace.confirmChannelAccess(team: team, conversationId: row.id, channelGeneration: result.channelGeneration, isCurrent: isCurrent) {
                    open(row.id)
                }
            } else { await refresh() }
        } catch is CancellationError {
        } catch {
            if let code = (error as? TeamMessageFailure)?.code, code != "SERVICE_UNAVAILABLE" { joinAttempts[row.id] = nil }
            if isCurrent() { self.error = channelError(error) }
        }
    }
}

struct ChannelDutyList: View {
    @Environment(TeamsWorkspace.self) private var workspace
    let team: TeamSummary
    let channel: TeamDirectoryChannel
    let result: ChannelSettingsResult
    let assign: Bool
    let ownDuties: [String]
    let isCurrent: () -> Bool
    let reload: () async -> Void
    var body: some View {
        let grants = result.grants ?? [:], roster = Set(result.members ?? [])
        ForEach(workspace.directory.filter { member in
            roster.contains(member.uid) && member.role != "owner" && (assign || member.uid != workspace.uid)
        }) { member in
            if let generation = result.channelMemberGenerations?["user:" + member.uid], generation > 0 {
                NavigationLink(member.displayName) {
                    ChannelDutyEdit(team: team, channel: channel, member: member, grant: grants[member.uid],
                        channelGeneration: generation,
                        actorChannelGeneration: result.channelMemberGenerations?["user:" + (workspace.uid ?? "")] ?? 0,
                        assign: assign, ownDuties: ownDuties, isCurrent: isCurrent, reload: reload)
                }
            }
        }
    }
}

private struct ChannelDutyEdit: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    let team: TeamSummary
    let channel: TeamDirectoryChannel
    let member: TeamMember
    let grant: ChannelDutyGrant?
    let channelGeneration: Int
    let actorChannelGeneration: Int
    let assign: Bool
    let ownDuties: [String]
    let isCurrent: () -> Bool
    let reload: () async -> Void
    @State private var duties: [String] = []
    @State private var delegate = false
    @State private var error: LocalizedStringKey?
    @State private var busy = false
    @State private var baseline: (generation: Int, actor: Int, grant: ChannelDutyGrant?)?
    @State private var needsReload = false

    private func reloadConflict() async {
        do {
            let current = try await workspace.channel(team: team, op: "get", fields: ["conversationId": channel.id])
            try Task.checkCancellation()
            guard isCurrent(), current.assign == true || current.delegate == true,
                  current.channelMemberGenerations?["user:" + member.uid] == channelGeneration,
                  (current.channelMemberGenerations?["user:" + (workspace.uid ?? "")] ?? 0) == actorChannelGeneration else {
                throw TeamMessageFailure(code: "STALE_CHANNEL_MEMBERSHIP")
            }
            let grant = current.grants?[member.uid]
            baseline = (channelGeneration, actorChannelGeneration, grant)
            duties = grant?.duties ?? []; delegate = grant?.delegate ?? false
            needsReload = false
            error = "teams_settings_duties_reloaded"
        } catch is CancellationError {} catch { self.error = channelError(error) }
    }

    var body: some View {
        Form {
            if let error { Text(error).foregroundStyle(.red) }
            Section("teams_settings_edit_duties") {
                NativeDutyChoices(options: NativeDuties.channel, duties: $duties) { duty in
                    assign || (ownDuties.contains(duty) && baseline?.grant?.duties.contains(duty) != true)
                }
                if assign { Toggle("teams_settings_duty_delegate", isOn: $delegate) }
            }
            if needsReload {
                Button("common_retry") {
                    Task { guard !busy else { return }; busy = true; await reloadConflict(); busy = false }
                }.disabled(busy)
            }
            Button("common_save") {
                Task {
                    guard !busy, isCurrent(), let baseline else { return }
                    busy = true
                    defer { busy = false }
                    do {
                        _ = try await workspace.channel(team: team, op: "duties", fields: ["conversationId": channel.id, "uid": member.uid,
                            "memberGeneration": member.generation, "duties": duties, "delegate": delegate,
                            "channelGeneration": baseline.generation, "actorChannelGeneration": baseline.actor,
                            "expectedDutyRevision": baseline.grant?.revision ?? 0])
                        guard isCurrent() else { return }
                        await reload()
                        if isCurrent() { dismiss() }
                    } catch {
                        self.error = channelError(error)
                        if (error as? TeamMessageFailure)?.code == "DUTIES_CHANGED", isCurrent() {
                            self.baseline = nil; needsReload = true
                            await reloadConflict()
                        }
                    }
                }
            }.disabled(busy || !isCurrent() || baseline == nil ||
                (Set(duties) == Set(baseline?.grant?.duties ?? []) && delegate == (baseline?.grant?.delegate ?? false)))
        }
        .navigationTitle(member.displayName)
        .onAppear {
            guard baseline == nil, !needsReload else { return }
            baseline = (channelGeneration, actorChannelGeneration, grant)
            duties = grant?.duties ?? []; delegate = grant?.delegate ?? false
        }
        .onChange(of: isCurrent()) { _, current in if !current { dismiss() } }
    }
}

struct TeamChannelAssignment: View {
    @Environment(TeamsWorkspace.self) private var workspace
    let team: TeamSummary
    @State private var rows: [TeamDirectoryChannel] = []
    @State private var error: LocalizedStringKey?
    @State private var nextChannelId: String?
    @State private var loading = false
    private var canAssign: Bool {
        guard let current = workspace.detail?.team ?? workspace.team else { return false }
        return current.id == team.id && current.generation == team.generation && current.hasDuty("assignChannelDuties")
    }
    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(.red) }
            if canAssign {
                ForEach(rows) { row in
                    NavigationLink(row.title) {
                        ChannelAssignmentDetails(team: team, channel: row, isCurrent: { canAssign }) {
                            rows.removeAll { $0.id == row.id }
                        }
                    }
                }
                if let cursor = nextChannelId {
                    Button("teams_live_load_more") { Task { await load(after: cursor) } }.disabled(loading)
                }
            }
        }
        .navigationTitle("teams_settings_duty_assign_channel")
        .task(id: canAssign) {
            rows = []; error = nil; nextChannelId = nil
            await load()
        }
    }
    private func load(after cursor: String? = nil) async {
        guard canAssign, !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let result = try await workspace.channel(team: team, op: "list", fields: cursor.map { ["afterChannelId": $0] } ?? [:])
            try Task.checkCancellation()
            guard canAssign else { return }
            var seen = Set(rows.map(\.id))
            rows += (result.channels ?? []).filter { seen.insert($0.id).inserted }
            nextChannelId = result.nextChannelId
        } catch is CancellationError {} catch { self.error = channelError(error) }
    }
}

private struct ChannelAssignmentDetails: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    let team: TeamSummary
    let channel: TeamDirectoryChannel
    let isCurrent: () -> Bool
    let archived: () -> Void
    @State private var result: ChannelSettingsResult?
    @State private var error: LocalizedStringKey?
    @State private var archiveAdmission: Int?
    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(.red) }
            if let result, isCurrent() {
                ChannelDutyList(team: team, channel: channel, result: result, assign: true, ownDuties: [], isCurrent: isCurrent, reload: load)
                if result.canArchive == true {
                    Button("teams_settings_channel_archive", role: .destructive) { archiveAdmission = result.channelMemberGenerations?["user:" + (workspace.uid ?? "")] ?? 0 }
                }
            }
        }.navigationTitle(channel.title).task(id: isCurrent()) { await load() }
            .confirmationDialog("teams_settings_channel_archive", isPresented: Binding(get: { archiveAdmission != nil }, set: { if !$0 { archiveAdmission = nil } }), presenting: archiveAdmission) { admission in
                Button("teams_settings_channel_archive", role: .destructive) {
                    Task {
                        do {
                            _ = try await workspace.channel(team: team, op: "archive", fields: ["conversationId": channel.id, "actorChannelGeneration": admission])
                            if isCurrent() { archived(); dismiss() }
                        } catch { self.error = channelError(error) }
                    }
                }
            } message: { _ in Text("teams_settings_channel_archive_body") }
    }

    private func load() async {
        guard isCurrent() else { result = nil; return }
        do {
            let next = try await workspace.channel(team: team, op: "get", fields: ["conversationId": channel.id])
            try Task.checkCancellation()
            if isCurrent() { result = next }
        }
        catch is CancellationError {} catch { self.error = channelError(error) }
    }
}

struct ChannelManagementPage: View {
    @Environment(TeamsWorkspace.self) private var workspace
    let team: TeamSummary
    let conversation: TeamMessageConversation
    let bots: [TeamBotCard]

    private var liveConversation: TeamMessageConversation? {
        guard let cache = workspace.messaging?.cache, cache.teamId == team.id, cache.generation == team.generation else { return nil }
        return cache.conversations.first { $0.id == conversation.id }
    }

    private var activeTeam: TeamSummary? {
        let current = workspace.detail?.team ?? workspace.team
        guard current?.id == team.id, current?.generation == team.generation else { return nil }
        return current
    }

    private var authority: ChannelManagementAuthority? {
        guard let team = activeTeam, let uid = workspace.uid else { return nil }
        let current = liveConversation
        let grant = current.flatMap { NativeDuties.channelGrant($0, team: team, uid: uid) }
        return ChannelManagementAuthority(uid: uid, revision: workspace.authority, duties: grant?.duties ?? [],
            delegate: grant?.delegate == true, assign: team.hasDuty("assignChannelDuties"),
            participant: current?.participants.contains("user:" + uid) == true, admission: current?.channelGeneration(for: uid) ?? 0)
    }

    var body: some View {
        if let team = activeTeam, let authority {
            let live = liveConversation
            let active = live ?? conversation
            let attached = Set(live?.participants ?? [])
            let currentBots = (workspace.messaging.map { $0.botsLoaded ? $0.bots : bots } ?? [])
                .filter { attached.contains("shared_bot:" + $0.sharedBotId) }
            ChannelManagementForm(team: team, conversation: active, bots: currentBots, authority: authority,
                isCurrent: { self.authority == authority })
                .id(authority)
        }
    }
}

private struct ChannelManagementAuthority: Hashable {
    let uid: String
    let revision: Int
    let duties: [String]
    let delegate: Bool
    let assign: Bool
    let participant: Bool
    let admission: Int
}

private struct ChannelProfileFields: Equatable {
    var title: String
    var description: String
}

private struct ChannelAccessFields: Equatable {
    var visibility: String
    var admission: String
}

private struct ChannelDraft<Value: Equatable> {
    let baseline: Value
    let values: Value
}

private struct ChannelInvitePayload: Equatable {
    let name: String
    let maxUses: Int
    let ttl: Int

    init?(name: String, maxUses: Int, ttl: Int) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...80).contains(name.utf16.count), (1...50).contains(maxUses), (3600...604800).contains(ttl) else { return nil }
        self.name = name
        self.maxUses = maxUses
        self.ttl = ttl
    }
}

private struct ChannelManagementForm: View {
    @Environment(TeamsWorkspace.self) private var workspace
    let team: TeamSummary
    let conversation: TeamMessageConversation
    let bots: [TeamBotCard]
    let authority: ChannelManagementAuthority
    let isCurrent: () -> Bool
    @State private var details: ChannelSettingsResult?
    @State private var approvals = ChannelApplicationList()
    @Environment(\.scenePhase) private var scenePhase
    @State private var error: LocalizedStringKey?
    @State private var busy = false
    @State private var operation: Task<Void, Never>?
    @State private var profileDraft: ChannelDraft<ChannelProfileFields>?
    @State private var accessDraft: ChannelDraft<ChannelAccessFields>?
    @State private var postingDraft: ChannelDraft<ChannelPostingSettings>?
    @State private var inviteName = ""
    @State private var uses = 10
    @State private var ttl = 86400
    @State private var inviteAttempt: (payload: ChannelInvitePayload, id: String)?
    @State private var inviteRows: [ChannelInviteRecord] = []
    @State private var nextInviteId: String?
    @State private var revoke: ChannelInviteRecord?
    private struct Removal { let member: TeamMember; let generation: Int; let actorGeneration: Int }
    @State private var remove: Removal?
    @State private var inviteShared: InviteShareItem?

    private var duties: [String] { authority.duties }
    private var canAppoint: Bool { authority.assign || authority.delegate }
    private var needsDetails: Bool { canAppoint || duties.contains { $0 != "approveMembers" && $0 != "manageBots" } }
    private var invitePayload: ChannelInvitePayload? { ChannelInvitePayload(name: inviteName, maxUses: uses, ttl: ttl) }

    var body: some View {
        Form {
            if let error { Text(error).foregroundStyle(.red) }
            if needsDetails, details == nil {
                if busy { ProgressView("teams_loading") }
                else { Button("common_retry") { perform { await load() } } }
            }
            if duties.contains("editProfile"), let row = details?.channel { profile(row) }
            if duties.contains("manageMembers") { members }
            if let details, let row = details.channel, canAppoint, details.assign == true || details.delegate == true {
                Section("teams_settings_edit_duties") {
                    ChannelDutyList(team: team, channel: row, result: details, assign: authority.assign, ownDuties: duties,
                        isCurrent: isCurrent, reload: load)
                }
            }
            if duties.contains("manageAccess"), let row = details?.channel { access(row) }
            if duties.contains("approveMembers") { applications }
            if duties.contains("manageInvites") { invites }
            if duties.contains("managePosting"), let posting = details?.channel?.posting { postingSection(posting) }
            if authority.participant, let model = workspace.messaging, !model.offline {
                TeamVisualizationSettings(conversation: conversation.id, model: model)
            }
            if duties.contains("manageBots") || bots.contains(where: { $0.maintainer.uid == workspace.uid && $0.maintainer.generation == team.generation }) {
                Section("teams_settings_duty_bots") {
                    ForEach(bots.filter { dutyBot($0, duties: duties) }, id: \.sharedBotId) { bot in
                        Button(bot.name, role: .destructive) { send("detachBot", ["botId": bot.sharedBotId]) }
                    }
                }
            }
        }
        .disabled(busy)
        .navigationTitle("teams_settings_manage_channel")
        .task(id: [conversation.inviteRevision, conversation.applicationRevision]) {
            let loadDetails = needsDetails && (details == nil || duties.contains("manageInvites") && details?.inviteRevision != conversation.inviteRevision)
            let loadApprovals = duties.contains("approveMembers")
            guard loadDetails || loadApprovals else { return }
            busy = true
            defer { busy = false }
            async let details: Void = loadDetails ? load() : ()
            async let approvals: Void = loadApprovals ? loadApplications() : ()
            _ = await (details, approvals)
        }
        .task(id: approvals.nextRefreshAt) {
            guard duties.contains("approveMembers"), let approvalsRefreshAt = approvals.nextRefreshAt else { return }
            try? await Task.sleep(for: .seconds(max(0.1, approvalsRefreshAt / 1000 - Date().timeIntervalSince1970)))
            if !Task.isCancelled { await loadApplications() }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active, duties.contains("approveMembers") else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                if !busy { await loadApplications() }
            }
        }
        .onDisappear { operation?.cancel(); approvals.reset() }
        .onChange(of: conversation.inviteRevision) { _, _ in inviteShared = nil }
        .onChange(of: invitePayload) { _, payload in
            if inviteAttempt?.payload != payload { inviteAttempt = nil }
        }
        .alert("teams_settings_channel_invite_revoke_confirm", isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } }), presenting: revoke) { link in
            Button("teams_revoke", role: .destructive) {
                send("revokeInvite", ["inviteId": link.id], reload: true) {
                    if let index = inviteRows.firstIndex(where: { $0.id == link.id }) { inviteRows[index].revoked = true }
                }
            }
            Button("common_cancel", role: .cancel) {}
        }
        .alert("teams_remove", isPresented: Binding(get: { remove != nil }, set: { if !$0 { remove = nil } }), presenting: remove) { pending in
            Button("teams_remove", role: .destructive) {
                send("remove", ["uid": pending.member.uid, "channelGeneration": pending.generation,
                                "actorChannelGeneration": pending.actorGeneration], reload: true)
            }
            Button("common_cancel", role: .cancel) {}
        } message: { Text($0.member.displayName) }
        .sheet(item: $inviteShared) { item in
            WorkspaceShareSheet(url: item.url).task {
                if await item.waitUntilExpired(), inviteShared?.id == item.id { inviteShared = nil }
            }
        }
    }

    private func draftValue<Value: Equatable, Field>(_ current: Value, _ draft: Binding<ChannelDraft<Value>?>,
        _ field: WritableKeyPath<Value, Field>) -> Binding<Field> {
        Binding(get: { (draft.wrappedValue?.values ?? current)[keyPath: field] }, set: { value in
            let baseline = draft.wrappedValue?.baseline ?? current
            var updated = draft.wrappedValue?.values ?? current
            updated[keyPath: field] = value
            draft.wrappedValue = updated == baseline ? nil : ChannelDraft(baseline: baseline, values: updated)
        })
    }

    private func profile(_ row: TeamDirectoryChannel) -> some View {
        let current = ChannelProfileFields(title: row.title, description: row.description)
        let baseline = profileDraft?.baseline ?? current
        let fields = profileDraft?.values ?? current
        let title = fields.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let description = fields.description.trimmingCharacters(in: .whitespacesAndNewlines)
        var changes: [String: Any] = [:]
        if title != baseline.title { changes["title"] = title }
        if description != baseline.description { changes["description"] = description }
        return Section("teams_settings_duty_profile") {
            TextField("teams_settings_channel_name", text: draftValue(current, $profileDraft, \.title))
            TextField("teams_settings_channel_description", text: draftValue(current, $profileDraft, \.description), axis: .vertical)
            Button("common_save") { send("profile", changes, reload: true) { profileDraft = nil } }
                .disabled(title.isEmpty || title.utf16.count > 120 || description.utf16.count > 1000 || changes.isEmpty)
        }
    }

    private var members: some View {
        let roster = Set(details?.members ?? [])
        return Section("teams_members") {
            ForEach(workspace.directory.filter { roster.contains($0.uid) }) { member in
                HStack {
                    Text(member.displayName)
                    Spacer()
                    if member.uid != workspace.uid, member.role != "owner", team.role == "owner" || details?.grants?[member.uid]?.protectsMember != true {
                        Button("teams_remove", role: .destructive) {
                            remove = Removal(member: member, generation: conversation.channelGeneration(for: member.uid),
                                             actorGeneration: conversation.channelGeneration(for: authority.uid))
                        }.buttonStyle(.borderless)
                    }
                }
            }
        }
    }

    private func access(_ row: TeamDirectoryChannel) -> some View {
        let current = ChannelAccessFields(visibility: row.visibility, admission: row.admission)
        let baseline = accessDraft?.baseline ?? current
        let fields = accessDraft?.values ?? current
        var changes: [String: Any] = [:]
        if fields.visibility != baseline.visibility { changes["visibility"] = fields.visibility }
        if fields.admission != baseline.admission { changes["admission"] = fields.admission }
        return Section("teams_settings_duty_access") {
            Picker("teams_settings_channel_visibility", selection: draftValue(current, $accessDraft, \.visibility)) {
                Text("teams_settings_channel_directory").tag("directory")
                Text("teams_settings_channel_invite_only").tag("invite")
            }
            Picker("teams_settings_channel_admission", selection: draftValue(current, $accessDraft, \.admission)) {
                Text("teams_settings_channel_join_direct").tag("direct")
                Text("teams_settings_channel_join_approval").tag("approval")
            }
            Button("common_save") { send("access", changes, reload: true) { accessDraft = nil } }.disabled(changes.isEmpty)
        }
    }

    private var applications: some View {
        Section("teams_settings_duty_approve") {
            Button("teams_settings_refresh") { perform { await loadApplications() } }
            if approvals.pageCount > 0 && approvals.rows.isEmpty && approvals.nextCursor == nil { Text("teams_settings_no_applications") }
            ForEach(approvals.rows) { row in
                if let uid = row.uid {
                    VStack(alignment: .leading) {
                        Text(row.displayName ?? uid)
                        if let name = row.inviteName { Text(name).foregroundStyle(.secondary) }
                        HStack {
                            Button("teams_settings_approve") { send("decide", ["uid": uid, "applicationId": row.id, "approve": true, "actorChannelGeneration": conversation.channelGeneration(for: authority.uid)], reload: true) }
                                .accessibilityLabel(Text("teams_settings_approve") + Text(" ") + Text(row.displayName ?? uid))
                            Button("teams_settings_reject", role: .destructive) { send("decide", ["uid": uid, "applicationId": row.id, "approve": false, "actorChannelGeneration": conversation.channelGeneration(for: authority.uid)], reload: true) }
                                .accessibilityLabel(Text("teams_settings_reject") + Text(" ") + Text(row.displayName ?? uid))
                        }.buttonStyle(.borderless)
                    }
                }
            }
            if let cursor = approvals.nextCursor {
                Button("teams_live_load_more") { perform { await loadApplications(after: cursor) } }
                    .disabled(approvals.loading)
            }
        }
    }

    private var invites: some View {
        Section("teams_settings_channel_invite_links") {
            NativeInviteOptions(name: $inviteName, uses: $uses, ttl: $ttl)
            Button("teams_invite_create") {
                guard let payload = invitePayload else { return }
                let id: String
                if let attempt = inviteAttempt, attempt.payload == payload { id = attempt.id } else { id = UUID().uuidString }
                inviteAttempt = (payload, id)
                send("createInvite", ["name": payload.name, "requestId": id, "maxUses": payload.maxUses, "ttlSeconds": payload.ttl], reload: true) {
                    inviteName = ""; inviteAttempt = nil
                }
            }.disabled(invitePayload == nil)
            ForEach(inviteRows) { link in
                VStack(alignment: .leading) {
                    Text(link.name).font(.headline)
                    Text("\(link.uses)/\(link.maxUses) · \(link.expiresAt)").foregroundStyle(.secondary)
                    if link.revoked { Text("teams_revoked") }
                    else if link.uses < link.maxUses,
                            let url = ChannelInviteIntent(team: team.id, conversation: conversation.id, code: link.code).url {
                        ExpiringInviteControls(expiresAt: link.expiresAt) {
                            Button("teams_invite_share", systemImage: "square.and.arrow.up") {
                                let current = workspace.messaging?.cache?.conversations.first { $0.id == conversation.id }
                                guard !inviteExpired(link.expiresAt), current?.inviteRevision == details?.inviteRevision,
                                      inviteRows.contains(where: { $0.id == link.id && !$0.revoked && $0.uses < $0.maxUses }) else { return }
                                inviteShared = InviteShareItem(url: url, expiresAt: link.expiresAt)
                            }
                            .disabled(conversation.inviteRevision != details?.inviteRevision)
                            .accessibilityLabel(Text("teams_invite_share") + Text(" ") + Text(link.name))
                            Button("teams_revoke", role: .destructive) { revoke = link }
                                .accessibilityLabel(Text("teams_revoke") + Text(" ") + Text(link.name))
                        }
                    }
                }
            }
            if let nextInviteId {
                Button("teams_live_load_more") { perform { await loadMoreInvites(nextInviteId) } }
            }
        }
    }

    private func postingSection(_ current: ChannelPostingSettings) -> some View {
        let posting = postingDraft?.values ?? current
        let baseline = postingDraft?.baseline ?? current
        let participants = Set(conversation.participants)
        let selected = Set(posting.selected).intersection(participants)
        let people = Dictionary(workspace.directory.map { ("user:" + $0.uid, $0.displayName) }, uniquingKeysWith: { first, _ in first })
        let botNames = Dictionary(bots.map { ("shared_bot:" + $0.sharedBotId, $0.name) }, uniquingKeysWith: { first, _ in first })
        let selection = draftValue(current, $postingDraft, \.selected)
        var changes: [String: Any] = [:]
        if posting.mode != baseline.mode { changes["mode"] = posting.mode }
        if posting.senders != baseline.senders { changes["senders"] = posting.senders }
        if posting.replies != baseline.replies { changes["replies"] = posting.replies }
        if posting.senders == "selected", Set(posting.selected) != Set(baseline.selected) { changes["selected"] = selected.sorted() }
        return Section("teams_settings_channel_posting") {
            Picker("teams_settings_channel_mode", selection: draftValue(current, $postingDraft, \.mode)) {
                Text("drawer_tab_chat").tag("chat"); Text("teams_settings_channel_posts").tag("posts")
            }
            Picker("teams_settings_channel_send_permission", selection: draftValue(current, $postingDraft, \.senders)) {
                Text("teams_settings_channel_all_members").tag("all"); Text("teams_settings_channel_selected_members").tag("selected")
            }
            if posting.senders == "selected" {
                ForEach(conversation.participants, id: \.self) { principal in
                    let uid = String(principal.dropFirst(principal.hasPrefix("user:") ? 5 : 11))
                    let name = people[principal] ?? botNames[principal] ?? uid
                    Toggle(name, isOn: Binding(get: { selected.contains(principal) }, set: { enabled in
                        var next = Set(selection.wrappedValue).intersection(participants)
                        if enabled { next.insert(principal) } else { next.remove(principal) }
                        selection.wrappedValue = next.sorted()
                    }))
                }
            }
            if posting.mode == "posts" {
                Picker("teams_settings_channel_reply_permission", selection: draftValue(current, $postingDraft, \.replies)) {
                    Text("teams_settings_channel_all_members").tag("all"); Text("teams_settings_channel_posters").tag("authors"); Text("teams_settings_channel_replies_closed").tag("none")
                }
            }
            Button("common_save") { send("posting", ["posting": changes], reload: true) { postingDraft = nil } }
                .disabled(changes.isEmpty || (posting.senders == "selected" && selected.isEmpty))
        }
    }

    private func dutyBot(_ bot: TeamBotCard, duties: [String]) -> Bool {
        duties.contains("manageBots") || bot.maintainer.uid == workspace.uid && bot.maintainer.generation == team.generation
    }

    private func load() async {
        guard isCurrent() else { return }
        do {
            let value = try await workspace.channel(team: team, op: "get", fields: ["conversationId": conversation.id])
            try Task.checkCancellation()
            guard isCurrent() else { return }
            guard value.channel != nil else {
                error = "teams_settings_channel_action_failed"
                return
            }
            guard (value.inviteRevision ?? 0) >= (details?.inviteRevision ?? 0) else { return }
            let revisionChanged = details?.inviteRevision != value.inviteRevision
            details = value
            if duties.contains("manageInvites") {
                let first = value.invites ?? []
                if revisionChanged || inviteRows.isEmpty {
                    inviteRows = first
                    nextInviteId = value.nextInviteId
                }
            }
        } catch is CancellationError {} catch { if isCurrent() { self.error = channelError(error) } }
    }

    private func loadApplications(after cursor: String? = nil) async {
        guard duties.contains("approveMembers"), isCurrent() else { return }
        do {
            try await approvals.load(after: cursor, isCurrent: isCurrent) { after in
                var fields = ["conversationId": conversation.id]
                fields["cursor"] = after
                return try await workspace.channel(team: team, op: "applications", fields: fields)
            }
        } catch is CancellationError {} catch { if isCurrent() { self.error = channelError(error) } }
    }

    private func loadMoreInvites(_ cursor: String) async {
        guard duties.contains("manageInvites"), isCurrent() else { return }
        let inviteRevision = details?.inviteRevision
        do {
            let value = try await workspace.channel(team: team, op: "listInvites",
                fields: ["conversationId": conversation.id, "afterInviteId": cursor])
            try Task.checkCancellation()
            guard isCurrent(), details?.inviteRevision == inviteRevision else { return }
            var seen = Set(inviteRows.map(\.id))
            inviteRows += (value.invites ?? []).filter { seen.insert($0.id).inserted }
            nextInviteId = value.nextInviteId
        } catch is CancellationError {} catch { if isCurrent() { self.error = channelError(error) } }
    }

    private func perform(_ block: @escaping () async -> Void) {
        guard !busy, isCurrent() else { return }
        busy = true; error = nil
        operation = Task {
            defer { busy = false; operation = nil }
            await block()
        }
    }

    private func send(_ action: String, _ fields: [String: Any], reload: Bool = false, saved: @escaping () -> Void = {}) {
        var request = fields
        request["conversationId"] = conversation.id
        if request["actorChannelGeneration"] == nil { request["actorChannelGeneration"] = authority.admission }
        perform {
            do {
                let result = try await workspace.channel(team: team, op: action, fields: request)
                try Task.checkCancellation()
                guard isCurrent() else { return }
                if result.blockedBy?.isEmpty == false {
                    error = "teams_settings_channel_bot_dependency"
                    return
                }
                saved()
                if reload && needsDetails { await load() }
                if action == "decide" { await loadApplications() }
            } catch is CancellationError {} catch { if isCurrent() { self.error = channelError(error) } }
        }
    }
}

struct NativeInviteOptions: View {
    @Binding var name: String
    @Binding var uses: Int
    @Binding var ttl: Int
    var body: some View {
        TextField("teams_settings_invite_name", text: $name)
        Stepper(value: $uses, in: 1...50) { HStack { Text("teams_uses"); Spacer(); Text(uses, format: .number) } }
        Picker("teams_expiry", selection: $ttl) {
            Text("teams_hour").tag(3600); Text("teams_day").tag(86400); Text("teams_week").tag(604800)
        }
    }
}

private func inviteExpiry(_ value: String) -> Date? {
    (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ??
        (try? Date(value, strategy: Date.ISO8601FormatStyle()))
}

func inviteExpired(_ value: String) -> Bool { inviteExpiry(value).map { $0 <= Date() } ?? true }

struct InviteShareItem: Identifiable {
    let id = UUID()
    let url: URL
    let expiresAt: String

    func waitUntilExpired() async -> Bool {
        if let deadline = inviteExpiry(expiresAt) {
            do {
                let interval = max(0, deadline.timeIntervalSinceNow)
                try await Task.sleep(for: .seconds(interval))
            } catch { return false }
        }
        return !Task.isCancelled
    }
}

struct ExpiringInviteControls<Content: View>: View {
    let expiresAt: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        let now = Date()
        if let expiry = inviteExpiry(expiresAt), expiry > now {
            TimelineView(.explicit([now, expiry])) { _ in
                if inviteExpired(expiresAt) { Text("teams_settings_invite_expired") }
                else { content() }
            }
        } else { Text("teams_settings_invite_expired") }
    }
}

struct ChannelInviteIntent: Identifiable, Equatable {
    let team: String
    let conversation: String
    let code: String
    var id: String { code }

    static func parse(_ raw: String, origin: URL = TeamsApiOrigin.url, scheme: String = TeamInvitation.nativeScheme) -> Self? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: text), parts.user == nil, parts.password == nil, parts.fragment == nil else { return nil }
        if TeamInvitation.matches(parts, origin: origin), parts.path == "/teams/join" {
            let keys = ["channelTeam": "team", "channel": "conversation", "channelCode": "code"]
            guard let items = parts.queryItems, items.count == keys.count, Set(items.map(\.name)) == Set(keys.keys) else { return nil }
            parts.path = "/open/team/join-channel"
            parts.queryItems = items.compactMap { item in keys[item.name].map { URLQueryItem(name: $0, value: item.value) } }
        }
        guard let url = parts.url, let target = CanonicalDeepLink.parse(url, teamOrigin: origin, teamScheme: scheme),
              target.route == "team/join-channel", let team = target.params["team"], let conversation = target.params["conversation"],
              let code = target.params["code"] else { return nil }
        return Self(team: team, conversation: conversation, code: code)
    }

    var url: URL? { url(for: TeamsApiOrigin.url) }

    func url(for origin: URL) -> URL? {
        var value = URLComponents(url: origin.appendingPathComponent("open/team/join-channel"), resolvingAgainstBaseURL: false)
        value?.queryItems = [URLQueryItem(name: "team", value: team), URLQueryItem(name: "conversation", value: conversation), URLQueryItem(name: "code", value: code)]
        return value?.url
    }
}

struct NativeChannelInvitation: View {
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(FriendsWorkspace.self) private var friends
    let invite: ChannelInviteIntent
    let teamCode: String
    let isCurrent: () -> Bool
    let activate: (String) -> Void
    let open: (String, String) -> Void
    let close: () -> Void
    @State private var info: ChannelSettingsResult?
    @State private var status: String?
    @State private var error: LocalizedStringKey?
    @State private var busy = false
    @State private var previewing = false
    @State private var refreshRevision = 0
    @State private var resolvedRefresh = 0
    @State private var joinAttempt: (generation: Int, channelGeneration: Int, id: String)?
    @State private var independentCode = ""
    @State private var teamJoinAttempt: (code: String, id: String)?
    @State private var waitingForChannel = false
    @State private var operation: Task<Void, Never>?
    @State private var needsContinue = false
    private var team: TeamSummary? { workspace.teams.first(where: { $0.id == invite.team }) }
    private var offer: TeamOffer? {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return friends.offers.first { $0.teamId == invite.team && $0.expiresAtMs > now }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error { Text(error).foregroundStyle(.red) }
                if team == nil {
                    Text("teams_settings_channel_team_required")
                    if let offer {
                        Button("friends_offer_join") { operation = Task { await joinTeam(offer: offer) } }.disabled(busy)
                    }
                    TextField("teams_invite_input", text: $independentCode)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().privacySensitive()
                    Button("teams_join") { operation = Task { await joinTeam(offer: nil) } }
                        .disabled(busy || TeamInvitation.code(independentCode) == nil)
                } else if needsContinue {
                    Button("teams_settings_resume_channel_invite") { needsContinue = false; refreshRevision += 1 }.disabled(busy)
                }
                if !needsContinue, let channel = info?.channel {
                    Text(channel.title).font(.headline)
                    if !channel.description.isEmpty { Text(channel.description) }
                    if let status, status != "joined" { Text(applicationStatus(status)) }
                    if status != "pending" {
                        Button(info?.joined == true ? "teams_settings_open_channel" : channel.admission == "approval" ? "teams_settings_request_channel" : "teams_settings_channel_join") {
                            operation = Task { await join() }
                        }.disabled(busy || previewing)
                    }
                }
                if waitingForChannel { ProgressView("teams_loading") }
                Button("teams_settings_refresh") { refreshRevision += 1 }.disabled(busy || previewing)
            }
            .navigationTitle("teams_settings_channel_join")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("common_close", action: close) } }
            .onDisappear { operation?.cancel() }
            .onChange(of: teamCode, initial: true) { _, code in if !code.isEmpty { independentCode = code } }
            .task(id: "\(workspace.uid ?? ""):\(team?.generation ?? 0):\(refreshRevision)") {
                guard isCurrent() else { return }
                previewing = true
                defer { if !Task.isCancelled { previewing = false } }
                if refreshRevision != resolvedRefresh {
                    resolvedRefresh = refreshRevision
                    await workspace.refresh()
                }
                if !Task.isCancelled, !needsContinue { await preview() }
            }
            .task(id: info?.nextRefreshAt) {
                guard let expiry = info?.nextRefreshAt else { return }
                do { try await Task.sleep(for: .seconds(max(0.1, expiry / 1000 - Date().timeIntervalSince1970))) } catch { return }
                if !Task.isCancelled, !busy, !needsContinue { refreshRevision += 1 }
            }
        }
    }

    private func joinTeam(offer: TeamOffer?) async {
        guard !busy, isCurrent() else { return }
        busy = true; error = nil
        defer { busy = false }
        var joined = false
        if let offer {
            joined = await friends.acceptOffer(offer)
            if joined { await workspace.refresh() }
        } else if let code = TeamInvitation.code(independentCode) {
            let id = teamJoinAttempt.flatMap { $0.code == code ? $0.id : nil } ?? UUID().uuidString
            teamJoinAttempt = (code, id)
            joined = await workspace.execute(["action": "join", "code": code, "requestId": id, "expectedTeamId": invite.team])
            if joined || workspace.error != "SERVICE_UNAVAILABLE" { teamJoinAttempt = nil }
        }
        guard isCurrent(), !Task.isCancelled else { return }
        if joined || team != nil {
            needsContinue = true
            info = nil; status = nil
        } else {
            error = LocalizedStringKey(TeamsErrors.key(workspace.error))
        }
    }

    private func preview() async {
        error = nil; info = nil; status = nil
        guard let team, let uid = workspace.uid, isCurrent() else { return }
        do {
            let result = try await workspace.channel(team: team, op: "preview", fields: ["conversationId": invite.conversation, "code": invite.code])
            try Task.checkCancellation()
            guard isCurrent(), workspace.uid == uid, self.team?.generation == team.generation else { return }
            info = result; status = result.status
            if result.status == "rejected" || result.status == "invalid" { joinAttempt = nil }
        } catch is CancellationError {} catch { if isCurrent() { self.error = channelError(error) } }
    }

    private func join() async {
        guard !busy, !previewing, let team, let uid = workspace.uid, isCurrent() else { return }
        busy = true; error = nil
        defer { busy = false; waitingForChannel = false }
        do {
            let mode = info?.channelGeneration ?? info?.channel?.channelGeneration ?? 0
            var joined = info?.joined == true
            var generation: Int? = joined ? mode : nil
            if !joined {
                let requestId = joinAttempt.flatMap { $0.generation == team.generation && $0.channelGeneration == mode ? $0.id : nil } ?? UUID().uuidString
                joinAttempt = (team.generation, mode, requestId)
                let result = try await workspace.channel(team: team, op: "join", fields: ["conversationId": invite.conversation,
                    "code": invite.code, "requestId": requestId, "channelGeneration": mode])
                joinAttempt = nil
                guard isCurrent(), workspace.uid == uid, self.team?.generation == team.generation, !Task.isCancelled else { return }
                status = result.status
                joined = result.status == "joined"
                generation = result.channelGeneration
            }
            guard joined, isCurrent() else { return }
            activate(team.id)
            waitingForChannel = true
            if await workspace.confirmChannelAccess(team: team, conversationId: invite.conversation, channelGeneration: generation, isCurrent: {
                isCurrent() && workspace.uid == uid
            }) { open(team.id, invite.conversation) }
        } catch is CancellationError {
        } catch {
            if let code = (error as? TeamMessageFailure)?.code, code != "SERVICE_UNAVAILABLE" { joinAttempt = nil }
            if isCurrent() { self.error = channelError(error) }
        }
    }
}
