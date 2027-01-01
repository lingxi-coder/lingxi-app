import SwiftUI

struct PersonalBotTeamAction: View {
    let bot: PersonalBotRow
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(AppNavigationModel.self) private var navigation
    @State private var presenting = false
    @State private var backgroundOwner: String?
    @State private var backgroundReadFailed = false

    var body: some View {
        Button { presenting = true } label: {
            Label("local_bot_team_action", systemImage: "person.2")
        }
        .accessibilityIdentifier("bots.local.team")
        .sheet(isPresented: $presenting) {
            CommunityTerms(onDecline: { presenting = false }) {
                NavigationStack {
                    List {
                        if let uid = FirebaseAccount.shared.user?.uid {
                            #if canImport(harness_runtimeFFI)
                            if backgroundOwner == uid {
                                Button("local_bot_background_disable_all") { disableBackground(uid: uid) }
                                    .accessibilityIdentifier("bots.local.team.background.disableAll")
                            }
                            if backgroundReadFailed {
                                Text("local_bot_team_error").foregroundStyle(.red)
                                Button("local_bot_team_retry") { refreshBackground() }
                            }
                            #endif
                            if workspace.uid != uid || workspace.loading {
                                ProgressView("local_bot_team_loading")
                            } else if workspace.teams.isEmpty {
                                Text(LocalizedStringKey(workspace.loadError.isEmpty ? "local_bot_team_no_teams" : "local_bot_team_error"))
                                Button("local_bot_team_retry") { Task { await workspace.refresh() } }
                            } else {
                                Section("local_bot_team_select") {
                                    ForEach(workspace.teams) { team in
                                        NavigationLink {
                                            PersonalBotTeamEditor(bot: bot, team: team, uid: uid)
                                                .id("\(uid).\(team.id).\(team.generation)")
                                        } label: {
                                            Text(verbatim: team.name)
                                        }
                                    }
                                }
                            }
                        } else {
                            Text("local_bot_team_sign_in")
                            Button("remote_sign_in") {
                                presenting = false
                                navigation.showSettings(.account, origin: .bots)
                            }
                        }
                    }
                    #if canImport(harness_runtimeFFI)
                    .onAppear { refreshBackground() }
                    .onChange(of: FirebaseAccount.shared.user?.uid) { _, _ in refreshBackground() }
                    #endif
                    .navigationTitle("local_bot_team_title")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("common_close") { presenting = false }
                        }
                    }
                    .refreshable { await workspace.refresh() }
                }
                .id(workspace.uid)
            }
        }
    }

    #if canImport(harness_runtimeFFI)
    // Revocation is local and remains available while the roster is loading
    // or a cold start has no network connection.
    private func refreshBackground() {
        backgroundOwner = nil
        backgroundReadFailed = false
        guard let uid = FirebaseAccount.shared.user?.uid else { return }
        do {
            if try PersonalBotTeamBindings.hasBackgroundHost(uid: uid, projectID: bot.id) { backgroundOwner = uid }
        } catch { backgroundReadFailed = true }
    }

    private func disableBackground(uid: String) {
        do {
            try PersonalBotTeamBindings.disableBackground(uid: uid, projectID: bot.id)
            backgroundOwner = nil
            backgroundReadFailed = false
        } catch { backgroundReadFailed = true }
    }
    #endif
}

private struct PersonalBotDirectoryPage: Decodable {
    let bots: [TeamBotCard]
    let nextCursor: String?
}

private extension TeamMember {
    var botMemberRef: TeamMemberRef { .init(uid: uid, generation: generation) }
}

struct PersonalBotTeamEditor: View {
    let bot: PersonalBotRow
    let team: TeamSummary
    let uid: String
    @Environment(TeamsWorkspace.self) private var workspace
    @Environment(ProjectStore.self) private var projects
    @State private var members: [TeamMember] = []
    @State private var roster = Set<TeamMemberRef>()
    @State private var cards: [TeamBotCard] = []
    @State private var selectedID = ""
    @State private var inspectingLog: TeamBotCard?
    @State private var deniedLogs = Set<String>()
    @State private var local: PersonalBotTeamBinding?
    @State private var draft = PersonalBotTeamDraft()
    @State private var consent: Consent?
    @State private var ready = false
    @State private var busy = false
    @State private var error: LocalizedStringKey?
    @State private var completed = false
    @State private var confirm: Operation?
    @State private var operation: Task<Void, Never>?

    private struct Consent {
        let route: AISharingRoute
        let epoch: String
    }

    private enum Operation {
        case publish(PersonalBotTeamDraft)
        case pause, revoke, enableBackground
        func question(friend: Bool) -> LocalizedStringKey {
            switch self {
            case .publish: friend ? "local_bot_friend_confirm" : "local_bot_team_confirm_publish"
            case .pause: friend ? "local_bot_friend_confirm_pause" : "local_bot_team_confirm_pause"
            case .revoke: "local_bot_team_confirm_revoke"
            case .enableBackground: friend ? "local_bot_friend_background_confirm" : "local_bot_background_confirm"
            }
        }
    }

    private var friend: Bool { team.id.hasPrefix("f_") }
    private func label(_ teamLabel: LocalizedStringKey, _ friendLabel: LocalizedStringKey) -> LocalizedStringKey {
        friend ? friendLabel : teamLabel
    }
    private var owner: TeamMemberRef { .init(uid: uid, generation: team.generation) }
    private var owned: [TeamBotCard] { cards.filter { $0.maintainer == owner && $0.instanceId == bot.id } }
    private var current: TeamBotCard? { owned.first { $0.id == selectedID } }
    private var peers: [TeamBotCard] { cards.filter { $0.id != selectedID && $0.state == "published" } }
    private var editable: Bool {
        guard let current else { return owned.isEmpty }
        return local?.mayEdit(current) == true
    }
    private var requiredResources: [String] { PersonalBotTeamPublication.missingTeamResources(bot.profile.market) }
    private var resourcesBound: Bool { TeamBotDocument.covers(draft.documents, required: requiredResources) }
    private var validModel: Bool {
        let model = bot.profile.model
        return PersonalBotTeamDraft.validModel(model) && ProviderRepository.shared.pickerModels([model]).eligible.contains(model)
    }
    private var publishLabel: LocalizedStringKey { current == nil ? "local_bot_team_publish" : "local_bot_team_republish" }
    private var stillOwned: Bool {
        workspace.hasBotMembership(uid: uid, teamID: team.id, generation: team.generation) && (!friend || workspace.pair != nil)
            && projects.projects.contains { $0.id == bot.id && $0.record.personalBot == bot.profile && $0.record.name == bot.project.record.name }
    }

    var body: some View {
        Form {
            if !stillOwned {
                Text(label("local_bot_team_conflict", "local_bot_friend_conflict"))
            } else {
                if let error {
                    Section {
                        Text(error).foregroundStyle(.red)
                        Button("local_bot_team_retry") { run { try await load() } }
                        #if canImport(harness_runtimeFFI)
                        if !ready, local?.hostsInBackground == true {
                            Button("local_bot_background_disable") { setBackground(false) }
                        }
                        #endif
                    }
                } else if completed {
                    Label(label("local_bot_team_saved", "local_bot_friend_saved"), systemImage: "checkmark")
                }
                if busy { ProgressView() }
                if ready {
                    summary
                    #if canImport(harness_runtimeFFI)
                    if let local, let current, current.state == "published", local.mayEdit(current),
                       local.enabled && !local.pending, local.covers(bot.profile.market) || local.hostsInBackground {
                        backgroundSettings(local)
                    }
                    #endif
                    if !editable {
                        Text(label("local_bot_team_other_host", "local_bot_friend_other_host"))
                    } else if !validModel {
                        Text("local_bot_team_model_required")
                    } else {
                        fields
                    }
                }
            }
        }
        .navigationTitle(team.name)
        .navigationBarTitleDisplayMode(.inline)
        .disabled(busy)
        .interactiveDismissDisabled(busy)
        .task { run { try await load() } }
        .onDisappear { operation?.cancel() }
        .sheet(item: $inspectingLog) { card in
            NavigationStack {
                TeamTriageLogView(bot: card, read: { [workspace, uid, teamID = team.id, generation = team.generation] cursor, limit in
                    var payload: [String: Any] = ["sharedBotId": card.sharedBotId, "limit": limit]
                    if let cursor { payload["cursor"] = cursor }
                    return try await workspace.personalBotCommand(uid: uid, teamID: teamID, generation: generation,
                                                                  action: "listTriage", payload: payload)
                }, onDenied: { deniedLogs.insert($0) })
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("common_close") { inspectingLog = nil }
                    }
                }
            }
        }
        .confirmationDialog(confirm?.question(friend: friend) ?? "local_bot_team_title",
            isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }),
            titleVisibility: .visible, presenting: confirm) { choice in
            switch choice {
            case .publish(let reviewed):
                Button(publishLabel) { run { try await publish(reviewed) } }
            case .pause:
                Button("local_bot_team_pause", role: .destructive) { run { try await stop(revoke: false) } }
            case .revoke:
                Button("local_bot_team_revoke", role: .destructive) { run { try await stop(revoke: true) } }
            case .enableBackground:
                #if canImport(harness_runtimeFFI)
                Button("local_bot_background_enabled") { setBackground(true) }
                #else
                EmptyView()
                #endif
            }
            Button("common_cancel", role: .cancel) {}
        } message: { action in
            if case .publish(let reviewed) = action, !reviewed.documents.isEmpty {
                Text("bot_team_docs_review") + Text(verbatim: "\n" + reviewed.documents.map(\.name).joined(separator: " · "))
            }
        }
    }

    #if canImport(harness_runtimeFFI)
    private func backgroundSettings(_ binding: PersonalBotTeamBinding) -> some View {
        Section {
            Toggle("local_bot_background_enabled", isOn: Binding(get: { binding.hostsInBackground }, set: { value in
                if value { confirm = .enableBackground }
                else { setBackground(false) }
            }))
            .accessibilityIdentifier("bots.local.team.background")
        } footer: {
            VStack(alignment: .leading) {
                Text("local_bot_background_hint")
                Text("local_bot_background_locked")
            }
        }
    }

    private func setBackground(_ enabled: Bool) {
        do {
            guard !busy, stillOwned, let local,
                  let previous = try PersonalBotTeamBindings.lookup(uid: uid, team: team, projectID: bot.id),
                  previous.deploymentID == local.deploymentID else {
                throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT")
            }
            if enabled {
                guard let current, current.state == "published", previous.mayEdit(current), validModel,
                      PersonalBotTeamBindings.authorized(previous, projects: projects.projects, teams: workspace.teams,
                                                         friends: workspace.botFriendPairs)
                else { throw CancellationError() }
                try MobileTeamBotBackground.shared.requestWake()
            }
            var next = previous
            next.backgroundEnabled = enabled
            try PersonalBotTeamBindings.replace(previous, with: next)
            self.local = next
            completed = true
            if ready { error = nil }
        } catch {
            self.error = enabled ? "local_bot_background_unavailable" : "local_bot_team_error"
        }
    }
    #endif

    private var summary: some View {
        Section {
            Text(verbatim: bot.project.record.name).font(.headline)
            if !bot.profile.description.isEmpty { Text(verbatim: bot.profile.description) }
            if owned.count > 1 {
                Picker("local_bot_team_action", selection: $selectedID) {
                    ForEach(owned) { card in Text(verbatim: card.name + " · " + String(card.id.prefix(8))).tag(card.id) }
                }
                .onChange(of: selectedID) { _, _ in resetDraft() }
            }
            if let current {
                if let local, local.canReadTriage(current), !deniedLogs.contains(current.id) {
                    Button { inspectingLog = current } label: {
                        Label("teams_triage_title", systemImage: "clock.arrow.circlepath")
                    }.accessibilityIdentifier("bots.team.triage")
                }
                if current.state == "published" {
                    Text(LocalizedStringKey(current.ready ? "local_bot_team_published" : "local_bot_team_offline"))
                    Button("local_bot_team_pause") { confirm = .pause }
                } else { Text("local_bot_team_paused") }
                if !friend { Button("local_bot_team_revoke", role: .destructive) { confirm = .revoke } }
            } else { Text("local_bot_team_new").foregroundStyle(.secondary) }
        } footer: { Text(label("local_bot_team_privacy", "local_bot_friend_privacy")) }
    }

    @ViewBuilder private var fields: some View {
        Section(label("local_bot_team_role", "local_bot_friend_role")) {
            TextField(label("local_bot_team_role_hint", "local_bot_friend_role_hint"), text: $draft.role, axis: .vertical)
                .lineLimit(3...12).accessibilityIdentifier("bots.local.team.role")
            Text(verbatim: bot.profile.model).font(.caption).foregroundStyle(.secondary)
        }
        TeamBotDocumentsView(documents: $draft.documents)
        Section {
            ForEach(draft.examples.indices, id: \.self) { index in
                TextField("local_bot_team_example", text: $draft.examples[index], axis: .vertical)
                    .lineLimit(1...5)
                    .accessibilityIdentifier("bots.local.team.example.\(index)")
            }
        } header: { Text("local_bot_market_examples") }
          footer: { Text("local_bot_team_examples_hint") }
        if !friend { audience }
        Section("local_bot_team_quotas") {
            quota(label("local_bot_team_quota_team", "local_bot_friend_quota"), $draft.teamDaily)
            quota("local_bot_team_quota_member", $draft.memberDaily)
            quota("local_bot_team_quota_bot", $draft.botDaily)
        }
        if !friend {
            BotReplySettings(value: $draft.autoReply)
            if let rules = Binding($draft.autoReply) {
                BotDecisionSettings(uid: uid, team: team.id, bot: bot.id, generation: team.generation, selection: rules.decision)
            }
            Section {
                Toggle("bot_team_audio", isOn: Binding(get: { draft.replyVoice != nil }, set: {
                    draft.replyVoice = $0 ? bot.profile.voice?.teamSnapshot : nil
                })).disabled(bot.profile.voice?.teamEligible != true)
            } footer: {
                if bot.profile.voice?.teamEligible == true { Text("bot_team_audio_hint") }
                else { Text("bot_team_audio_setup") }
            }
            delegation
        }
        Section {
            Toggle(label("local_bot_team_consent", "local_bot_friend_consent"), isOn: Binding(get: { consent != nil }, set: { requested in
                consent = nil
                guard requested else { return }
                run {
                    let route = PersonalBotTeamBindings.route(model: bot.profile.model)
                    guard await SafetyConsent.shared.request(route), stillOwned else {
                        throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED")
                    }
                    consent = Consent(route: route, epoch: SafetyConsent.shared.outboxEpoch)
                }
            }))
            let valid = resourcesBound && draft.valid(roster: roster, peers: Set(peers.map(\.id)))
            if !valid, consent != nil {
                if !resourcesBound || !TeamBotDocument.valid(draft.documents, role: draft.role) { Text("bot_team_docs_invalid") }
                else if !draft.everyone && draft.members.isEmpty { Text("local_bot_team_member_required") }
                else { Text(label("local_bot_team_invalid", "local_bot_friend_invalid")) }
            }
            Button(publishLabel) { confirm = .publish(draft) }
                .disabled(consent == nil || !valid)
                .accessibilityIdentifier("bots.local.team.publish")
        }
    }

    private var audience: some View {
        Section("local_bot_team_audience") {
            Picker("local_bot_team_audience", selection: $draft.everyone) {
                Text("local_bot_team_listed").tag(false)
                Text("local_bot_team_everyone").tag(true)
            }
            if !draft.everyone {
                ForEach(members, id: \.botMemberRef) { member in
                    let ref = member.botMemberRef
                    Toggle(isOn: Binding(get: { draft.selectedMembers.contains(ref) }, set: { selected in
                        guard roster.contains(ref) else { return }
                        draft.setMember(ref, selected: selected)
                    })) { Text(verbatim: member.displayName.isEmpty ? member.uid : member.displayName) }
                    .disabled(draft.members.count >= PersonalBotTeamDraft.maxMembers && !draft.selectedMembers.contains(ref))
                }
            }
        }
    }

    @ViewBuilder private var delegation: some View {
        Section("local_bot_team_accept") {
            Picker("local_bot_team_accept", selection: $draft.acceptDelegation) {
                Text("local_bot_team_none").tag("none")
                Text("local_bot_team_all_bots").tag("team_bots")
                Text("local_bot_team_listed_bots").tag("listed")
            }
            if draft.acceptDelegation == "listed" { peerList($draft.acceptFrom) }
        }
        Section {
            peerList($draft.delegateTo)
            if !draft.delegateTo.isEmpty { quota("local_bot_team_daily", $draft.delegationDaily) }
        } header: { Text("local_bot_team_outgoing") }
          footer: { Text("local_bot_team_delegation_hint") }
    }

    @ViewBuilder private func peerList(_ selected: Binding<Set<String>>) -> some View {
        if peers.isEmpty { Text("local_bot_team_no_peers").foregroundStyle(.secondary) }
        ForEach(peers) { card in
            Toggle(isOn: Binding(get: { selected.wrappedValue.contains(card.id) }, set: { enabled in
                if enabled { selected.wrappedValue.insert(card.id) }
                else { selected.wrappedValue.remove(card.id) }
            })) { Text(verbatim: card.name) }
        }
    }

    private func quota(_ title: LocalizedStringKey, _ text: Binding<String>) -> some View {
        LabeledContent(title) {
            TextField(title, text: text).keyboardType(.numberPad).multilineTextAlignment(.trailing)
        }
    }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        completed = false
        error = nil
        operation = Task { @MainActor in
            defer { busy = false; operation = nil }
            do { try await work() }
            catch is CancellationError {}
            catch let failure as TeamMessageFailure {
                switch failure.code {
                case "BOT_REVISION_CONFLICT", "INPUT_REVISION_CONFLICT", "STALE_MEMBERSHIP", "MAINTAINER_REQUIRED":
                    error = label("local_bot_team_conflict", "local_bot_friend_conflict")
                case "AI_CONSENT_REQUIRED": error = "teams_error_ai_consent_required"
                case "RESOURCE_BINDING_REQUIRED": error = label("local_bot_team_required_resources", "local_bot_friend_required_resources")
                default: error = "local_bot_team_error"
                }
            } catch { self.error = "local_bot_team_error" }
        }
    }

    private func load() async throws {
        ready = false
        // Revoking this device's background grant does not depend on a
        // successful roster/directory refresh.
        local = try PersonalBotTeamBindings.lookup(uid: uid, team: team, projectID: bot.id)
        let roster = try await workspace.personalBotRoster(uid: uid, team: team)
        try await reconcilePending()
        var directory: [TeamBotCard] = []
        var cursor: String?
        var seen = Set<String>()
        repeat {
            let page: PersonalBotDirectoryPage = try await workspace.personalBotCommand(uid: uid, teamID: team.id,
                generation: team.generation, action: "listSharedBots", payload: cursor.map { ["after": $0] } ?? [:])
            directory.append(contentsOf: page.bots)
            cursor = page.nextCursor
            if let cursor, !seen.insert(cursor).inserted { throw TeamMessageFailure(code: "INVALID_DATA") }
        } while cursor != nil
        guard stillOwned else { throw TeamMessageFailure(code: "STALE_MEMBERSHIP") }
        members = roster
        self.roster = Set(roster.map(\.botMemberRef))
        cards = TeamBotMemberRules.directory(directory)
        local = try PersonalBotTeamBindings.lookup(uid: uid, team: team, projectID: bot.id)
        selectedID = owned.first(where: { $0.id == local?.sharedBotID })?.id ?? owned.first?.id ?? ""
        resetDraft()
        ready = true
    }

    private func resetDraft() {
        let recover = current == nil && local?.pending == true
        let role = recover || local?.sharedBotID == current?.id ? local?.role ?? "" : ""
        draft = PersonalBotTeamDraft(card: current, role: role, friend: friend)
        let prior = recover || local?.sharedBotID == current?.id ? local?.materials ?? [] : []
        draft.documents = TeamBotDocument.editable(prior, required: requiredResources)
        if !friend && (recover || local?.sharedBotID == current?.id) {
            draft.autoReply = local?.autoReply
            if local?.replyVoice == bot.profile.voice?.teamSnapshot { draft.replyVoice = local?.replyVoice }
        }
        draft.members.removeAll { !roster.contains($0) }
        let available = Set(peers.map(\.id))
        draft.acceptFrom.formIntersection(available)
        draft.delegateTo.formIntersection(available)
        consent = nil
    }

    private func reconcilePending() async throws {
        guard let change = try PersonalBotTeamBindings.pending(uid: uid, team: team, projectID: bot.id) else { return }
        let page: PersonalBotDirectoryPage = try await workspace.personalBotCommand(uid: uid, teamID: team.id,
            generation: team.generation, action: "listSharedBots", payload: ["sharedBotId": change.binding.sharedBotID])
        guard stillOwned else { throw TeamMessageFailure(code: "STALE_MEMBERSHIP") }
        if change.canRecover(from: page.bots.first) {
            // Revision already advanced. Only the exact previous command can
            // return its authenticated receipt without mutating that revision.
            try await submit(change, replay: true)
        } else {
            try PersonalBotTeamBindings.rejectUncommitted(change)
        }
    }

    private func submit(_ change: PersonalBotTeamMutation, replay: Bool = false) async throws {
        try await PersonalBotTeamBindings.submit(change, replay: replay) {
            try await workspace.personalBotCommand(uid: uid, teamID: team.id, generation: team.generation,
                action: change.action.rawValue, payload: change.payload(), commandID: change.id) {
                guard stillOwned, try PersonalBotTeamBindings.pending(uid: uid, team: team, projectID: bot.id) == change
                else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
                if change.action == .publish && !replay {
                    let binding = change.binding
                    guard binding.covers(bot.profile.market),
                          SafetyConsent.shared.permitsQueued(digest: binding.consentDigest, epoch: binding.consentEpoch),
                          PersonalBotTeamBindings.route(model: binding.model).digest == binding.consentDigest
                    else { throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED") }
                }
            }
        }
    }

    private func publish(_ draft: PersonalBotTeamDraft) async throws {
        guard self.draft == draft, resourcesBound else { throw TeamMessageFailure(code: "RESOURCE_BINDING_REQUIRED") }
        guard draft.replyVoice == nil || draft.replyVoice == bot.profile.voice?.teamSnapshot,
              stillOwned, validModel, editable, let consent else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        let route = consent.route, epoch = consent.epoch
        guard SafetyConsent.shared.permitsQueued(digest: route.digest, epoch: epoch),
              PersonalBotTeamBindings.route(model: bot.profile.model) == route else {
            self.consent = nil
            throw TeamMessageFailure(code: "AI_CONSENT_REQUIRED")
        }
        let prior: TeamBotCard?
        if let current {
            let page: PersonalBotDirectoryPage = try await workspace.personalBotCommand(uid: uid, teamID: team.id,
                generation: team.generation, action: "listSharedBots", payload: ["sharedBotId": current.id])
            guard let card = page.bots.first, card.id == current.id, card.revision == current.revision else {
                throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT")
            }
            prior = card
        } else { prior = nil }
        let previous = try PersonalBotTeamBindings.lookup(uid: uid, team: team, projectID: bot.id)
        guard previous?.deploymentID == local?.deploymentID else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
        let pendingID = previous?.pending == true && previous?.revision == 1 ? previous?.sharedBotID : nil
        let publication = try PersonalBotTeamPublication(uid: uid, teamID: team.id, generation: team.generation,
            projectID: bot.id, name: bot.project.record.name, description: bot.profile.description,
            model: bot.profile.model, profileRevision: bot.profile.revision, hostID: PersonalBotTeamBindings.hostID(uid: uid),
            hostSession: PersonalBotTeamBindings.hostSession(uid: uid),
            sharedBotID: current?.id ?? pendingID ?? UUID().uuidString.lowercased(), expectedRevision: current?.revision ?? 0,
            prior: prior, previousEpoch: previous?.accountEpoch ?? 0,
            draft: draft, roster: roster, peers: Set(peers.map(\.id)), consentDigest: route.digest, consentEpoch: epoch,
            market: bot.profile.market, friendUID: workspace.pair?.friendUID,
            previousDocuments: previous?.materials ?? [])
        let change = try PersonalBotTeamMutation(publishing: publication)
        try PersonalBotTeamBindings.stage(change, replacing: previous)
        ready = false
        try await submit(change)
        try await load()
        completed = true
    }

    private func stop(revoke: Bool) async throws {
        guard stillOwned, !revoke || !friend, let current, current.maintainer == owner, (1..<9_007_199_254_740_991).contains(current.revision)
        else { throw TeamMessageFailure(code: "MAINTAINER_REQUIRED") }
        ready = false
        if let binding = try PersonalBotTeamBindings.lookup(uid: uid, team: team, projectID: bot.id),
           binding.sharedBotID == current.id {
            guard binding.deploymentID == local?.deploymentID else { throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT") }
            let change = try PersonalBotTeamMutation(stopping: binding, revision: current.revision, revoke: revoke)
            try PersonalBotTeamBindings.stage(change, replacing: binding)
            try await submit(change)
        } else {
            // The maintainer can stop a Bot hosted elsewhere. No credentials
            // or waiting tasks for that installation exist in this directory.
            let receipt: PersonalBotTeamReceipt = try await workspace.personalBotCommand(uid: uid, teamID: team.id,
                generation: team.generation, action: revoke ? "deleteSharedBot" : "pauseSharedBot",
                payload: ["sharedBotId": current.id, "expectedRevision": current.revision])
            guard receipt.sharedBotId == current.id, receipt.revision == current.revision + 1 else {
                throw TeamMessageFailure(code: "BOT_REVISION_CONFLICT")
            }
        }
        try await load()
        completed = true
    }
}
