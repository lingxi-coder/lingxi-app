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
    @State private var schedules: [TeamChatSchedule] = []
    @State private var path: [String] = []
    @State private var loaded = false
    @State private var loading = false
    @State private var saving = false
    @State private var loadError: String?
    @State private var changeError: String?
    @State private var missingReceipt = false
    @State private var editing: TeamChatSchedule?
    @State private var cancelling: TeamChatSchedule?

    let conversation: String
    let channelGeneration: Int?
    let model: TeamMessagingModel
    let presentation: TeamChatSchedulePresentation
    let creatorName: (String) -> String
    let botName: (String) -> String?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let loadError {
                    Section {
                        Text(TeamsText.localized(loadError)).foregroundStyle(.secondary)
                        Button("common_retry") { Task { await load() } }
                    }
                } else if missingReceipt {
                    Text("teams_chat_schedule_unavailable").foregroundStyle(.secondary)
                } else if !loaded {
                    ProgressView().frame(maxWidth: .infinity)
                } else if schedules.isEmpty {
                    Text("teams_chat_schedule_empty").foregroundStyle(.secondary)
                }
                ForEach(schedules) { schedule in
                    NavigationLink(value: schedule.id) { summary(schedule) }
                        .accessibilityIdentifier("teams.schedule.\(schedule.id)")
                }
            }
            .navigationTitle("teams_chat_schedules")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_done") { dismiss() }
                }
            }
            .refreshable { if !saving { await load() } }
            .navigationDestination(for: String.self) { id in
                if let schedule = schedules.first(where: { $0.id == id }) {
                    detail(schedule)
                } else {
                    Text("teams_chat_schedule_unavailable").foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("teams.schedules")
        }
        .task { await load() }
        .onChange(of: path) { _, _ in changeError = nil }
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

    private func summary(_ schedule: TeamChatSchedule) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(schedule.title).font(.headline)
            Text(status(schedule.status)).font(.caption).foregroundStyle(.secondary)
            if let next = schedule.nextRunAt {
                Text("teams_chat_schedule_next_run \(date(next, for: schedule))")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func detail(_ schedule: TeamChatSchedule) -> some View {
        Form {
            Section {
                Text(status(schedule.status))
                Text("teams_chat_schedule_creator \(creatorName(schedule.creatorUid))").foregroundStyle(.secondary)
                if let bot = botName(schedule.sharedBotId) {
                    LabeledContent("teams_bot_tag", value: bot)
                }
                LabeledContent { Text(schedule.cron).fontDesign(.monospaced) } label: { Text("teams_chat_schedule_cron") }
                LabeledContent { Text(schedule.timeZone) } label: { Text("teams_chat_schedule_time_zone") }
            }
            Section("teams_chat_schedule_prompt") { Text(schedule.prompt).textSelection(.enabled) }
            Section {
                LabeledContent("teams_chat_schedule_next_run") {
                    if let next = schedule.nextRunAt { Text(date(next, for: schedule)) }
                    else { Text("teams_chat_schedule_no_next_run") }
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
                .disabled(model.offline || loading || saving)
            }
            if saving { ProgressView() }
            if let changeError { Text(TeamsText.localized(changeError)).foregroundStyle(.secondary) }
            if let loadError {
                Text(TeamsText.localized(loadError)).foregroundStyle(.secondary)
                Button("common_retry") { Task { await load() } }
            }
        }
        .navigationTitle(schedule.title)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { if !saving { await load() } }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            schedules = try await model.listChatSchedules(conversationId: conversation, channelGeneration: channelGeneration)
            loadError = nil
            if (!loaded || missingReceipt), case .receipt(let id) = presentation {
                missingReceipt = !schedules.contains(where: { $0.id == id })
                if !missingReceipt { path = [id] }
            }
            loaded = true
        } catch is CancellationError {
        } catch {
            loadError = errorKey(error)
        }
    }

    private func change(_ schedule: TeamChatSchedule, action: TeamChatScheduleChange, updates: [String: String] = [:]) async -> String? {
        guard !loading, !saving else { return "teams_chat_schedule_changed" }
        saving = true
        changeError = nil
        defer { saving = false }
        do {
            let updated = try await model.changeChatSchedule(schedule, action: action, changes: updates, channelGeneration: channelGeneration)
            if let index = schedules.firstIndex(where: { $0.id == updated.id }) { schedules[index] = updated }
            return nil
        } catch is CancellationError {
            return nil
        } catch {
            if let failure = error as? TeamMessageFailure,
               ["SCHEDULE_REVISION_CONFLICT", "SCHEDULE_STATE_CONFLICT", "SCHEDULE_MANAGEMENT_DENIED", "SCHEDULE_NOT_FOUND"].contains(failure.code) {
                await load()
            }
            return errorKey(error)
        }
    }

    private func errorKey(_ error: Error) -> String {
        switch (error as? TeamMessageFailure)?.code {
        case "SCHEDULE_REVISION_CONFLICT", "SCHEDULE_STATE_CONFLICT": "teams_chat_schedule_changed"
        case "SCHEDULE_MANAGEMENT_DENIED": "teams_chat_schedule_denied"
        case "SCHEDULE_NOT_FOUND", "SCHEDULE_CHAT_UNSUPPORTED": "teams_chat_schedule_unavailable"
        case "INVALID_INPUT", "INVALID_SCHEDULE_CRON", "INVALID_SCHEDULE_TIME_ZONE", "TIME_ZONE_REQUIRED": "teams_chat_schedule_invalid"
        case let code?: TeamsErrors.key(code)
        default: error is DecodingError ? "teams_error_invalid_data" : "teams_error"
        }
    }

    private func date(_ milliseconds: Double, for schedule: TeamChatSchedule) -> String {
        let zone = TimeZone(identifier: schedule.timeZone) ?? .gmt
        let date = Date(timeIntervalSince1970: milliseconds / 1000)
        let formatted = date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: zone))
        guard let abbreviation = zone.abbreviation(for: date) else { return formatted }
        return "\(formatted) \(abbreviation)"
    }

    private func status(_ status: TeamChatSchedule.Status) -> LocalizedStringKey {
        switch status {
        case .active: "teams_chat_schedule_active"
        case .paused: "teams_chat_schedule_paused"
        case .cancelled: "teams_chat_schedule_cancelled"
        }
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
        case "CHAT_SCHEDULE_HOST_UNSUPPORTED": "teams_chat_schedule_reason_host_unsupported"
        case "CHANNEL_POST_REQUIRED": "teams_chat_schedule_reason_channel_post_required"
        case "BOT_MAINTAINER_CHANGED", "BOT_USE_REQUIRED", "CHANNEL_POSTING_DENIED", "CONVERSATION_REQUIRED",
             "REQUEST_QUOTA_EXCEEDED", "STALE_CHANNEL_MEMBERSHIP", "STALE_MEMBERSHIP": TeamsErrors.key(reason)
        default: nil
        }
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
                    .disabled(saving || !valid)
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }
}
