import SwiftUI

enum TeamChatSchedulePresentation: Identifiable {
    case list, receipt(String)

    var id: String {
        switch self {
        case .list: "list"
        case .receipt(let id): "receipt:\(id)"
        }
    }
}

struct TeamChatSchedulesSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @State private var page: TeamChatSchedulesResult?
    @State private var path: [String]
    @State private var pageCursors: [String?] = [nil]
    @State private var failedCursors: [String?]?
    @State private var loading = false
    @State private var loadError: String?

    let conversation: String
    let channelGeneration: Int?
    let model: TeamMessagingModel
    let creatorName: (String) -> String
    let botName: (String) -> String?

    init(conversation: String, channelGeneration: Int?, model: TeamMessagingModel, presentation: TeamChatSchedulePresentation,
         creatorName: @escaping (String) -> String, botName: @escaping (String) -> String?) {
        self.conversation = conversation
        self.channelGeneration = channelGeneration
        self.model = model
        self.creatorName = creatorName
        self.botName = botName
        switch presentation {
        case .list: _path = State(initialValue: [])
        case .receipt(let id): _path = State(initialValue: [id])
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let loadError {
                    Section {
                        Text(TeamsText.localized(loadError)).foregroundStyle(.secondary)
                        Button("common_retry") { Task { await loadPage(failedCursors ?? pageCursors) } }
                            .disabled(loading)
                    }
                } else if page == nil || loading {
                    ProgressView().frame(maxWidth: .infinity)
                } else if page?.schedules.isEmpty == true {
                    Text("teams_chat_schedule_empty").foregroundStyle(.secondary)
                }
                ForEach(page?.schedules ?? []) { schedule in
                    NavigationLink(value: schedule.id) { summary(schedule) }
                        .accessibilityIdentifier("teams.schedule.\(schedule.id)")
                        .disabled(loading)
                }
                pageControls
            }
            .navigationTitle("teams_chat_schedules")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_done") { dismiss() }
                }
            }
            .refreshable { await loadPage(pageCursors) }
            .navigationDestination(for: String.self) { id in
                TeamChatScheduleDetail(id: id, conversation: conversation, channelGeneration: channelGeneration, model: model,
                                       creatorName: creatorName, botName: botName) { schedule in
                    guard let rows = page?.schedules, let index = rows.firstIndex(where: { $0.id == id }) else { return }
                    if let schedule {
                        guard schedule.revision >= rows[index].revision else { return }
                        page?.schedules[index] = schedule
                    } else {
                        page?.schedules.remove(at: index)
                    }
                }
            }
            .accessibilityIdentifier("teams.schedules")
        }
        .task(id: path.isEmpty) {
            if path.isEmpty, page == nil, loadError == nil { await loadPage(pageCursors) }
        }
    }

    @ViewBuilder
    private var pageControls: some View {
        let next = page?.nextCursor
        if pageCursors.count > 1 || next != nil {
            HStack {
                if pageCursors.count > 1 {
                    Button("chat_ask_prev") { Task { await loadPage(Array(pageCursors.dropLast())) } }
                }
                Spacer()
                if let next {
                    Button("chat_ask_next") { Task { await loadPage(pageCursors + [next]) } }
                }
            }
            .buttonStyle(.borderless)
            .disabled(loading)
        }
    }

    private func loadPage(_ cursors: [String?]) async {
        guard !loading, !cursors.isEmpty else { return }
        loading = true
        defer { loading = false }
        do {
            let result = try await model.listChatSchedules(conversationId: conversation, channelGeneration: channelGeneration,
                                                           after: cursors[cursors.count - 1])
            try Task.checkCancellation()
            page = result
            pageCursors = cursors
            loadError = nil
            failedCursors = nil
        } catch is CancellationError {
        } catch {
            loadError = scheduleErrorKey(error)
            failedCursors = cursors
        }
    }

    private func summary(_ schedule: TeamChatSchedule) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            scheduleTitle(schedule).font(.headline)
            Text(statusKey(schedule.status)).font(.caption).foregroundStyle(.secondary)
            if let next = schedule.nextRunAt {
                Text("teams_chat_schedule_next_run \(scheduleDate(next, for: schedule, locale: locale))")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

private struct TeamChatScheduleDetail: View {
    @Environment(\.locale) private var locale
    @State private var schedule: TeamChatSchedule?
    @State private var loaded = false
    @State private var loading = false
    @State private var saving = false
    @State private var loadError: String?
    @State private var changeError: String?
    @State private var editing: TeamChatSchedule?
    @State private var cancelling: TeamChatSchedule?

    let id: String
    let conversation: String
    let channelGeneration: Int?
    let model: TeamMessagingModel
    let creatorName: (String) -> String
    let botName: (String) -> String?
    let updateSummary: (TeamChatSchedule?) -> Void

    var body: some View {
        Group {
            if let schedule {
                detail(schedule)
            } else if let loadError {
                VStack(spacing: 12) {
                    Text(TeamsText.localized(loadError)).foregroundStyle(.secondary)
                    Button("common_retry") { Task { await load() } }.disabled(loading)
                }
            } else if loaded {
                Text("teams_chat_schedule_unavailable").foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        }
        .navigationTitle(schedule.map(scheduleTitle) ?? Text("teams_chat_schedules"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .sheet(item: $editing) { schedule in
            TeamChatScheduleEditor(schedule: schedule) { updates in
                await change(schedule, action: .update, updates: updates)
            }
        }
        .confirmationDialog("teams_chat_schedules", isPresented: Binding(get: { cancelling != nil }, set: { if !$0 { cancelling = nil } }),
                            titleVisibility: .hidden, presenting: cancelling) { schedule in
            Button(cancelKey(schedule), role: .destructive) {
                Task { changeError = await change(schedule, action: .cancel) }
            }
            Button("common_cancel", role: .cancel) {}
        } message: { schedule in
            Text(LocalizedStringKey(schedule.canManage ? "teams_chat_schedule_cancel_confirm" : "teams_chat_schedule_disable_confirm"))
        }
    }

    private func detail(_ schedule: TeamChatSchedule) -> some View {
        Form {
            Section {
                Text(statusKey(schedule.status))
                Text("teams_chat_schedule_creator \(creatorName(schedule.creatorUid))").foregroundStyle(.secondary)
                if let bot = botName(schedule.sharedBotId) {
                    LabeledContent("teams_bot_tag", value: bot)
                }
                LabeledContent { Text(schedule.cron).fontDesign(.monospaced) } label: { Text("teams_chat_schedule_cron") }
                LabeledContent { Text(schedule.timeZone) } label: { Text("teams_chat_schedule_time_zone") }
            }
            if !schedule.prompt.isEmpty {
                Section("teams_chat_schedule_prompt") { Text(schedule.prompt).textSelection(.enabled) }
            }
            Section {
                LabeledContent("teams_chat_schedule_next_run") {
                    if let next = schedule.nextRunAt { Text(date(next, for: schedule)) }
                    else { Text("teams_chat_schedule_no_next_run") }
                }
                if let reason = schedule.pauseReason, let key = runReason(reason) {
                    Text(TeamsText.localized(key)).font(.footnote).foregroundStyle(.secondary)
                }
                if let run = schedule.lastRun {
                    let state = TeamsText.localized(runState(run.state))
                    Text("teams_chat_schedule_last_run \(date(run.scheduledFor, for: schedule)) \(state)")
                    if let result = run.resultText, !result.isEmpty {
                        Text(verbatim: result).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                } else {
                    LabeledContent("teams_chat_schedule_last_run") { Text("teams_chat_schedule_run_never") }
                }
                if let reason = schedule.lastRun?.reason, reason != schedule.lastMissed?.reason, let key = runReason(reason) {
                    Text(TeamsText.localized(key)).font(.footnote).foregroundStyle(.secondary)
                }
                if let pending = schedule.pendingRun, pending != schedule.lastRun {
                    LabeledContent {
                        Text(date(pending.scheduledFor, for: schedule))
                    } label: {
                        Text(TeamsText.localized(runState(pending.state)))
                    }
                }
                if let missed = schedule.lastMissed {
                    VStack(alignment: .leading, spacing: 4) {
                        let from = date(missed.from, for: schedule)
                        if missed.from == missed.through {
                            Text("teams_chat_schedule_last_missed \(from)")
                        } else {
                            Text("teams_chat_schedule_last_missed_range \(from) \(date(missed.through, for: schedule))")
                        }
                        if let key = runReason(missed.reason) {
                            Text(TeamsText.localized(key)).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if schedule.canEdit || schedule.canPause || schedule.canResume || schedule.canCancel {
                Section {
                    if schedule.canEdit {
                        Button("teams_chat_schedule_edit", systemImage: "pencil") { editing = schedule }
                    }
                    if schedule.canPause {
                        Button("teams_chat_schedule_pause", systemImage: "pause.circle") {
                            Task { changeError = await change(schedule, action: .pause) }
                        }
                    } else if schedule.canResume {
                        Button("teams_chat_schedule_resume", systemImage: "play.circle") {
                            Task { changeError = await change(schedule, action: .resume) }
                        }
                    }
                    if schedule.canCancel {
                        Button(cancelKey(schedule), systemImage: "xmark.circle", role: .destructive) { cancelling = schedule }
                    }
                }
                .disabled(model.offline || loading || saving || loadError != nil)
            }
            if saving { ProgressView() }
            if let changeError { Text(TeamsText.localized(changeError)).foregroundStyle(.secondary) }
            if let loadError {
                Text(TeamsText.localized(loadError)).foregroundStyle(.secondary)
                Button("common_retry") { Task { await load() } }
            }
        }
        .refreshable { if !saving { await load() } }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let schedule = try await model.chatSchedule(id, conversationId: conversation, channelGeneration: channelGeneration)
            try Task.checkCancellation()
            self.schedule = schedule
            updateSummary(schedule)
            loadError = nil
            loaded = true
        } catch is CancellationError {
        } catch {
            loadError = scheduleErrorKey(error)
        }
    }

    private func change(_ schedule: TeamChatSchedule, action: TeamChatScheduleChange, updates: [String: String] = [:]) async -> String? {
        guard !loading, !saving else { return "teams_chat_schedule_changed" }
        saving = true
        changeError = nil
        defer { saving = false }
        do {
            let updated = try await model.changeChatSchedule(schedule, action: action, changes: updates, channelGeneration: channelGeneration)
            self.schedule = updated
            updateSummary(updated)
            return nil
        } catch is CancellationError {
            return "teams_chat_schedule_changed"
        } catch {
            if let failure = error as? TeamMessageFailure,
               ["SCHEDULE_REVISION_CONFLICT", "SCHEDULE_STATE_CONFLICT", "SCHEDULE_MANAGEMENT_DENIED", "SCHEDULE_NOT_FOUND"].contains(failure.code) {
                await load()
            }
            return scheduleErrorKey(error)
        }
    }

    private func date(_ milliseconds: Double, for schedule: TeamChatSchedule) -> String {
        scheduleDate(milliseconds, for: schedule, locale: locale)
    }

    private func cancelKey(_ schedule: TeamChatSchedule) -> LocalizedStringKey {
        schedule.canManage ? "teams_chat_schedule_cancel" : "teams_chat_schedule_disable"
    }

    private func runState(_ state: String) -> String {
        switch state {
        case "missed": "teams_chat_schedule_run_missed"
        case "skipped": "teams_chat_schedule_run_skipped"
        case "offline": "teams_chat_schedule_run_offline"
        case "busy": "teams_chat_schedule_run_busy"
        case "paused": "teams_chat_schedule_run_paused"
        default: TeamsBotText.stateKey(state)
        }
    }

    private func runReason(_ reason: String) -> String? {
        switch reason {
        case "SCHEDULE_COALESCED": "teams_chat_schedule_reason_coalesced"
        case "SCHEDULE_CATCHUP_EXPIRED": "teams_chat_schedule_reason_catchup_expired"
        case "SCHEDULE_ALREADY_RUNNING": "teams_chat_schedule_reason_already_running"
        case "SCHEDULE_SOURCE_CHANGED": "teams_chat_schedule_reason_source_changed"
        case "SCHEDULE_MAINTAINER_CHANGED": "teams_chat_schedule_reason_maintainer_changed"
        case "SCHEDULE_INPUTS_CHANGED": "teams_chat_schedule_reason_inputs_changed"
        case "WORKSPACE_PREPARATION_FAILED": "teams_chat_schedule_reason_workspace_failed"
        case "WORKSPACE_PREPARATION_RETRY": "teams_chat_schedule_reason_workspace_retry"
        case "CHAT_SCHEDULE_HOST_UNSUPPORTED": "teams_chat_schedule_reason_host_unsupported"
        case "CHANNEL_POST_REQUIRED": "teams_chat_schedule_reason_channel_post_required"
        case "CONTENT_BLOCKED", "AI_CONSENT_REQUIRED", "BOT_MAINTAINER_CHANGED", "BOT_USE_REQUIRED", "CHANNEL_POSTING_DENIED", "CONVERSATION_REQUIRED",
             "REQUEST_QUOTA_EXCEEDED", "STALE_CHANNEL_MEMBERSHIP", "STALE_MEMBERSHIP": TeamsErrors.key(reason)
        default: nil
        }
    }
}

private func scheduleTitle(_ schedule: TeamChatSchedule) -> Text {
    schedule.title.isEmpty ? Text("teams_chat_schedule_hidden_title") : Text(verbatim: schedule.title)
}

private func scheduleErrorKey(_ error: Error) -> String {
    switch (error as? TeamMessageFailure)?.code {
    case "SCHEDULE_REVISION_CONFLICT", "SCHEDULE_STATE_CONFLICT": "teams_chat_schedule_changed"
    case "SCHEDULE_MANAGEMENT_DENIED": "teams_chat_schedule_denied"
    case "SCHEDULE_NOT_FOUND", "SCHEDULE_CHAT_UNSUPPORTED": "teams_chat_schedule_unavailable"
    case "SCHEDULE_MAINTAINER_CHANGED": "teams_chat_schedule_reason_maintainer_changed"
    case "SCHEDULE_INPUTS_CHANGED": "teams_chat_schedule_reason_inputs_changed"
    case "INVALID_INPUT", "INVALID_SCHEDULE_CRON", "INVALID_SCHEDULE_TIME_ZONE", "TIME_ZONE_REQUIRED": "teams_chat_schedule_invalid"
    case let code?: TeamsErrors.key(code)
    default: error is DecodingError ? "teams_error_invalid_data" : "teams_error"
    }
}

private func scheduleDate(_ milliseconds: Double, for schedule: TeamChatSchedule, locale: Locale) -> String {
    let zone = TimeZone(identifier: schedule.timeZone) ?? .gmt
    let date = Date(timeIntervalSince1970: milliseconds / 1000)
    let formatted = date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: zone))
    guard let abbreviation = zone.abbreviation(for: date) else { return formatted }
    return "\(formatted) \(abbreviation)"
}

private func statusKey(_ status: TeamChatSchedule.Status) -> LocalizedStringKey {
    switch status {
    case .active: "teams_chat_schedule_active"
    case .paused: "teams_chat_schedule_paused"
    case .cancelled: "teams_chat_schedule_cancelled"
    }
}

private struct TeamChatScheduleEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State private var draft: TeamChatScheduleEdit
    @State private var saving = false
    @State private var error: String?
    let schedule: TeamChatSchedule
    let save: ([String: String]) async -> String?

    init(schedule: TeamChatSchedule, save: @escaping ([String: String]) async -> String?) {
        self.schedule = schedule
        self.save = save
        _draft = State(initialValue: TeamChatScheduleEdit(schedule))
    }

    var body: some View {
        let changes = draft.changes(from: schedule)
        let valid = TeamChatScheduleEdit.valid(changes)
        NavigationStack {
            Form {
                Section("teams_chat_schedule_title") {
                    TextField("teams_chat_schedule_title", text: $draft.title)
                }
                Section("teams_chat_schedule_prompt") {
                    TextEditor(text: $draft.prompt).frame(minHeight: 120)
                        .accessibilityLabel(Text("teams_chat_schedule_prompt"))
                }
                Section {
                    LabeledContent("teams_chat_schedule_cron") {
                        TextField("teams_chat_schedule_cron", text: $draft.cron)
                            .fontDesign(.monospaced)
                            .multilineTextAlignment(.trailing)
                    }
                    LabeledContent("teams_chat_schedule_time_zone") {
                        TextField("teams_chat_schedule_time_zone", text: $draft.timeZone)
                            .multilineTextAlignment(.trailing)
                    }
                }
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                if saving { ProgressView() }
                if let error { Text(TeamsText.localized(error)).foregroundStyle(.secondary) }
                else if !changes.isEmpty && !valid { Text("teams_chat_schedule_invalid").foregroundStyle(.secondary) }
            }
            .navigationTitle("teams_chat_schedule_edit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("common_cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("common_save") {
                        Task {
                            saving = true
                            error = await save(changes)
                            saving = false
                            if error == nil { dismiss() }
                        }
                    }
                    .disabled(saving || !valid || error == "teams_chat_schedule_changed")
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }
}
