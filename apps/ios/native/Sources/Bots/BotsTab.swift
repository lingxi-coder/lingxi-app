import SwiftUI
import FirebaseAuth

/// Route all local conversation launches through the same owner checks as Code.
struct PersonalBotActions {
    let newChat: @MainActor (ProjectSnapshot) -> Void
    let openChat: @MainActor (ProjectSnapshot, ProjectSessionSummary) -> Void
    let openProject: @MainActor (ProjectSnapshot) -> Void
    var workspaceChat: (@MainActor (String, BotChatFolder) -> Void)? = nil
    var openSchedule: (@MainActor (ProjectSnapshot, String?) -> Void)? = nil
    var loadSchedules: (@MainActor (String) async throws -> [CronTaskRecord])? = nil
    var localBotTurn: (@MainActor (String, String, String) async throws -> String)? = nil
    let presentation: SessionListPresentation
}

typealias PersonalBotReview = @MainActor (PersonalBotProposal) -> Void

extension EnvironmentValues {
    @Entry var personalBotActions: PersonalBotActions? = nil
    @Entry var reviewPersonalBot: PersonalBotReview? = nil
    @Entry var offersBotProposals = false
}

@MainActor @Observable
private final class PersonalBotSearch {
    var text = ""
}

struct BotsTab: View {
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(TabCoordinator.self) private var tabs
    @SceneStorage("bots.showingRemote") private var showingRemote = false
    @State private var selectedID: String?
    @State private var editor: PersonalBotDraft?
    @State private var search = PersonalBotSearch()

    var body: some View {
        Group {
            if showingRemote {
                CommunityTerms(onDecline: {
                    tabs.botsRequest = nil
                    showingRemote = false
                }) {
                    #if canImport(harness_runtimeFFI)
                    RemoteControlView(showingRemote: $showingRemote,
                        openAccount: { navigation.showSettings(.account, origin: .bots) })
                    #else
                    NavigationStack {
                        ContentUnavailableView("chat_engine_unavailable", systemImage: "desktopcomputer")
                            .safeAreaInset(edge: .top) { BotsSourcePicker(showingRemote: $showingRemote) }
                            .navigationTitle(AppTab.bots.title)
                            .mainDrawerToolbar(.bots)
                    }
                    #endif
                }
            } else {
                PersonalBotsView(showingRemote: $showingRemote, selectedID: $selectedID, search: search,
                                 edit: { editor = PersonalBotDraft(expected: $0) })
            }
        }
        .onChange(of: tabs.botsRequest, initial: true) { _, _ in followPendingRequest() }
        .onChange(of: tabs.marketBotInstall) { _, _ in followPendingRequest() }
        .onChange(of: tabs.botReviewID) { _, _ in followPendingRequest() }
        .onChange(of: tabs.personalBotProposal) { _, _ in followPendingRequest() }
        .onChange(of: showingRemote) { _, remote in
            if !remote { tabs.botsRequest = nil }
        }
        .sheet(item: $editor, onDismiss: followPendingRequest) { draft in
            PersonalBotEditor(initial: draft) { saved in
                search.text = ""
                selectedID = saved.id
            }
        }
    }

    // A link arriving during editing waits until the owner saves or discards.
    private func followPendingRequest() {
        guard editor == nil else { return }
        if tabs.botsRequest != nil {
            showingRemote = true
        } else if let installation = tabs.marketBotInstall {
            tabs.marketBotInstall = nil
            guard installation.isAuthorized else { return }
            showingRemote = false
            editor = PersonalBotDraft(installation: installation)
        } else if let proposal = tabs.personalBotProposal {
            tabs.personalBotProposal = nil
            showingRemote = false
            editor = PersonalBotDraft(proposal: proposal)
        } else if let id = tabs.botReviewID {
            tabs.botReviewID = nil
            showingRemote = false
            search.text = ""
            selectedID = id
        }
    }
}

struct BotsSourcePicker: View {
    @Binding var showingRemote: Bool

    var body: some View {
        Picker("local_bot_title", selection: $showingRemote) {
            Text("project_storage_local").tag(false)
            Text("drawer_remote_controllers").tag(true)
        }
        .pickerStyle(.segmented)
        .padding(.horizontal)
        .padding(.vertical, 8)
        .accessibilityIdentifier("bots.source")
    }
}

private struct PersonalBotsView: View {
    @Environment(ProjectStore.self) private var store
    @Environment(\.personalBotActions) private var actions
    @Environment(TabCoordinator.self) private var tabs
    @Environment(\.isWideLayout) private var wide
    @Binding var showingRemote: Bool
    @Binding var selectedID: String?
    let search: PersonalBotSearch
    let edit: (ProjectRecord?) -> Void

    var body: some View {
        let snapshot = PersonalBotDirectorySnapshot(store: store, presentation: actions?.presentation)
        let directory = PersonalBotDirectory(snapshot: snapshot, showingRemote: $showingRemote,
                                             selectedID: $selectedID, search: search, edit: edit)
        Group {
            if wide {
                HStack(spacing: 0) {
                    NavigationStack { directory }.frame(width: 360)
                    Divider()
                    NavigationStack { detail(selectedID, in: snapshot.rows) }
                        .frame(maxWidth: .infinity)
                }
            } else {
                NavigationStack {
                    directory.navigationDestination(item: $selectedID) { id in detail(id, in: snapshot.rows) }
                }
            }
        }
        .onChange(of: tabs.popToRootRequests[.bots]) { _, _ in selectedID = nil }
        .onChange(of: wide || selectedID == nil, initial: true) { _, root in
            tabs.reportDepth(.bots, root ? 0 : 1)
        }
    }

    @ViewBuilder private func detail(_ id: String?, in bots: [PersonalBotRow]) -> some View {
        if let bot = bots.first(where: { $0.id == id }) {
            PersonalBotDetail(bot: bot, directoryQuery: search.text, edit: { edit(bot.project.record) }, removed: {
                if selectedID == bot.id { selectedID = nil }
            })
            .id(bot.id)
        } else {
            ContentUnavailableView("local_bot_title", systemImage: "bubble.left.and.bubble.right")
        }
    }
}

private struct PersonalBotDirectory: View {
    @Environment(ProjectStore.self) private var store
    @Environment(TabCoordinator.self) private var tabs
    @Environment(\.isWideLayout) private var wide
    let snapshot: PersonalBotDirectorySnapshot
    @Binding var showingRemote: Bool
    @Binding var selectedID: String?
    @Bindable var search: PersonalBotSearch
    let edit: (ProjectRecord?) -> Void

    var body: some View {
        let visible = snapshot.matching(search.text)
        ScrollViewReader { proxy in
            Group {
                if store.loading && snapshot.rows.isEmpty {
                    ProgressView("project_loading_message")
                } else if !snapshot.ready {
                    ContentUnavailableView {
                        Label("local_bot_loading_error", systemImage: "exclamationmark.triangle")
                    } actions: {
                        Button("common_retry", action: store.reload)
                    }
                } else if snapshot.rows.isEmpty {
                    ContentUnavailableView {
                        Label("local_bot_empty", systemImage: "person.crop.square")
                    } description: {
                        Text("local_bot_empty_body")
                    } actions: {
                        Button("local_bot_new") { edit(nil) }
                            .accentButtonStyle()
                            .accessibilityIdentifier("bots.local.first")
                    }
                } else {
                    List(visible) { bot in
                        Button { selectedID = bot.id } label: {
                            HStack(spacing: 12) {
                                AgentAvatar(agentID: bot.id, size: 40)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(bot.project.record.name).font(.body.weight(.semibold)).lineLimit(2)
                                    if !bot.profile.description.isEmpty {
                                        Text(bot.profile.description).font(.subheadline)
                                            .foregroundStyle(.secondary).lineLimit(2)
                                    }
                                    PersonalBotActivity(status: bot.status, date: bot.chats.first?.updatedAt)
                                }
                                Spacer(minLength: 0)
                                if !wide {
                                    Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                                        .foregroundStyle(.tertiary).accessibilityHidden(true)
                                }
                            }
                            .padding(.vertical, 4)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(wide && selectedID == bot.id ? Color.accentColor.opacity(0.12) : nil)
                        .accessibilityIdentifier("bots.local.row.\(bot.id)")
                    }
                    .listStyle(.plain)
                    .overlay {
                        if visible.isEmpty {
                            ContentUnavailableView("local_bot_no_results", systemImage: "magnifyingglass")
                        }
                    }
                    .searchable(text: $search.text, prompt: Text("mobile_bots_search"))
                    .onChange(of: tabs.scrollToTopRequests[.bots]) { _, _ in
                        if let first = visible.first { proxy.scrollTo(first.id, anchor: .top) }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .safeAreaInset(edge: .top, spacing: 0) { BotsSourcePicker(showingRemote: $showingRemote) }
            .navigationTitle(AppTab.bots.title)
            .mainDrawerToolbar(.bots, titleDisplayMode: .inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if snapshot.ready && !store.loading { BotReachButton() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("local_bot_new", systemImage: "plus") { edit(nil) }
                        .disabled(!snapshot.ready || store.loading)
                        .accessibilityIdentifier("bots.local.new")
                }
            }
        }
    }
}

private struct PersonalBotActivity: View {
    let status: RecentStatus
    let date: Date?

    var body: some View {
        Group {
            switch status {
            case .idle:
                if let date { Text(date, format: .relative(presentation: .named)).foregroundStyle(.secondary) }
                else { Text("remote_bot_no_chats").foregroundStyle(.secondary) }
            case .running: Text("chat_status_running").foregroundStyle(Color.accentColor)
            case .awaitingConfirmation: Text("drawer_status_awaiting").foregroundStyle(.orange)
            }
        }
        .font(.caption)
    }
}

private struct PersonalBotDetail: View {
    @Environment(ProjectStore.self) private var store
    @Environment(\.personalBotActions) private var actions
    let bot: PersonalBotRow
    let directoryQuery: String
    let edit: () -> Void
    let removed: () -> Void
    @State private var removal: ProjectRecord?
    @State private var removing = false
    @State private var errorMessage: String?

    var body: some View {
        List {
            Section {
                HStack(spacing: 12) {
                    AgentAvatar(agentID: bot.id, size: 56)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(bot.project.record.name).font(.headline)
                        if !bot.profile.description.isEmpty {
                            Text(bot.profile.description).font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
                if let actions {
                    Button { actions.newChat(bot.project) } label: {
                        Label("remote_bot_new_chat", systemImage: "square.and.pencil")
                    }
                    .accessibilityIdentifier("bots.local.newChat")
                    Button { actions.openProject(bot.project) } label: {
                        Label("local_bot_workspace", systemImage: "folder")
                    }
                    .accessibilityIdentifier("bots.local.project")
                    if let openSchedule = actions.openSchedule {
                        Button { openSchedule(bot.project, nil) } label: {
                            Label("local_bot_schedule", systemImage: "clock")
                        }
                        .accessibilityIdentifier("bots.local.schedule")
                        if let loadSchedules = actions.loadSchedules {
                            PersonalBotSchedules(projectID: bot.id, load: loadSchedules) {
                                openSchedule(bot.project, $0)
                            }
                        }
                    }
                }
            }
            Section {
                NavigationLink {
                    BotContentList(record: bot.project.record).id(bot.profile.revision)
                } label: { Label("local_bot_memories", systemImage: "brain") }
                .accessibilityIdentifier("bots.local.memories")
                NavigationLink {
                    BotWorkspaceView(record: bot.project.record).id(bot.profile.revision)
                } label: { Label("bot_access_title", systemImage: "folder.badge.person.crop") }
                .accessibilityIdentifier("bots.local.workspaces")
                #if canImport(harness_runtimeFFI)
                BotDesktopAction(record: bot.project.record)
                #endif
                PersonalBotDelegationAction(bot: bot)
                PersonalBotTeamAction(bot: bot)
                PersonalBotMarketAction(bot: bot)
            }
            if let market = bot.profile.market {
                PersonalBotMarketDetails(info: market)
                if let api = LocalApps.market.botAPIURL {
                    Section {
                        BotMarketCopyAction(listing: market.listingId, version: nil, apiRoot: api, installed: bot.project.record)
                    }
                }
            }
            BotChatHistory(record: bot.project.record, chats: bot.chats, newChat: actions?.workspaceChat, directoryQuery: directoryQuery) { chat in
                Button { actions?.openChat(bot.project, chat) } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(chat.title.isEmpty ? String(localized: "remote_untitled") : chat.title)
                            .foregroundStyle(.primary).lineLimit(2)
                        PersonalBotActivity(status: bot.statuses[chat.id] ?? .idle, date: chat.updatedAt)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(actions == nil)
                .accessibilityIdentifier("bots.local.chat.\(chat.id)")
            }
            Section {
                if let errorMessage { Text(errorMessage).foregroundStyle(.red) }
                Button("local_bot_remove", role: .destructive) { removal = bot.project.record }
                    .accessibilityIdentifier("bots.local.remove")
                    .confirmationDialog("local_bot_remove", isPresented: Binding(
                        get: { removal != nil }, set: { if !$0 { removal = nil } }
                    ), titleVisibility: .visible, presenting: removal) { expected in
                        Button("common_delete", role: .destructive) { remove(expected) }
                        Button("common_cancel", role: .cancel) {}
                    } message: { expected in
                        Text(verbatim: removalMessage(expected))
                    }
            }
        }
        .navigationTitle(bot.project.record.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("local_bot_edit", systemImage: "pencil", action: edit)
                    .disabled(removing)
                    .accessibilityIdentifier("bots.local.edit")
            }
        }
        .disabled(removing)
    }

    private func removalMessage(_ expected: ProjectRecord) -> String {
        var lines = [String(localized: "local_bot_remove_body")]
        if expected.personalBot?.market != nil { lines.append(String(localized: "local_bot_market_remove_hint")) }
        if let impact = BotTaskBoard.shared.impact(uid: FirebaseAccount.shared.user?.uid ?? "", bot: expected.id,
                                                  records: store.projects.map(\.record)) {
            lines.append(String(localized: "bot_remove_tasks"))
            lines.append("\(String(localized: "bot_tasks_received")) · \(impact.received)   \(String(localized: "bot_tasks_sent")) · \(impact.sent)")
        }
        return lines.joined(separator: "\n")
    }

    private func remove(_ expected: ProjectRecord) {
        guard !removing else { return }
        removing = true
        Task {
            defer { removing = false }
            do {
                try await store.removePersonalBot(expected: expected)
                removed()
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

struct PersonalBotDraft: Identifiable {
    let id = UUID()
    let expected: ProjectRecord?
    var name: String
    var profile: PersonalBotProfile
    var grants: PersonalBotMarketInfo.GrantDraft

    let installation: PersonalBotMarketInstall?

    private init(expected: ProjectRecord?, name: String, profile: PersonalBotProfile,
                 installation: PersonalBotMarketInstall? = nil) {
        self.expected = expected
        self.name = name
        self.profile = profile
        self.installation = installation
        grants = .init(profile.market)
    }

    init(installation: PersonalBotMarketInstall) {
        self.init(expected: nil, name: installation.name, profile: installation.profile, installation: installation)
    }

    init(proposal: PersonalBotProposal) {
        self.init(expected: nil, name: proposal.name, profile: proposal.profile)
    }

    init(expected: ProjectRecord?) {
        self.init(expected: expected, name: expected?.name ?? "", profile: expected?.personalBot ?? PersonalBotProfile())
    }

    func replacement(_ current: ProjectRecord?) -> PersonalBotDraft? {
        guard let expected, let current, current.personalBot != nil, current.id == expected.id,
              current.createdAt == expected.createdAt,
              current.name != expected.name || current.personalBot != expected.personalBot else { return nil }
        return PersonalBotDraft(expected: current)
    }

    var profileForSave: PersonalBotProfile {
        var result = profile
        result.market?.resources = grants.resources
        return result
    }
}

private struct PersonalBotEditor: View {
    @Environment(ProjectStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let initial: PersonalBotDraft
    let saved: (ProjectSnapshot) -> Void
    @State private var draft: PersonalBotDraft
    @State private var saving = false
    @State private var confirmingDiscard = false
    @State private var confirmingReload = false
    @State private var attempted = false
    @State private var errorMessage: String?

    init(initial: PersonalBotDraft, saved: @escaping (ProjectSnapshot) -> Void) {
        self.initial = initial
        self.saved = saved
        _draft = State(initialValue: initial)
    }

    private var dirty: Bool {
        draft.grants.dirty || draft.name != (draft.expected?.name ?? initial.name) ||
            draft.profile != (draft.expected?.personalBot ?? initial.profile)
    }

    private var replacement: PersonalBotDraft? {
        guard let expected = draft.expected, !store.loading else { return nil }
        return draft.replacement(store.projects.first { $0.id == expected.id }?.record)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("teams_settings_channel_name", text: $draft.name)
                        .accessibilityIdentifier("bots.local.name")
                    TextField("teams_settings_channel_description", text: $draft.profile.description, axis: .vertical)
                        .lineLimit(2...5)
                        .accessibilityIdentifier("bots.local.description")
                }
                Section("local_bot_persona") {
                    TextField("local_bot_persona", text: $draft.profile.persona, axis: .vertical)
                        .lineLimit(4...12)
                        .accessibilityIdentifier("bots.local.persona")
                }
                if !draft.grants.resources.isEmpty {
                    PersonalBotMarketBindings(grants: $draft.grants)
                }
                Section("local_bot_memory") {
                    TextField("local_bot_memory", text: $draft.profile.memory, axis: .vertical)
                        .lineLimit(3...10)
                        .accessibilityIdentifier("bots.local.memory")
                }
                Section {
                    NavigationLink {
                        PersonalBotModelPicker(selection: $draft.profile.model)
                    } label: {
                        LabeledContent("session_details_model") {
                            if draft.profile.model.isEmpty { Text("settings_provider_default_model") }
                            else { Text(draft.profile.model).lineLimit(2) }
                        }
                    }
                    NavigationLink {
                        BotAccessEditor(access: $draft.profile.botAccess)
                    } label: { Label("bot_scope_title", systemImage: "network.badge.shield.half.filled") }
                    .accessibilityIdentifier("bots.personal.scope")
                    NavigationLink {
                        BotVoiceEditor(selection: $draft.profile.voice)
                    } label: {
                        LabeledContent("bot_voice_title") {
                            switch draft.profile.voice?.reply {
                            case "text": Text("bot_voice_text")
                            case "voice": Text("bot_voice_always")
                            default: Text("bot_voice_follow")
                            }
                        }
                    }.accessibilityIdentifier("bots.local.voice")
                    NavigationLink {
                        BotContentList(record: draft.expected, skills: $draft.profile)
                    } label: {
                        LabeledContent("local_bot_private_skills") { Text(draft.profile.privateSkills.count, format: .number) }
                    }.accessibilityIdentifier("bots.local.privateSkills")
                    NavigationLink {
                        BotSourcePicker(selection: $draft.profile.delegationSources,
                                        records: store.projects.map(\.record).filter { $0.id != initial.expected?.id && $0.personalBot != nil })
                    } label: {
                        LabeledContent("local_bot_sources") {
                            if let sources = draft.profile.delegationSources { Text(sources.count, format: .number) }
                            else { Text("local_bot_sources_all") }
                        }
                    }.accessibilityIdentifier("bots.local.sources")
                    NavigationLink {
                        PersonalBotSkillPicker(selection: $draft.profile.skillNames,
                                               marketSkills: draft.profile.market?.skills.map(\.command) ?? [],
                                               privateSkills: draft.profile.privateSkills.map(\.command))
                    } label: {
                        LabeledContent("local_bot_skills") {
                            if let names = draft.profile.skillNames { Text(names.count, format: .number) }
                            else { Text("local_bot_skills_all") }
                        }
                    }
                    .accessibilityIdentifier("bots.local.skills")
                    Picker("settings_permission_mode_title", selection: $draft.profile.permissionMode) {
                        ForEach(["default", "auto", "acceptEdits"], id: \.self) { mode in
                            Text(ModelDetailFormat.permissionModeLabel(mode)).tag(mode)
                        }
                    }
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        switch draft.profile.permissionMode {
                        case "auto": Text("settings_permission_mode_auto_detail")
                        case "acceptEdits": Text("settings_permission_mode_accept_edits_detail")
                        default: Text("settings_permission_mode_default_detail")
                        }
                        Text("local_bot_apply_hint")
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let latest = replacement, !saving {
                    HStack {
                        Text("bot_edit_changed").font(.callout)
                        Spacer()
                        Button("bot_edit_reload") { confirmingReload = true }
                            .accessibilityIdentifier("bots.edit.reload")
                            .confirmationDialog("bot_edit_reload", isPresented: $confirmingReload, titleVisibility: .visible) {
                                Button("bot_edit_reload", role: .destructive) {
                                    draft = latest
                                    errorMessage = nil
                                    attempted = false
                                }
                                Button("cron_keep_editing", role: .cancel) {}
                            } message: { Text("bot_edit_reload_hint") }
                    }.padding().background(.bar)
                } else if attempted {
                    PersonalBotEditorError(name: draft.name, profile: draft.profile,
                                           fallback: draft.grants.validationError ?? errorMessage)
                        .equatable()
                }
            }
            .disabled(saving)
            .navigationTitle(initial.expected == nil ? Text("local_bot_new") : Text("local_bot_edit"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_cancel") {
                        if dirty { confirmingDiscard = true } else { dismiss() }
                    }
                    .disabled(saving)
                    .accessibilityIdentifier("bots.local.cancel")
                    .confirmationDialog("connect_discard_action", isPresented: $confirmingDiscard, titleVisibility: .visible) {
                        Button("cron_discard", role: .destructive) { dismiss() }
                        Button("cron_keep_editing", role: .cancel) {}
                    } message: { Text("local_bot_discard_body") }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(action: save) {
                        if initial.installation != nil { Text("local_bot_market_install") }
                        else { Text("common_save") }
                    }
                        .disabled(saving || replacement != nil || (draft.expected != nil && !dirty))
                        .accessibilityIdentifier("bots.local.save")
                }
            }
        }
        .interactiveDismissDisabled(dirty || saving)
        .onChange(of: FirebaseAccount.shared.connectOwner, initial: true) { _, _ in
            if initial.installation?.isAuthorized == false { dismiss() }
        }
        .onChange(of: SafetyConsent.shared.revocation) { _, _ in
            if initial.installation?.isAuthorized == false { dismiss() }
        }
    }

    private func save() {
        attempted = true
        let profile = draft.profileForSave
        let name = draft.name
        guard !saving, profile.validationError(name: name) == nil else { return }
        saving = true
        errorMessage = nil
        Task {
            defer { saving = false }
            do {
                let project: ProjectSnapshot
                if let expected = draft.expected {
                    project = try await store.updatePersonalBot(expected: expected, name: name, profile: profile)
                } else {
                    if let installation = initial.installation, !installation.isAuthorized {
                        errorMessage = String(localized: "local_bot_market_changed")
                        return
                    }
                    project = try await store.createPersonalBot(name: name, profile: profile,
                                                                marketFiles: initial.installation?.materials)
                    guard initial.installation?.isAuthorized != false else { return }
                }
                saved(project)
                dismiss()
            } catch ProjectRepositoryError.personalBotChanged {
                errorMessage = String(localized: "local_bot_conflict")
                await store.reloadAsync()
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

/// Changes to a single grant need not rescan the persona, memory or skills.
private struct PersonalBotEditorError: View, Equatable {
    let name: String
    let profile: PersonalBotProfile
    let fallback: String?

    var body: some View {
        if let failure = profile.fieldsValidationError(name: name) ?? fallback {
            Text(failure).font(.callout).foregroundStyle(.red)
                .padding().frame(maxWidth: .infinity, alignment: .leading)
                .background(.regularMaterial)
        }
    }
}

private struct PersonalBotModelPicker: View {
    @EnvironmentObject private var conversation: ConversationModel
    @Environment(\.dismiss) private var dismiss
    @Binding var selection: String
    @State private var query = ""

    var body: some View {
        let projected = ProviderAccountRepository.shared.snapshot.modelAvailability.map {
            "\($0.executionBindingId)/\($0.modelId)"
        }
        let models = ProviderRepository.shared.pickerModels(conversation.availableModels + projected)
        let shown = ModelDisplay.filter(models.visible, matching: query, detailsByReference: conversation.availableModelDetails)
        let sections = ModelDisplay.pickerSections(for: shown, detailsByReference: conversation.availableModelDetails,
                                                    eligibleReferences: models.eligible)
        List {
            if query.isEmpty {
                option(String(localized: "settings_provider_default_model"), reference: "")
            } else if sections.isEmpty {
                Text("composer_no_matching_models").foregroundStyle(.secondary)
            }
            ForEach(sections) { section in
                Section(section.name) {
                    ForEach(section.models) { model in
                        option(model.name, reference: model.reference)
                            .disabled(!models.eligible.contains(model.reference))
                    }
                }
            }
        }
        .navigationTitle("session_details_model")
        .searchable(text: $query, prompt: Text("composer_search_models_placeholder"))
    }

    private func option(_ label: String, reference: String) -> some View {
        Button {
            selection = reference
            dismiss()
        } label: {
            HStack {
                Text(label)
                Spacer()
                if selection == reference { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selection == reference ? .isSelected : [])
    }
}

private struct PersonalBotSkillPicker: View {
    @EnvironmentObject private var conversation: ConversationModel
    @Binding var selection: [String]?
    let marketSkills: [String]
    let privateSkills: [String]

    var body: some View {
        PersonalBotSkillList(selection: $selection,
            skills: PersonalBotSkills(commands: conversation.slashCommands, selected: selection ?? [], marketSkills: marketSkills + privateSkills),
            loaded: conversation.slashCommandsLoaded, allowAll: marketSkills.isEmpty)
    }
}

private struct PersonalBotSkillList: View {
    @Binding var selection: [String]?
    let skills: PersonalBotSkills
    let loaded: Bool
    let allowAll: Bool
    @State private var previousSelection: [String] = []
    @State private var search = ""

    @State private var filter: BotSkillFilter = .all

    var body: some View {
        let selected = selection ?? []
        let visible = skills.matching(search, filter: filter)
        List {
            Section {
                if allowAll {
                    Picker("local_bot_skills", selection: Binding(
                        get: { selection != nil },
                        set: { restricted in
                            if let selection { previousSelection = selection }
                            selection = restricted ? previousSelection : nil
                        }
                    )) {
                        Text("local_bot_skills_all").tag(false)
                        Text("local_bot_skills_selected").tag(true)
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                } else {
                    Text("local_bot_skills_selected")
                }
            } footer: { Text("local_bot_skills_hint") }

            if selection != nil {
                filters(selected: selected, visible: visible)
                if !loaded && skills.names.isEmpty {
                    ProgressView()
                } else if skills.names.isEmpty {
                    Text("skills_empty_state").foregroundStyle(.secondary)
                } else if visible.isEmpty {
                    ContentUnavailableView.search(text: search.trimmingCharacters(in: .whitespacesAndNewlines))
                } else {
                    ForEach(visible, id: \.self) { name in
                        let checked = skills.selected.contains(name)
                        Button {
                            selection = checked ? selected.filter { $0 != name } : selected + [name]
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(name)
                                    Text(skills.detail(name)).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                                }
                                Spacer()
                                if checked { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(verbatim: name))
                        .accessibilityValue(Text(verbatim: skills.detail(name)))
                        .accessibilityAddTraits(checked ? .isSelected : [])
                        .disabled(!checked && (!skills.available.contains(name) || selected.count >= PersonalBotProfile.maxSkills))
                    }
                }
            }
        }
        .navigationTitle("local_bot_skills")
        .searchable(text: $search)
    }

    private func filters(selected: [String], visible: [String]) -> some View {
        let additions = skills.additions(visible)
        let tooMany = additions.count + selected.count > PersonalBotProfile.maxSkills
        let matches = Set(visible)
        return Section {
            Picker("local_bot_skills", selection: $filter) {
                ForEach(BotSkillFilter.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .accessibilityIdentifier("bots.skill.filter")
            HStack {
                Button("bot_catalog_add") { selection = selected + additions }
                    .disabled(additions.isEmpty || tooMany)
                Spacer()
                Button("bot_catalog_clear") { selection = selected.filter { !matches.contains($0) } }
                    .disabled(matches.isDisjoint(with: selected))
            }.buttonStyle(.borderless)
        } footer: {
            if tooMany { Text("bot_catalog_limit") }
            Text("\(selected.count) / \(PersonalBotProfile.maxSkills)")
        }
    }
}
