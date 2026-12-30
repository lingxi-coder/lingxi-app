import SwiftUI

struct CronRootView: View {
    @State private var repository: CronRepository
    let initialRoute: CronRoute?
    /// Opens the new-task form with these instructions already filled in.
    let initialPrompt: String?
    let onDismiss: (() -> Void)?
    @State private var closeAlert = false
    @State private var linkedResourceMissing = false

    init(
        repository: CronRepository,
        initialRoute: CronRoute? = nil,
        initialPrompt: String? = nil,
        onDismiss: (() -> Void)? = nil
    ) {
        _repository = State(initialValue: repository)
        self.initialRoute = initialRoute
        self.initialPrompt = initialPrompt
        self.onDismiss = onDismiss
    }

    var body: some View {
        Group {
            // RootView owns navigation on both phone and tablet. Keep one
            // navigation bar and let the repository retain editor/run history.
            if linkedResourceMissing {
                ContentUnavailableView(String(localized: "cron_link_unavailable"), systemImage: "link", description: Text(String(localized: "cron_link_missing")))
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("common_close") { onDismiss?() } } }
            } else if let route = repository.routePath.last {
                destination(route)
            } else {
                taskList
            }
        }
        .navigationBarBackButtonHidden()
        .task {
            repository.resetRoutes()
            await repository.refresh()
            guard !Task.isCancelled, repository.routePath.isEmpty else { return }
            switch initialRoute {
            case .task(let scopeID, let taskID):
                if let taskID {
                    guard repository.state.tasks.contains(where: { $0.scope.scopeID == scopeID && $0.task.id == taskID }) else { linkedResourceMissing = true; return }
                    repository.beginEdit(scopeID: scopeID, taskID: taskID)
                }
                else { repository.beginCreate(scopeID: scopeID, prompt: initialPrompt ?? "") }
            case .run(let runID):
                guard repository.state.history.contains(where: { $0.runID == runID }) else { linkedResourceMissing = true; return }
                repository.openRun(runID)
            case .list, .none: break
            }
        }
        .interactiveDismissDisabled(repository.hasUnsavedChanges)
        .alert(String(localized: "cron_discard_title"), isPresented: $closeAlert) {
            Button(String(localized: "cron_discard"), role: .destructive) { repository.discardDraft(); onDismiss?() }
            Button(String(localized: "cron_keep_editing"), role: .cancel) {}
        }
        .accessibilityIdentifier("cron.root")
    }

    private var taskList: some View {
        CronListView(repository: repository)
            .navigationTitle(AppTab.cron.title)
            .mainDrawerToolbar(.cron)
    }

    @ViewBuilder
    private func destination(_ route: CronRoute) -> some View {
        switch route {
        case .list: CronListView(repository: repository)
        case .task(let scopeID, _): CronTaskEditorView(repository: repository, scopeID: scopeID)
        case .run(let runID): CronRunDetailView(repository: repository, runID: runID)
        }
    }
}

private struct CronListView: View {
    @Environment(\.theme) private var theme
    @Bindable var repository: CronRepository
    @State private var filter = "all"
    @State private var query = ""
    @State private var pendingRoute: CronRoute?
    @State private var pendingTemplate: CronTemplate?
    @State private var pendingDelete: CronScopedTask?
    @State private var discardAlert = false

    private var visibleTasks: [CronScopedTask] {
        repository.state.tasks.filter { $0.matches(filter: filter, query: query) }
    }

    var body: some View {
        List {
            Section {
                Picker(String(localized: "settings_linux_section_status"), selection: $filter) {
                    Text(String(localized: "drawer_filter_all")).tag("all")
                    ForEach(CronTaskStatus.allCases, id: \.self) { Text($0.label).tag($0.rawValue) }
                }
                .pickerStyle(.segmented)
                .listRowSeparator(.hidden)
                DisclosureGroup("cron_templates") {
                    ForEach(CronTemplate.all) { template in
                        Button {
                            select(.task(scopeID: repository.state.activeScopeID, taskID: nil), template: template)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(template.title).foregroundStyle(.primary)
                                Text(template.instructions).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("cron.template.\(template.id)")
                    }
                }
            }
            Section {
                ForEach(visibleTasks) { scoped in
                    Button {
                        select(.task(scopeID: scoped.scope.scopeID, taskID: scoped.task.id))
                    } label: {
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: scoped.task.status == .completed ? "checkmark.circle" : scoped.task.status == .paused ? "pause.circle" : "circle")
                                .foregroundStyle(scoped.task.status == .active ? theme.accent : Color.secondary)
                            VStack(alignment: .leading, spacing: 6) {
                                Text(scoped.task.automation.name ?? scoped.task.prompt.firstCronLine ?? scoped.task.id)
                                    .foregroundStyle(.primary).lineLimit(2)
                                Text("\(scoped.task.human) · \(scoped.scope.displayName)").font(.subheadline).foregroundStyle(.secondary)
                                if let end = scoped.task.expiresAtMs {
                                    let label = scoped.task.isExpired(at: UInt64(Date.now.timeIntervalSince1970 * 1000))
                                        ? String(localized: "cron_expired") : String(localized: "cron_expires")
                                    Text("\(label) · \(formatCronEpoch(end))").font(.caption).foregroundStyle(.secondary)
                                }
                                if let reason = scoped.task.automation.statusReason ?? scoped.task.unsupportedReason {
                                    Text(reason).font(.caption).foregroundStyle(.orange)
                                } else if let next = scoped.task.nextFireMs, scoped.task.status == .active {
                                    Text(String(localized: "cron_run_summary_next \(formatCronEpoch(next))")).font(.caption).foregroundStyle(.secondary)
                                }
                                if let run = scoped.activeRun ?? scoped.lastRun {
                                    Text(run.status.label).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .padding(.vertical, 8)
                    }
                    .swipeActions(allowsFullSwipe: false) {
                        if scoped.task.status != .completed && !(scoped.task.status == .paused && scoped.task.isExpired(at: UInt64(Date.now.timeIntervalSince1970 * 1000))) {
                            Button(scoped.task.status == .active ? String(localized: "cron_pause") : String(localized: "cron_resume")) {
                                Task { await repository.setStatus(scopeID: scoped.scope.scopeID, taskID: scoped.task.id, status: scoped.task.status == .active ? .paused : .active) }
                            }.tint(.orange)
                        }
                        Button(String(localized: "common_delete")) { pendingDelete = scoped }.tint(.red)
                    }
                }
                if visibleTasks.isEmpty && repository.state.errorMessage == nil {
                    if repository.state.loading {
                        ProgressView("remote_loading").frame(maxWidth: .infinity).padding(.vertical, 16)
                    } else if filter != "all" {
                        ContentUnavailableView {
                            Label("drawer_no_match", systemImage: "line.3.horizontal.decrease.circle")
                        } actions: {
                            Button("drawer_filter_all") { filter = "all"; query = "" }
                        }
                    } else if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        ContentUnavailableView(String(localized: "cron_no_tasks_yet"), systemImage: "clock", description: Text(String(localized: "cron_empty_help")))
                    } else { ContentUnavailableView.search(text: query) }
                }
            }
            Section {
                Text(repository.state.scheduling.note).font(.footnote).foregroundStyle(.secondary)
                if let error = repository.state.errorMessage { Text(error).foregroundStyle(.red) }
            }
        }
        .alert(String(localized: "cron_discard_title"), isPresented: $discardAlert) {
            Button(String(localized: "cron_discard"), role: .destructive) {
                if let route = pendingRoute { open(route, template: pendingTemplate) }
                pendingRoute = nil
                pendingTemplate = nil
            }
            Button(String(localized: "cron_keep_editing"), role: .cancel) { pendingRoute = nil; pendingTemplate = nil }
        }
        .alert(String(localized: "cron_confirm_delete"), isPresented: Binding(
            get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }
        ), presenting: pendingDelete) { scoped in
            Button(String(localized: "common_delete"), role: .destructive) {
                Task { await repository.deleteTask(scopeID: scoped.scope.scopeID, taskID: scoped.task.id) }
            }
            Button("common_cancel", role: .cancel) {}
        } message: { scoped in
            Text(scoped.task.automation.name ?? scoped.task.prompt.firstCronLine ?? scoped.task.id)
        }
        .searchable(text: $query, prompt: String(localized: "cron_search_tasks"))
        .refreshable { await repository.refresh() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                // The ACTIVE scope, not the global one: with a project open, pinning
                // every new task to `globalCronScopeID` runs it in
                // `<root>/scheduled/workspace` instead of the project workspace.
                Button(String(localized: "common_create"), systemImage: "plus") { select(.task(scopeID: repository.state.activeScopeID, taskID: nil)) }
                    .accessibilityIdentifier("cron.add")
            }
        }
    }

    private func select(_ route: CronRoute, template: CronTemplate? = nil) {
        if repository.hasUnsavedChanges && !repository.routePath.isEmpty {
            pendingRoute = route
            pendingTemplate = template
            discardAlert = true
        } else { open(route, template: template) }
    }

    private func open(_ route: CronRoute, template: CronTemplate?) {
        if case .task(let scope, let id) = route {
            repository.resetRoutes()
            if let id { repository.beginEdit(scopeID: scope, taskID: id) }
            else { repository.beginCreate(scopeID: scope, template: template) }
        }
    }

}

private struct CronExpiryFields: View {
    @Binding var expiresAtMs: UInt64?
    @Binding var expression: String
    let recurring: Bool

    private var expiration: Binding<Date> {
        Binding(get: {
            Date(timeIntervalSince1970: Double(expiresAtMs ?? 0) / 1000)
        }, set: { date in
            expiresAtMs = UInt64(max(0, date.timeIntervalSince1970 * 1000))
        })
    }

    var body: some View {
        let advice = CronTimingAdvice(expression, recurring: recurring)
        Picker(String(localized: "cron_expires"), selection: Binding(
            get: { expiresAtMs != nil },
            set: { enabled in
                if !enabled { expiresAtMs = nil }
                else if expiresAtMs == nil {
                    let date = Calendar.current.date(byAdding: .day, value: advice?.days ?? 30, to: .now) ?? .now
                    expiresAtMs = UInt64(date.timeIntervalSince1970 * 1000)
                }
            }
        )) {
            Text("cron_no_expiry").tag(false)
            Text("cron_end_date").tag(true)
        }
        if expiresAtMs != nil {
            DatePicker(String(localized: "cron_end_date"), selection: expiration, displayedComponents: [.date, .hourAndMinute])
        }
        if let advice {
            Button(advice.days == 1 ? String(localized: "cron_expiry_one_day") : String(localized: "cron_expiry_seven_days")) {
                expiresAtMs = UInt64(Date.now.timeIntervalSince1970 * 1000) + UInt64(advice.days) * 86_400_000
            }
            if let slower = advice.slower {
                Button("cron_use_15_minute_interval") { expression = slower }
            }
        }
    }
}

private struct CronTaskEditorView: View {
    @Bindable var repository: CronRepository
    let scopeID: String
    @State private var discardAlert = false
    @State private var modelPicker = false
    @State private var saving = false
    @State private var reasoningReset = false
    @State private var loadedScope: CronScope?
    @State private var projectModels: CronProjectCatalog?
    @State private var authorizationTask: Task<Void, Never>?

    private var projectScope: CronScope? {
        repository.state.scopes.first { $0.scopeID == repository.draft.scopeID }
    }
    private var scopedCatalog: CronProjectCatalog? {
        guard let projectScope, loadedScope == projectScope else { return nil }
        return projectModels
    }
    private var scopedModels: [String]? { scopedCatalog?.models }
    private var modelDetails: [String: ModelRuntimeDetails] { scopedCatalog?.details ?? [:] }

    private func installCatalog(_ catalog: CronProjectCatalog?, for scope: CronScope) {
        projectModels = catalog
        loadedScope = scope
        if let catalog { repository.applyProjectDefault(catalog, for: scope) }
    }

    private func authorizeProjectModels(_ scope: CronScope) {
        guard authorizationTask == nil, scope == projectScope else { return }
        loadedScope = nil
        authorizationTask = Task { @MainActor in
            let models = await repository.projectModels(for: scope, requestingAuthorization: true)
            guard !Task.isCancelled, scope == projectScope else { return }
            installCatalog(models, for: scope)
            authorizationTask = nil
        }
    }

    private var reasoningOptions: [ReasoningSelectionDto] {
        let options = (modelDetails[repository.draft.automation.model ?? ""]?.reasoning.options ?? [])
            .filter { option in
                guard option.persistable else { return false }
                switch option.selection {
                case .automatic, .disabled: return false
                default: return true
                }
            }
            .map(\.selection)
        let current = repository.draft.automation.reasoning.dto
        return options.contains(current) ? options : [current] + options
    }
    private var taskHistory: [CronRunRecord] {
        repository.state.history.filter { $0.scopeID == repository.draft.scopeID && $0.taskID == repository.draft.taskID }
    }
    private var name: Binding<String> {
        Binding(get: { repository.draft.automation.name ?? "" }, set: { repository.draft.automation.name = $0.isEmpty ? nil : $0 })
    }
    private var target: Binding<String> {
        Binding(get: { repository.draft.automation.targetSessionId ?? "" }, set: { id in
            repository.selectTarget(id)
        })
    }
    private var reasoning: Binding<ReasoningSelectionDto> {
        Binding(get: { repository.draft.automation.reasoning.dto }, set: {
            reasoningReset = false
            repository.draft.automation.reasoning = CronReasoning($0)
        })
    }

    var body: some View {
        Form {
            Section {
                TextField(String(localized: "cron_task_name"), text: name)
                TextField(String(localized: "cron_instructions"), text: $repository.draft.prompt, axis: .vertical).lineLimit(4...12)
            }
            detailsSection
            Section(String(localized: "cron_frequency")) {
                CronTimingFields(expression: $repository.draft.cron)
                Toggle(String(localized: "cron_recurring_toggle"), isOn: $repository.draft.recurring)
                CronExpiryFields(expiresAtMs: $repository.draft.expiresAtMs, expression: $repository.draft.cron,
                                 recurring: repository.draft.recurring)
                LabeledContent(String(localized: "cron_time_zone"), value: repository.draft.timeZoneIdentifier)
                Picker(String(localized: "settings_notifications"), selection: $repository.draft.automation.notificationPolicy) {
                    ForEach(CronNotificationPolicy.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                Text("cron_ios_scheduling_note").font(.footnote).foregroundStyle(.secondary)
            }
            if let taskID = repository.draft.taskID, repository.draft.automation.status == .active {
                Section {
                    Button(String(localized: "cron_run_now_button")) { Task { await repository.runNow(scopeID: repository.draft.scopeID, taskID: taskID) } }
                        .disabled(repository.hasUnsavedChanges || (repository.draft.expiresAtMs.map { $0 <= UInt64(Date.now.timeIntervalSince1970 * 1000) } ?? false))
                }
            }
            if !taskHistory.isEmpty {
                Section(String(localized: "cron_run_history_section")) {
                    ForEach(taskHistory) { run in
                        Button { repository.openRun(run.runID) } label: {
                            LabeledContent(run.status.label, value: formatCronEpoch(run.scheduledAtMs))
                        }
                    }
                }
            }
            if let error = repository.state.errorMessage { Section { Text(error).foregroundStyle(.red) } }
        }
        .navigationTitle(repository.draft.isEditing ? String(localized: "cron_edit_task_title") : String(localized: "cron_new_task_title"))
        .navigationBarBackButtonHidden()
        .interactiveDismissDisabled(repository.hasUnsavedChanges)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(String(localized: "common_cancel")) {
                    if repository.hasUnsavedChanges { discardAlert = true } else { repository.popRoute() }
                }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button(String(localized: "settings_save")) {
                    saving = true
                    Task { await repository.saveDraft(); saving = false }
                }.disabled(saving || authorizationTask != nil || (projectScope != nil && projectScope != loadedScope) || repository.draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || repository.draft.automation.model == nil)
            }
        }
        .alert(String(localized: "cron_discard_title"), isPresented: $discardAlert) {
            Button(String(localized: "cron_discard"), role: .destructive) { repository.discardDraft() }
            Button(String(localized: "cron_keep_editing"), role: .cancel) {}
        }
        .task(id: projectScope) {
            authorizationTask?.cancel()
            authorizationTask = nil
            loadedScope = nil
            projectModels = nil
            guard let scope = projectScope else { return }
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            let models = await repository.projectModels(for: scope)
            guard !Task.isCancelled, scope == projectScope else { return }
            installCatalog(models, for: scope)
        }
        .onDisappear {
            authorizationTask?.cancel()
            authorizationTask = nil
        }
        .sheet(isPresented: $modelPicker) {
            ModelPickerSheet(availableModels: scopedModels ?? [], detailsByReference: modelDetails,
                             activeModelId: repository.draft.automation.model ?? "", recentModels: [], onSelect: { model in
                let spec = modelDetails[model]?.reasoning
                reasoningReset = repository.draft.automation.selectModel(model,
                    supported: spec?.options.map(\.selection) ?? [], providerDefault: spec?.providerDefault ?? .automatic)
                modelPicker = false
            }, onDismiss: { modelPicker = false }, showsFastMode: false, usesLocalAccountCatalog: false)
        }
    }

    private var detailsSection: some View {
            Section(String(localized: "session_details_button")) {
                Picker(String(localized: "settings_linux_section_status"), selection: Binding(
                    get: { repository.draft.automation.status },
                    set: { repository.draft.automation.status = $0; repository.draft.automation.statusReason = nil }
                )) {
                    ForEach(CronTaskStatus.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                Picker(String(localized: "cron_runs_in"), selection: $repository.draft.automation.runMode) {
                    ForEach(CronRunMode.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                if repository.draft.automation.runMode == .selectedSession {
                    Picker(String(localized: "drawer_tab_chat"), selection: target) {
                        Text(String(localized: "cron_select_chat")).tag("")
                        ForEach(repository.sessionChoices.filter { !repository.draft.isEditing || $0.scopeID == repository.draft.scopeID }) { Text($0.title).tag($0.id) }
                    }
                }
                Picker(String(localized: "cron_run_project_label"), selection: Binding(
                    get: { repository.draft.scopeID }, set: { repository.selectProject($0) }
                )) {
                    ForEach(repository.state.scopes) { scope in Text(scope.displayName).tag(scope.scopeID) }
                }.disabled(repository.draft.isEditing || repository.draft.automation.runMode == .selectedSession)
                Button { modelPicker = true } label: {
                    LabeledContent(String(localized: "session_details_model"), value: modelDetails[repository.draft.automation.model ?? ""]?.displayName ?? repository.draft.automation.model ?? String(localized: "composer_select_model"))
                }.disabled(scopedModels?.isEmpty != false)
                if let scope = projectScope {
                    if loadedScope != scope {
                        ProgressView("remote_loading")
                    } else if let scopedModels {
                        if scopedModels.isEmpty || repository.draft.automation.model.map({ !scopedModels.contains($0) }) == true {
                            Text("provider_account_model_no_eligible").font(.footnote).foregroundStyle(.secondary)
                        }
                    } else {
                        Text("cron_project_models_unavailable").font(.footnote).foregroundStyle(.secondary)
                        Button("cron_authorize_project_models") { authorizeProjectModels(scope) }
                            .disabled(saving || authorizationTask != nil)
                            .accessibilityIdentifier("cron.projectModels.authorize")
                    }
                }
                Picker(String(localized: "model_detail_reasoning"), selection: reasoning) {
                    ForEach(reasoningOptions, id: \.self) { option in
                        Text(ModelDetailFormat.reasoningSelectionLabel(option)).tag(option)
                    }
                }
                if reasoningReset { Text("cron_reasoning_reset").font(.footnote).foregroundStyle(.secondary) }
                if repository.draft.automation.reasoning.type == "token_budget",
                   let range = modelDetails[repository.draft.automation.model ?? ""]?.reasoning.budgetRange {
                    TextField(String(localized: "cron_token_budget"), value: Binding(
                        get: { repository.draft.automation.reasoning.tokens ?? range.minTokens },
                        set: { repository.draft.automation.reasoning.tokens = min(range.maxTokens, max(range.minTokens, $0)) }
                    ), format: .number).keyboardType(.numberPad)
                }
                if repository.draft.isEditing {
                    Button(String(localized: "cron_copy_project")) { repository.beginCopy() }
                }
                if let reason = repository.draft.automation.statusReason { Text(reason).foregroundStyle(.orange) }
            }
    }

}

private struct CronTimingFields: View {
    @Binding var expression: String
    @State private var custom = false
    @Environment(\.locale) private var locale

    private var schedule: CronEditorSchedule { CronEditorSchedule(expression) }
    private var weekdayNames: [String] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = locale
        return calendar.weekdaySymbols
    }

    private func update(_ edit: (inout CronEditorSchedule) -> Void) {
        var value = schedule
        edit(&value)
        if let cron = value.expression { expression = cron }
    }

    private var frequency: Binding<CronEditorSchedule.Frequency> {
        Binding(get: { custom ? .custom : schedule.frequency }, set: { choice in
            custom = choice == .custom
            if choice != schedule.frequency { update { $0.frequency = choice } }
        })
    }

    // Keep the picker's reference day in UTC so today's daylight-saving
    // transition cannot silently change a future local hour.
    private var time: Binding<Date> {
        Binding(get: {
            Date(timeIntervalSinceReferenceDate: TimeInterval(schedule.hour * 3600 + schedule.minute * 60))
        }, set: { date in
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = TimeZone(secondsFromGMT: 0)!
            update {
                $0.hour = calendar.component(.hour, from: date)
                $0.minute = calendar.component(.minute, from: date)
            }
        })
    }

    var body: some View {
        Picker(String(localized: "cron_frequency"), selection: frequency) {
            ForEach(CronEditorSchedule.Frequency.allCases, id: \.self) { Text($0.label).tag($0) }
        }
        if frequency.wrappedValue == .weekly {
            let names = weekdayNames
            Picker(String(localized: "cron_weekday"), selection: Binding(
                get: { schedule.weekday }, set: { day in update { $0.weekday = day } }
            )) {
                ForEach([1, 2, 3, 4, 5, 6, 0], id: \.self) { Text(names[$0]).tag($0) }
            }
        }
        if frequency.wrappedValue == .custom {
            TextField(String(localized: "cron_expression_field_label"), text: $expression)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
        } else {
            DatePicker(String(localized: "cron_time"), selection: time, displayedComponents: .hourAndMinute)
                .environment(\.timeZone, TimeZone(secondsFromGMT: 0)!)
        }
    }
}

private struct CronRunDetailView: View {
    @Bindable var repository: CronRepository
    let runID: String

    var body: some View {
        Form {
            if let run = repository.state.history.first(where: { $0.runID == runID }) {
                Section("cron_run_section_overview") {
                    LabeledContent("cron_run_project_label", value: run.projectID == nil ? String(localized: "common_none") : run.projectName)
                    LabeledContent("settings_linux_section_status", value: run.resultCategory.label)
                    LabeledContent("cron_scheduled_at_label", value: formatCronEpoch(run.scheduledAtMs))
                    LabeledContent("cron_triggered_at_label", value: formatCronEpoch(run.triggeredAtMs))
                    if let startedAt = run.startedAtMs {
                        LabeledContent("cron_started_at_label", value: formatCronEpoch(startedAt))
                    }
                    if let finishedAt = run.finishedAtMs {
                        LabeledContent("cron_finished_at_label", value: formatCronEpoch(finishedAt))
                    }
                    if let model = run.actualModel { LabeledContent(String(localized: "session_details_model"), value: model) }
                    if run.sessionID != nil { Button(String(localized: "cron_open_chat")) { repository.openResultSession(run) } }
                    LabeledContent("cron_run_id_label", value: run.runID)
                }
                Section("settings_linux_section_tasks") {
                    Text(run.prompt)
                        .textSelection(.enabled)
                }
                if let result = run.resultText, !result.isEmpty {
                    Section("cron_result_section") {
                        Text(result)
                            .textSelection(.enabled)
                    }
                }
                if let error = run.errorMessage, !error.isEmpty {
                    Section("cron_error_section") {
                        Text(run.errorKind.map { String(localized: "cron_error_detail \($0.label) \(error)") } ?? error)
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                    }
                }
            } else {
                Text("cron_run_not_found")
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle("cron_run_detail_title")
        .navigationBarBackButtonHidden()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(String(localized: "onboarding_back")) { repository.popRoute() }
            }
        }
    }
}

private extension String {
    var firstCronLine: String? {
        split(whereSeparator: \.isNewline).first.map(String.init)
    }
}
