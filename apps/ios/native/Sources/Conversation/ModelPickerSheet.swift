import SwiftUI

/// The composer's model picker.
///
/// A sheet rather than a popover anchored to the chip. The popover was sized by
/// the composer's own height proposal and had to measure its content to grow at
/// all; adding a search field made that worse, because focusing it raises the
/// keyboard over exactly the space the popover occupies. A sheet is laid out by
/// the system, so the keyboard and the list negotiate their own space and the
/// list can use the full screen — which the "recent" section needs.
///
/// Rows carry the provider-QUALIFIED reference. Picking one submits that
/// reference verbatim, so two providers exposing the same wire id stay distinct.
struct ModelPickerSheet: View {
    @Environment(\.theme) private var t
    @State private var repository = ProviderRepository.shared

    /// The engine's curated references (`ClientEvent::ModelList.models`).
    let availableModels: [String]
    let detailsByReference: [String: ModelRuntimeDetails]
    /// The reference the engine reports as active, for the checkmark.
    let activeModelId: String
    /// References the user picked before, most-recent-first.
    let recentModels: [String]
    let onSelect: (String) -> Void
    let onDismiss: () -> Void

    var reasoningModelId: String? = nil
    var reasoningSelection: String = "automatic"
    var reasoningOptions: [ConversationReasoningOption] = []
    var reasoningBudgetRange: ClosedRange<UInt64>? = nil
    var reasoningDisabledReason: String? = nil
    var controlsPending = false
    var controlsError: String? = nil
    var onSelectReasoning: (String) -> Void = { _ in }
    var fastModeEnabled = false
    var fastModePending = false
    var fastModeError: String? = nil
    var onSetFastMode: (Bool) -> Void = { _ in }
    var showsFastMode = true
    var usesLocalAccountCatalog = true
    var accountUsage: [ChatAccountUsage]? = nil
    var showEffortOptions = false
    var sessionEngine: EngineConversationSource? = nil
    @State private var expandedAccounts = false
    @State private var showingAccountCode = false

    @State private var requestedModel: String?
    @State private var detent: PresentationDetent = .large
    @State private var searchPresented = false
    @State private var query = ""
    @State private var selectedDetails: ModelRuntimeDetails?

    var body: some View {
        let projected = usesLocalAccountCatalog ? ProviderAccountRepository.shared.snapshot.modelAvailability.map {
            "\($0.executionBindingId)/\($0.modelId)"
        } : []
        let references = Self.modelReferences(available: availableModels, projected: projected,
                                               usesLocalAccountCatalog: usesLocalAccountCatalog, localFilter: { $0 })
        let projection = usesLocalAccountCatalog ? repository.pickerModels(references)
            : (visible: references, eligible: Set(references))
        let visibleModels = projection.visible
        let matches = ModelDisplay.filter(visibleModels, matching: query, detailsByReference: detailsByReference)
        let surviving = Set(matches)
        let recentMatches = recentModels.filter { surviving.contains($0) }
        let sections = ModelDisplay.pickerSections(for: matches, detailsByReference: detailsByReference,
                                                    eligibleReferences: projection.eligible.intersection(surviving))
        return NavigationStack {
            List {
                if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    if showEffortOptions { modelOptionsSection }
                    Section {
                        if !showEffortOptions {
                            NavigationLink {
                                Form { modelOptionsSection }
                                    .navigationTitle("composer_model_options")
                                    .navigationBarTitleDisplayMode(.inline)
                                    .toolbar { closeToolbar }
                            } label: {
                                LabeledContent("composer_model_options") {
                                    Text(ModelDisplay.shortName(for: activeModelId))
                                        .foregroundStyle(Color.secondary)
                                        .multilineTextAlignment(.trailing)
                                }
                            }
                            .accessibilityIdentifier("composer.model.options")
                        }
                        if usesLocalAccountCatalog, let sessionEngine, let owner = sessionEngine.sessionAccountOwner,
                           owner.model == activeModelId {
                            NavigationLink {
                                SessionAccountPicker(engine: sessionEngine, owner: owner)
                                    .id(owner)
                            } label: {
                                Label("composer_account_session", systemImage: "person.crop.circle")
                            }
                            .disabled(modelSwitchPending || controlsPending || fastModePending)
                            .accessibilityIdentifier("composer.account.session")
                        }
                        if usesLocalAccountCatalog, let accountUsage {
                            accountOverview(accountUsage)
                        }
                        if modelSwitchPending {
                            ProgressView("composer_model_updating")
                        }
                        if let error = controlsError ?? fastModeError {
                            Label(error, systemImage: "exclamationmark.triangle")
                                .font(.footnote)
                                .foregroundStyle(.red)
                        }
                    }
                }

                if let emptyStateKey = Self.emptyStateKey(
                    query: query,
                    visibleModels: visibleModels,
                    matches: matches
                ) {
                    Text(LocalizedStringKey(emptyStateKey))
                        .font(.footnote)
                        .foregroundStyle(t.text3)
                        .listRowBackground(Color.clear)
                } else {
                    if !recentMatches.isEmpty {
                        Section("composer_recent_models") {
                            ForEach(recentMatches, id: \.self) { row($0, slot: "recent") }
                        }
                    }
                    ForEach(sections) { section in
                        Section {
                            ForEach(section.models.map(\.reference), id: \.self) {
                                row($0, slot: "provider")
                            }
                        } header: {
                            Text(section.name)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollDismissesKeyboard(.immediately)
            // `.always`, not the default: an automatically-placed search field
            // hides under the title until the list is dragged down, and a picker
            // whose whole point is "find your model" should not make the user
            // discover the search box by scrolling up.
            .searchable(
                text: $query,
                isPresented: $searchPresented,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "composer_search_models_placeholder")
            .navigationTitle("composer_select_model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { closeToolbar }
            .accessibilityIdentifier("composer.model.menu")
        }
        .presentationDetents([.medium, .large], selection: $detent)
        .onChange(of: activeModelId) { _, value in
            if requestedModel == value { requestedModel = nil }
        }
        .onChange(of: controlsError) { _, error in
            if error != nil { requestedModel = nil }
        }
        .task { if usesLocalAccountCatalog { await ProviderAccountRepository.shared.refresh() } }
        .presentationDragIndicator(.visible)
        .sheet(isPresented: $showingAccountCode) {
            NavigationStack { ProviderDeviceCodePage() }
                .onChange(of: ProviderAccountRepository.shared.deviceFlow?.id, initial: true) { _, id in
                    if id == nil { showingAccountCode = false }
                }
        }
        .sheet(item: $selectedDetails) { details in
            ModelDetailsSheet(
                details: details,
                accent: ModelDisplay.color(for: details.reference)
            )
        }
    }

    private var closeToolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("common_close", action: onDismiss)
                .accessibilityIdentifier("composer.model.close")
        }
    }

    private var modelOptionsSection: some View {
        Section {
            ConversationEffortControl(
                selection: reasoningSelection,
                options: reasoningOptions,
                budgetRange: reasoningBudgetRange,
                disabledReason: reasoningDisabledReason,
                pending: controlsPending || modelSwitchPending,
                onSelect: onSelectReasoning
            )
            .id(activeModelId)
            if showsFastMode && detailsByReference[activeModelId]?.supportsFastMode == true {
                Toggle("composer_fast_mode", isOn: Binding(get: { fastModeEnabled }, set: onSetFastMode))
                    .disabled(fastModePending || modelSwitchPending)
                    .accessibilityIdentifier("composer.model.fast-mode")
            }
        } header: {
            Text(ModelDisplay.shortName(for: activeModelId))
        } footer: {
            if let error = controlsError ?? fastModeError {
                Text(error).foregroundStyle(.red)
            }
        }
    }

    private var modelSwitchPending: Bool {
        (requestedModel != nil && requestedModel != activeModelId)
            || (reasoningModelId != nil && reasoningModelId != activeModelId)
    }

    @ViewBuilder private func accountOverview(_ usage: [ChatAccountUsage]) -> some View {
        let binding = String(activeModelId.prefix { $0 != "/" })
        let directory = ProviderAccountRepository.shared
        let provider = directory.snapshot.accounts.first { $0.executionBindingId == binding }?.providerId ?? binding
        let accounts = directory.accounts(providerId: provider)
        if !accounts.isEmpty {
            Button {
                expandedAccounts.toggle()
            } label: {
                HStack {
                    LabeledContent("provider_accounts_title") {
                        Text(accounts.map(\.displayName).joined(separator: " · ")).lineLimit(1)
                    }
                    Image(systemName: expandedAccounts ? "minus" : "plus").foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("composer.model.accounts")
            if expandedAccounts {
                ForEach(Array(accounts.enumerated()), id: \.element.id) { index, account in
                    ProviderAccountSummary(account: account, rank: index + 1, refreshID: 0, usage: usage,
                        onDeviceCode: { showingAccountCode = true })
                        .id("\(directory.generation)-\(directory.snapshot.storeScope)-\(account.id)-\(account.identityGeneration)")
                }
                if let profile = repository.profiles.map(\.profile).first(where: {
                    repository.logicalProviderID(for: $0) == provider &&
                    (repository.engineProfileID(for: $0) == binding || repository.executionBindingIDs(for: $0).contains(binding))
                }) {
                    NavigationLink {
                        ProviderAccountsPage(providerId: provider, executionBindingId: repository.engineProfileID(for: profile),
                            providerName: profile.name, executionBindingIds: repository.executionBindingIDs(for: profile),
                            allowsAPIKey: profile.presetID != "openai-chatgpt",
                            allowsOAuth: repository.accountOAuthAvailable(for: profile))
                    } label: {
                        Label("provider_accounts_manage", systemImage: "person.2")
                    }
                }
            }
        }
    }

    static func modelReferences(available: [String], projected: [String], usesLocalAccountCatalog: Bool,
                                localFilter: ([String]) -> [String]) -> [String] {
        var seen = Set<String>()
        let references = (available + (usesLocalAccountCatalog ? projected : [])).filter { seen.insert($0).inserted }
        return usesLocalAccountCatalog ? localFilter(references) : references
    }

    static func emptyStateKey(
        query: String,
        visibleModels: [String],
        matches: [String]
    ) -> String? {
        guard matches.isEmpty else { return nil }
        return query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && visibleModels.isEmpty
            ? "composer_no_visible_models"
            : "composer_no_matching_models"
    }

    /// One selectable row.
    ///
    /// `slot` distinguishes the recent copy of a model from the copy under its
    /// own provider. Both are real, tappable rows, so they cannot share an
    /// accessibility identifier — a UI-test query for a bare reference would
    /// match two elements and fail with "Multiple matching elements found".
    @ViewBuilder
    private func row(_ reference: String, slot: String) -> some View {
        let item = ModelDisplay.item(for: reference, detailsByReference: detailsByReference)
        HStack(spacing: 10) {
            Button {
                searchPresented = false
                query = ""
                requestedModel = reference == activeModelId ? nil : reference
                onSelect(reference)
            } label: {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.name)
                            .font(.body)
                            .foregroundStyle(Color.primary)
                        // The provider header supplies context; repeat only
                        // a distinct wire ID so similar model names stay clear.
                        if item.name != item.modelId {
                            Text(item.modelId)
                                .font(.subheadline)
                                .foregroundStyle(Color.secondary)
                                .lineLimit(2)
                        }
                    }
                    .frame(minHeight: 44, alignment: .leading)
                    Spacer(minLength: 8)
                    if reference == activeModelId {
                        Image(systemName: "checkmark")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(t.accent)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .accessibilityAddTraits(reference == activeModelId ? [.isSelected] : [])
            .disabled(modelSwitchPending || controlsPending)
            .accessibilityIdentifier("composer.model.\(slot).row.\(reference)")

            if item.details != nil {
                Button {
                    selectedDetails = item.details
                } label: {
                    Image(systemName: "info.circle")
                        .font(.body)
                        .foregroundStyle(t.accent)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "composer_model_details"))
                .accessibilityValue(item.name)
                .accessibilityIdentifier("composer.model.\(slot).info.\(reference)")
            }
        }
    }
}

/// Session routing is separate from the existing account-management page.
/// Choosing a row never edits account credentials or the global fallback order.
private struct SessionAccountPicker: View {
    struct Confirmation {
        let action: SessionAccountDirectory.Action
        let label: String
        let reference: String
    }

    let engine: EngineConversationSource
    let owner: EngineConversationSource.SessionAccountOwner
    private let repository = ProviderAccountRepository.shared
    @State private var selection: SessionAccountSelection?
    @State private var ready = false
    @State private var busy = false
    @State private var failed = false
    @State private var confirmation: Confirmation?

    var body: some View {
        let directory = ProviderRepository.shared.sessionAccounts(
            model: owner.model, snapshot: repository.snapshot, selection: selection)
        List {
            if busy || (!ready && !failed) {
                ProgressView("composer_model_updating")
            }
            if failed || repository.snapshotReadFailed {
                Section {
                    Label("composer_account_failed", systemImage: "exclamationmark.triangle")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button("common_retry") { Task { await load(refresh: true) } }
                }
            }
            if ready {
                Section {
                    Button { apply(.automatic) } label: {
                        HStack {
                            Text("composer_account_auto")
                            Spacer()
                            if selection == nil { Image(systemName: "checkmark") }
                        }
                    }
                    .disabled(selection == nil)
                    .accessibilityIdentifier("composer.account.auto")
                }
                if directory.rows.isEmpty {
                    Text("composer_no_visible_models").foregroundStyle(.secondary)
                }
                ForEach(directory.rows) { row in
                    accountSection(row, directory: directory)
                }
            }
        }
        .disabled(busy || repository.busy)
        .navigationTitle("composer_account_session")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: owner) { await load(refresh: false) }
        .alert("composer_account_metered", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { pending in
            Button("common_cancel", role: .cancel) {}
            Button("common_ok") { apply(pending.action, confirmed: true) }
        } message: { pending in
            Text(verbatim: pending.label + "\n" + pending.reference)
        }
    }

    @ViewBuilder
    private func accountSection(_ row: SessionAccountDirectory.Row, directory: SessionAccountDirectory) -> some View {
        let pinned = directory.pinned?.id == row.id
        Section {
            if let target = row.models.first {
                Button { choose(row, reference: target) } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        if pinned {
                            Label("composer_account_pinned", systemImage: "pin.fill")
                        } else {
                            Label("composer_account_pin", systemImage: "pin")
                        }
                        Text(verbatim: target).foregroundStyle(.secondary).font(.caption)
                    }
                }
                .disabled(pinned)
                .accessibilityIdentifier("composer.account.pin")
            }
            if directory.subscriptions.count > 1, directory.subscriptions.contains(where: { $0.id == row.id }) {
                Button { apply(.prefer(row.id)) } label: {
                    HStack {
                        Text("composer_account_first")
                        Spacer()
                        if selection?.pinned == nil, selection?.order.first == row.id {
                            Image(systemName: "checkmark")
                        }
                    }
                }
                .accessibilityIdentifier("composer.account.first")
            }
            DisclosureGroup("composer_account_models") {
                ForEach(row.models, id: \.self) { reference in
                    Button { choose(row, reference: reference) } label: {
                        HStack {
                            Text(verbatim: String(reference.drop(while: { $0 != "/" }).dropFirst()))
                            Spacer()
                            if pinned && reference == owner.model { Image(systemName: "checkmark") }
                        }
                    }
                    .disabled(pinned && reference == owner.model)
                }
            }
        } header: {
            Text(verbatim: row.label + " · " + ModelDisplay.providerName(for: row.account.executionBindingId))
                .textCase(nil)
        }
    }

    private func choose(_ row: SessionAccountDirectory.Row, reference: String) {
        let action = SessionAccountDirectory.Action.pin(row.id, reference)
        if row.account.authKind == "api_key" {
            confirmation = Confirmation(action: action, label: row.label, reference: reference)
        } else {
            apply(action)
        }
    }

    private func load(refresh: Bool) async {
        do {
            if refresh { _ = await repository.refresh() }
            let value = try await engine.sessionAccount(for: owner)
            guard !Task.isCancelled, engine.sessionAccountOwner == owner else { return }
            selection = value
            ready = true
            failed = false
        } catch {
            if !Task.isCancelled { failed = true }
        }
    }

    private func apply(_ action: SessionAccountDirectory.Action, confirmed: Bool = false) {
        guard ready, !busy, engine.sessionAccountOwner == owner else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await engine.changeSessionAccount(action, owner: owner, previous: selection, confirmed: confirmed)
                if engine.sessionAccountOwner == owner { await load(refresh: false) }
            } catch {
                if engine.sessionAccountOwner == owner { failed = true }
            }
        }
    }
}
