import SwiftUI
import UIKit

struct ProviderAccountsPage: View {
    @Environment(\.theme) private var theme
    let providerId: String
    let executionBindingId: String
    var providerName: String = ""
    var executionBindingIds: [String] = []
    let allowsAPIKey: Bool
    let allowsOAuth: Bool
    @State private var repository = ProviderAccountRepository.shared
    private enum AccountSheet: String, Identifiable { case add, deviceCode; var id: String { rawValue } }
    @State private var sheet: AccountSheet?
    @State private var confirmMetered = false

    @State private var pendingOrder: [String]?
    @State private var refreshID = 0
    private var accounts: [ProviderAccount] {
        let rows = repository.accounts(providerId: providerId)
        guard let pendingOrder, Set(pendingOrder) == Set(rows.map(\.id)) else { return rows }
        let byID = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        return pendingOrder.compactMap { byID[$0] }
    }

    @State private var feedback: String?

    private var guidance: String {
        [
            accounts.count > 1 ? String(localized: "provider_accounts_order_hint") : nil,
            providerId == "openai" && !repository.oauthSupported ? String(localized: "provider_account_remote_oauth_hint") : nil,
        ].compactMap { $0 }.joined(separator: "\n\n")
    }

    var body: some View {
        let rows = accounts
        let generation = repository.generation
        let revision = repository.snapshot.configRevision
        List {
            Section {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, account in
                    ProviderAccountSummary(account: account, rank: index + 1,
                        refreshID: refreshID, allowsOAuth: allowsOAuth)
                        .id("\(generation)-\(repository.snapshot.storeScope)-\(account.id)-\(account.identityGeneration)")
                    .swipeActions(edge: .leading, allowsFullSwipe: false) {
                        if index > 0 {
                            Button("provider_account_move_first", systemImage: "arrow.up.to.line") {
                                reorder(from: IndexSet(integer: index), to: 0, rows: rows, generation: generation, revision: revision)
                            }.tint(theme.accent)
                        }
                    }
                    .moveDisabled(pendingOrder != nil)
                    .accessibilityIdentifier("provider.account.\(account.accountId)")
                }
                .onMove { from, to in
                    reorder(from: from, to: to, rows: rows, generation: generation, revision: revision)
                }
                Button("provider_account_add_title", systemImage: "person.crop.circle.badge.plus") { sheet = .add }
                    .disabled(repository.busy || !repository.available || repository.snapshot.storeScope.isEmpty || (!allowsAPIKey && !(allowsOAuth && repository.oauthSupported)))
                    .accessibilityIdentifier("provider.account.add")
            } header: {
                if accounts.count > 1 { Text("provider_accounts_priority") }
            }
            if providerId == "openai" {
                Section {
                    HStack {
                        Toggle("provider_account_allow_metered", isOn: Binding(
                            get: { repository.snapshot.providerPolicies?[providerId]?.allowSubscriptionToMetered ?? false },
                            set: { allowed in
                                if allowed { confirmMetered = true }
                                else {
                                    Task { await perform(.init(action: "set_policy", providerId: providerId, allowSubscriptionToMetered: false)) }
                                }
                            }
                        ))
                        .disabled(repository.busy)
                        ProviderInfoButton(message: String(localized: "provider_account_metered_fee_hint"))
                    }
                }
            }
        }
        .confirmationDialog("provider_account_allow_metered", isPresented: $confirmMetered, titleVisibility: .visible) {
            Button("provider_account_allow_api_charges") {
                Task { await perform(.init(action: "set_policy", providerId: providerId, allowSubscriptionToMetered: true)) }
            }
            Button("common_cancel", role: .cancel) {}
        } message: {
            Text("provider_account_metered_consent")
        }
        .navigationTitle("provider_accounts_title")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !guidance.isEmpty { ProviderInfoButton(message: guidance) }
            if pendingOrder != nil {
                ProgressView().controlSize(.small).accessibilityLabel(Text("provider_accounts_priority"))
            }
            if rows.count > 1 { EditButton().disabled(repository.busy) }
        }
        .providerMessage($feedback)
        .disabled(repository.busy && pendingOrder == nil)
        .overlay { if repository.busy && pendingOrder == nil { ProgressView() } }
        .task {
            await refresh()
            if repository.deviceFlow != nil { sheet = .deviceCode }
        }
        .refreshable { await refresh(); refreshID &+= 1 }
        .onChange(of: repository.generation) { pendingOrder = nil }
        .onChange(of: repository.deviceFlow?.id) { _, id in
            if id != nil, sheet == nil { sheet = .deviceCode }
            else if id == nil, sheet == .deviceCode { sheet = nil }
        }
        .sheet(item: $sheet, onDismiss: {
            if repository.deviceFlow != nil { sheet = .deviceCode }
        }) { page in
            NavigationStack {
                switch page {
                case .add:
                    ProviderAccountAddPage(providerId: providerId, executionBindingId: executionBindingId,
                        providerName: providerName, executionBindingIds: executionBindingIds, allowsAPIKey: allowsAPIKey, allowsOAuth: allowsOAuth && repository.oauthSupported)
                case .deviceCode:
                    ProviderDeviceCodePage()
                }
            }
            .presentationDetents(page == .add ? [.medium, .large] : [.large])
            .presentationDragIndicator(.visible)
        }
    }

    private func refresh() async {
        if !(await repository.refresh()) { feedback = repository.errorMessage }
    }

    private func perform(_ command: ProviderAccountCommand) async {
        if !(await repository.perform(command)) { feedback = repository.errorMessage }
    }

    private func reorder(from source: IndexSet, to destination: Int, rows: [ProviderAccount],
                         generation: UInt64, revision: UInt64) {
        guard pendingOrder == nil, !repository.busy, repository.generation == generation,
              repository.snapshot.configRevision == revision, (0...rows.count).contains(destination),
              source.allSatisfy(rows.indices.contains) else { return }
        var ordered = rows
        ordered.move(fromOffsets: source, toOffset: destination)
        guard ordered != rows else { return }
        let ids = ordered.map(\.accountId)
        pendingOrder = ids
        Task {
            guard repository.generation == generation else { return }
            defer { if repository.generation == generation { pendingOrder = nil } }
            guard repository.snapshot.configRevision == revision else { return }
            await perform(.init(action: "reorder", providerId: providerId, accountIds: ids))
        }
    }
}

struct ChatAccountUsage: Equatable {
    let provider: String
    let id: String
    let generation: UInt64
    let tokens: UInt64
    let nanoUSD: UInt64

    static func summary(_ rows: [Self], for account: ProviderAccount) -> String {
        let matches = rows.filter { $0.provider == account.providerId && $0.id == account.accountId &&
            $0.generation == account.identityGeneration }
        guard !matches.isEmpty else { return "—" }
        let tokens = matches.reduce(UInt64.zero) { $0 + $1.tokens }
        let usd = matches.reduce(0.0) { $0 + Double($1.nanoUSD) } / 1e9
        return String(localized: "teams_usage_tokens_total \(tokens.formatted())") + " · " + usd.formatted(.currency(code: "USD").precision(.fractionLength(4)))
    }
}

struct ProviderAccountSummary: View {
    @Environment(\.theme) private var theme
    let account: ProviderAccount
    let rank: Int
    let refreshID: Int
    var usage: [ChatAccountUsage]? = nil
    var allowsOAuth = true
    var onDeviceCode: (() -> Void)? = nil
    @State private var confirmingRemoval = false
    @State private var feedback: String?
    private let repository = ProviderAccountRepository.shared
    @Environment(\.scenePhase) private var phase
    @State private var limits: AccountLimitReport?
    @State private var unavailable = false
    private var health: ProviderAccountHealth? { repository.health(for: account) }
    private var inactive: Bool { ["account_inactive", "inactive"].contains(health?.reason ?? "") }
    private var canRead: Bool {
        account.enabled && !inactive && account.authKind == "oauth" && account.executionBindingId == "openai-chatgpt"
            && health?.blocksLimits != true && repository.limitsLoader != nil
    }
    private var status: (String, Color) {
        if !account.enabled { return (String(localized: "provider_account_disabled"), .secondary) }
        if inactive { return (String(localized: "provider_account_inactive"), .secondary) }
        if canRead && limits?.status == "needs_auth" || health?.status == "needs_auth" && health?.reason != "credential_missing" {
            return (account.authKind == "oauth" ? String(localized: "provider_account_auth_invalid") : String(localized: "provider_account_key_invalid"), .red)
        }
        if health?.status == "quota_exhausted" || (canRead && (limits?.hours?.usedPercent == 100 || limits?.weekly?.usedPercent == 100)) {
            return (String(localized: "provider_account_quota"), theme.statusTesting)
        }
        guard let health else { return (String(localized: "provider_account_status_unverified"), .secondary) }
        return (health.displayStatus, health.status == "ready" ? .green : health.status == "disabled" ? .secondary : .red)
    }
    private var requiresAuth: Bool {
        account.enabled && !inactive && (health?.status == "needs_auth" || (canRead && limits?.status == "needs_auth"))
    }

    var body: some View {
        Group {
            if requiresAuth && account.authKind == "oauth" && allowsOAuth && repository.oauthSupported {
                Button { run("begin_oauth") } label: { summary.contentShape(Rectangle()) }
                    .buttonStyle(.plain)
                    .accessibilityHint(Text("mcp_reconnect"))
            } else {
                NavigationLink {
                    ProviderAccountDetailPage(accountId: account.accountId, allowsOAuth: allowsOAuth && repository.oauthSupported,
                        focusKey: requiresAuth && account.authKind == "api_key", onDeviceCode: onDeviceCode)
                } label: { summary }
            }
        }
        .disabled(repository.busy)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("provider_account_remove", systemImage: "trash") { confirmingRemoval = true }
                .tint(.red)
        }
        .confirmationDialog("provider_account_remove_confirm_title", isPresented: $confirmingRemoval, titleVisibility: .visible) {
            Button("provider_account_remove", role: .destructive) { run("remove") }
            Button("common_cancel", role: .cancel) {}
        } message: {
            Text(account.displayName)
        }
        .providerMessage($feedback)
    }

    private func run(_ action: String) {
        let generation = repository.generation
        let scope = repository.snapshot.storeScope
        Task {
            guard repository.generation == generation, repository.snapshot.storeScope == scope,
                  repository.snapshot.accounts.contains(where: { $0.accountId == account.accountId &&
                      $0.identityGeneration == account.identityGeneration }) else { return }
            if await repository.perform(.init(action: action, accountId: account.accountId)) {
                if action == "begin_oauth" { onDeviceCode?() }
            } else { feedback = repository.errorMessage }
        }
    }

    private var summary: some View {
        HStack(alignment: .top, spacing: 10) {
            Text(rank.formatted()).font(.caption.monospacedDigit()).foregroundStyle(.secondary).padding(.top, 6)
            ProviderBrandMark(providerID: account.providerId, name: account.displayName)
            VStack(alignment: .leading, spacing: 5) {
                Text(account.displayName).font(.body.weight(.medium))
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) { authentication; healthLabel }.fixedSize()
                    VStack(alignment: .leading, spacing: 4) { authentication; healthLabel }
                }
                if account.authKind == "api_key", let usage {
                    Text(String(localized: "provider_account_chat_usage") + " · " + ChatAccountUsage.summary(usage, for: account))
                        .monospacedDigit().foregroundStyle(.secondary)
                }
                if let until = health?.cooldownUntilMs, Double(until) > Date.now.timeIntervalSince1970 * 1000 {
                    HStack(spacing: 4) {
                        Text("provider_account_retry_after")
                        Text(Date(timeIntervalSince1970: Double(until) / 1000), style: .relative)
                    }.foregroundStyle(.secondary)
                }
                if canRead && limits?.status != "needs_auth" {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: 16) { meters }.fixedSize(horizontal: true, vertical: false)
                        VStack(alignment: .leading, spacing: 4) { meters }
                    }
                    if limits == nil && !unavailable { ProgressView().controlSize(.small) }
                    if unavailable { Text("provider_account_usage_unavailable").foregroundStyle(theme.danger) }
                }
                if account.enabled && health?.status != "disabled" {
                    ForEach(repository.scopedHealth(for: account).filter { $0.isLive }) { row in
                        Text(row.summary).foregroundStyle(row.reason == "quota_exhausted" ? theme.statusTesting : Color.secondary)
                    }
                }
                if repository.wasLastUsed(account) { Text("provider_account_last_selected").foregroundStyle(.secondary) }
            }.font(.caption)
        }
        .padding(.vertical, 4)
        .task(id: "\(phase)-\(canRead)-\(refreshID)") {
            guard canRead, let load = repository.limitsLoader else { limits = nil; unavailable = false; return }
            guard phase == .active else { return }
            let scope = repository.snapshot.storeScope
            let generation = repository.generation
            while !Task.isCancelled {
                let report = try? await load(scope, account)
                guard !Task.isCancelled, generation == repository.generation,
                      scope == repository.snapshot.storeScope, canRead else { return }
                limits = report.flatMap { try? JSONDecoder().decode(AccountLimitReport.self, from: Data($0.utf8)) }
                unavailable = limits?.hours == nil && limits?.weekly == nil && limits?.status != "needs_auth"
                if limits?.status == "needs_auth" { return }
                let delay = limits?.refreshDelay(now: Date.now.timeIntervalSince1970 * 1000) ?? 60
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                if let previous = limits {
                    limits = AccountLimitReport(shortWindow: previous.hours, week: previous.weekly, status: previous.status)
                }
            }
        }
    }

    private var authentication: some View {
        Text(account.authKind == "oauth" ? String(localized: "provider_account_auth_chatgpt") : String(localized: "provider_account_auth_api_key"))
            .foregroundStyle(.secondary)
    }

    private var healthLabel: some View {
        HStack(spacing: 5) {
            Circle().fill(status.1).frame(width: 6, height: 6).accessibilityHidden(true)
            Text(status.0).foregroundStyle(status.1 == .red || status.1 == theme.statusTesting ? status.1 : Color.primary)
        }
    }

    @ViewBuilder private var meters: some View {
        if let short = limits?.hours, let minutes = short.durationMins {
            let hours = (Double(minutes) / 60).formatted()
            meter(String(localized: "provider_account_usage_hours \(hours)"), short)
        }
        if let week = limits?.weekly { meter(String(localized: "provider_account_usage_week"), week) }
    }

    private func meter(_ title: String, _ window: AccountLimitReport.Window) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            let used = window.usedPercent.formatted() + "%"
            Text(title + " · " + String(localized: "provider_account_usage_used \(used)"))
                .fontWeight(.medium).monospacedDigit()
            ProgressView(value: window.usedPercent, total: 100).tint(window.usedPercent == 100 ? theme.statusTesting : theme.accent)
                .accessibilityHidden(true)
            if let reset = window.resetsAt {
                let time = Date(timeIntervalSince1970: reset / 1000).formatted(.dateTime.month().day().hour().minute())
                Text(String(localized: "provider_account_usage_reset \(time)")).foregroundStyle(.secondary)
            }
        }.padding(.top, 3)
    }
}

private extension ProviderAccountScopedHealth {
    var isLive: Bool { unavailableUntilMs.map { Double($0) > Date.now.timeIntervalSince1970 * 1000 } ?? true }
    var summary: String {
        let label: String = switch reason {
        case "rate_limited": String(localized: "provider_account_rate_limited")
        case "model_permission_denied": String(localized: "provider_account_model_forbidden")
        case "quota_exhausted": String(localized: "provider_account_quota")
        default: String(localized: "provider_account_temporarily_unavailable")
        }
        return scopeKind == "model" ? "\(scopeId) · \(label)" : label
    }
}

struct ProviderDeviceCodePage: View {
    @State private var repository = ProviderAccountRepository.shared
    @State private var feedback: String?
    var body: some View {
        Form {
            if let flow = repository.deviceFlow {
                Section {
                    Text(flow.userCode).font(.title.monospaced()).textSelection(.enabled)
                        .accessibilityIdentifier("provider.account.device-code")
                    Button("provider_account_device_copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = flow.userCode }
                    Link(destination: flow.verificationURL) { Label("provider_account_device_open_browser", systemImage: "safari") }
                        .accessibilityIdentifier("provider.account.verify")
                    Text("provider_account_device_choose_account")
                    LabeledContent("provider_account_device_expires") { Text(flow.expiresAt, style: .relative) }
                    ProgressView("provider_account_device_waiting")
                }
            }
        }
        .onChange(of: repository.errorMessage, initial: true) { _, error in feedback = error }
        .providerMessage($feedback)
        .navigationTitle("provider_account_device_title")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SettingsDismissAction(id: "provider.account.oauth.cancel") { repository.cancelDeviceOAuth() }
        }
        .interactiveDismissDisabled()
    }
}

// Official credential pages; custom providers have no inferred destination.
private func providerCredentialManagementURL(_ providerID: String) -> URL? {
    let address: String
    switch providerID {
    case "anthropic": address = "https://console.anthropic.com/settings/keys"
    case "openai": address = "https://platform.openai.com/api-keys"
    case "xai": address = "https://console.x.ai"
    case "deepseek": address = "https://platform.deepseek.com/api_keys"
    case "kimi": address = "https://platform.kimi.com/console/api-keys"
    case "kimi-code": address = "https://www.kimi.com/code/console"
    case "gemini": address = "https://aistudio.google.com/app/apikey"
    case "openrouter": address = "https://openrouter.ai/settings/keys"
    case "zai": address = "https://z.ai/manage-apikey/apikey-list"
    case "glm-coding": address = "https://bigmodel.cn/usercenter/proj-mgmt/apikeys"
    case "github-copilot": address = "https://github.com/settings/tokens"
    default: return nil
    }
    return URL(string: address)
}

private struct ProviderAccountAddPage: View {
    @Environment(\.dismiss) private var dismiss
    let providerId: String
    let executionBindingId: String
    var providerName: String = ""
    var executionBindingIds: [String] = []
    let allowsAPIKey: Bool
    let allowsOAuth: Bool
    @State private var repository = ProviderAccountRepository.shared
    @State private var name = ""
    @State private var selectedBinding = ""
    @State private var secret = ""
    @State private var oauth = false
    @State private var showAccountOptions = false
    @State private var createdAccountID: String?
    @State private var submissionGeneration: UInt64?
    @State private var accountIdentityGeneration: UInt64?
    @State private var validationError: String?
    @State private var submitting = false

    var body: some View {
        Form {
            Section {
                if !usesOAuth && executionBindingIds.count > 1 {
                    Picker("provider_account_scope_connection", selection: $selectedBinding) {
                        ForEach(executionBindingIds, id: \.self) { Text($0).tag($0) }
                    }.disabled(createdAccountID != nil)
                }
                if allowsAPIKey && allowsOAuth {
                    Picker("provider_account_auth_method", selection: $oauth) {
                        Text("provider_account_auth_api_key").tag(false)
                        Text(verbatim: "ChatGPT").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .disabled(createdAccountID != nil)
                }
                if allowsAPIKey && !usesOAuth {
                    SecureField("provider_account_auth_api_key", text: $secret)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("provider.account.api-key")
                        .disabled(createdAccountID != nil)
                    if let url = providerCredentialManagementURL(selectedBinding.isEmpty ? executionBindingId : selectedBinding) {
                        Link("provider_account_manage_api_key", destination: url)
                            .accessibilityIdentifier("provider.account.manage-api-key")
                    }
                }
            } header: {
                HStack {
                    ProviderBrandMark(providerID: providerId, name: defaultAccountName)
                    Text(defaultAccountName)
                    if usesOAuth { ProviderInfoButton(message: String(localized: "provider_account_device_choose_account")) }
                }
            }
            Section {
                Button { showAccountOptions.toggle() } label: {
                    HStack {
                        Text("settings_section_advanced")
                        Spacer()
                        Image(systemName: showAccountOptions ? "chevron.up" : "chevron.down")
                            .font(.caption.weight(.semibold))
                    }
                }
                .accessibilityIdentifier("provider.account.options")
                if showAccountOptions {
                    TextField("provider_account_optional_name", text: $name, prompt: Text(defaultAccountName))
                        .accessibilityIdentifier("provider.account.name")
                        .disabled(createdAccountID != nil)
                }
            }
            if submitting { Section { ProgressView("provider_account_adding") } }
        }
        .disabled(submitting || repository.busy)
        .navigationTitle("provider_account_add_title")
        .navigationBarTitleDisplayMode(.inline)
        .providerMessage($validationError, identifier: "provider.account.add.error")
        .toolbar {
            #if DEBUG
            if ProcessInfo.processInfo.environment["LINGXI_PROVIDER_ACCOUNT_COMPONENT_TEST"] == "1" {
                ToolbarItem(placement: .bottomBar) {
                    Button("Release fixture request") { ProviderAccountFixtureGate.release() }
                        .accessibilityIdentifier("provider.account.fixture.release")
                }
            }
            #endif
            SettingsDismissAction(id: "provider.account.cancel", enabled: !submitting && !repository.busy) { dismiss() }
            if usesOAuth {
                // Keep the sign-in consequence visible before starting authorization.
                ToolbarItem(placement: .confirmationAction) {
                    Button("provider_account_add_and_sign_in", action: add)
                        .disabled(submitting || repository.busy)
                        .accessibilityIdentifier("provider.account.submit")
                }
            } else {
                SettingsConfirmAction(id: "provider.account.submit", label: "workspace_confirm_add",
                                      enabled: !submitting && !repository.busy, action: add)
            }
        }
        .onAppear { selectedBinding = executionBindingIds.first ?? executionBindingId }
        .onChange(of: repository.snapshot.storeScope) { _, _ in secret = ""; dismiss() }
        .interactiveDismissDisabled(submitting || repository.busy)
        .onDisappear { secret = "" }
    }

    private var defaultAccountName: String { providerName.isEmpty ? providerId : providerName }

    private var usesOAuth: Bool { allowsOAuth && (!allowsAPIKey || oauth) }

    private func add() {
        let accountID = createdAccountID ?? UUID().uuidString.lowercased()
        let authenticatesWithOAuth = usesOAuth
        let kind = authenticatesWithOAuth ? "oauth" : "api_key"
        let enteredName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let submittedName = enteredName.isEmpty ? defaultAccountName : enteredName
        guard authenticatesWithOAuth || !secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            validationError = String(localized: "provider_account_api_key_required"); return
        }
        validationError = nil
        guard !submitting else { return }
        submitting = true
        let submittedSecret = authenticatesWithOAuth ? nil : secret
        let binding = selectedBinding.isEmpty ? (executionBindingIds.first ?? executionBindingId) : selectedBinding
        let actualBinding = authenticatesWithOAuth && providerId == "openai" ? "openai-chatgpt" : binding
        let isRetry = createdAccountID != nil
        if !isRetry { name = submittedName; createdAccountID = accountID; submissionGeneration = repository.generation }
        Task {
            defer {
                submitting = false
                if validationError == nil { validationError = repository.errorMessage }
            }
            guard submissionGeneration == repository.generation else {
                validationError = String(localized: "provider_account_host_changed"); return
            }
            if isRetry {
                guard await repository.refresh(), submissionGeneration == repository.generation else { return }
            }
            if let existing = repository.snapshot.accounts.first(where: { $0.accountId == accountID }) {
                guard verifyIdentity(existing, binding: actualBinding, kind: kind, name: submittedName) else { return }
            } else {
                guard accountIdentityGeneration == nil else {
                    validationError = String(localized: "provider_account_identity_changed"); return
                }
                let added = await repository.perform(.init(action: "add", providerId: providerId,
                    accountId: accountID, displayName: submittedName,
                    executionBindingId: actualBinding, authKind: kind), credential: submittedSecret)
                guard submissionGeneration == repository.generation else { return }
                if let existing = repository.snapshot.accounts.first(where: { $0.accountId == accountID }) {
                    guard verifyIdentity(existing, binding: actualBinding, kind: kind, name: submittedName) else { return }
                }
                guard added else { return }
                guard accountIdentityGeneration != nil else {
                    validationError = String(localized: "provider_account_unconfirmed"); return
                }
            }
            guard submissionGeneration == repository.generation else { return }
            secret = ""
            if authenticatesWithOAuth {
                guard await repository.perform(.init(action: "begin_oauth", accountId: accountID)) else { return }
            }
            dismiss()
        }
    }

    private func verifyIdentity(_ account: ProviderAccount, binding: String, kind: String, name: String) -> Bool {
        guard account.providerId == providerId, account.executionBindingId == binding,
              account.authKind == kind, account.displayName == name,
              accountIdentityGeneration == nil || accountIdentityGeneration == account.identityGeneration else {
            validationError = String(localized: "provider_account_identity_changed")
            return false
        }
        accountIdentityGeneration = account.identityGeneration
        return true
    }

}

private struct ProviderAccountDetailPage: View {
    @Environment(\.dismiss) private var dismiss
    let accountId: String
    let allowsOAuth: Bool
    var focusKey = false
    var onDeviceCode: (() -> Void)? = nil
    @FocusState private var editingKey: Bool
    @State private var repository = ProviderAccountRepository.shared
    @State private var name = ""
    @State private var secret = ""
    @State private var confirmingDelete = false
    @State private var feedback: String?

    private var account: ProviderAccount? { repository.snapshot.accounts.first { $0.accountId == accountId } }

    var body: some View {
        Form {
            if let account {
                Section {
                    TextField("provider_account_name", text: $name)
                    Button("provider_account_rename") { run(.init(action: "update", accountId: accountId, displayName: name)) }
                        .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name == account.displayName)
                    Toggle("plugins_enabled", isOn: Binding(get: { account.enabled }, set: {
                        run(.init(action: "set_enabled", accountId: accountId, enabled: $0))
                    }))
                    LabeledContent("provider_account_auth_method", value: account.authKind == "oauth" ? "OAuth" : String(localized: "provider_account_auth_api_key"))
                    if let health = repository.health(for: account) {
                        LabeledContent("session_details_status", value: health.displayStatus)
                        if let reason = health.displayReason { Text(reason).foregroundStyle(.secondary) }
                        if let until = health.cooldownUntilMs, Double(until) > Date.now.timeIntervalSince1970 * 1000 {
                            LabeledContent("provider_account_retry_after") { Text(Date(timeIntervalSince1970: Double(until) / 1000), style: .relative) }
                        }
                    }
                }
                Section {
                    if account.authKind == "oauth" {
                        if allowsOAuth {
                            Button("mcp_reconnect") { run(.init(action: "begin_oauth", accountId: accountId)) }
                        }
                        Button("provider_account_logout", role: .destructive) { run(.init(action: "logout", accountId: accountId)) }
                    } else {
                        SecureField("provider_account_replacement_key", text: $secret)
                            .focused($editingKey)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        if let url = providerCredentialManagementURL(account.executionBindingId) {
                            Link("provider_account_manage_api_key", destination: url)
                        }
                        Button("provider_account_replace_key") {
                            Task {
                                if await repository.perform(.init(action: "set_credential", accountId: accountId), credential: secret) { secret = "" }
                                else { feedback = repository.errorMessage }
                            }
                        }.disabled(secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    Button("provider_account_test") { run(.init(action: "test", accountId: accountId)) }
                        .accessibilityIdentifier("provider.account.test")
                }
                if repository.scopedHealth(for: account).contains(where: { $0.isLive }) {
                    Section("provider_account_temporarily_unavailable") {
                        ForEach(repository.scopedHealth(for: account).filter { $0.isLive }) { health in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(health.scopeKind == "model" ? String(localized: "session_details_model") : String(localized: "provider_account_scope_connection"))
                                    .font(.caption).foregroundStyle(.secondary)
                                Text(health.summary)
                                    .font(.caption).foregroundStyle(.secondary)
                                if let until = health.unavailableUntilMs {
                                    LabeledContent("provider_account_retry_after") { Text(Date(timeIntervalSince1970: Double(until) / 1000), style: .relative) }
                                }
                            }
                        }
                    }
                }
                if account.providerId == "openai", account.executionBindingId == "openai", account.authKind == "api_key" {
                    Section {
                        Toggle("provider_account_additional_openai_models", isOn: Binding(
                            get: { account.additionalOpenaiModels ?? false },
                            set: { run(.init(action: "set_additional_openai_models", accountId: accountId, enabled: $0)) }
                        ))
                    } footer: {
                        Text("provider_account_additional_openai_models_desc")
                    }
                }
                Section {
                    Button("provider_account_remove", role: .destructive) { confirmingDelete = true }
                }
            }
        }
        .providerMessage($feedback)
        .disabled(repository.busy)
        .navigationTitle(account?.displayName ?? String(localized: "provider_accounts_title"))
        .navigationBarTitleDisplayMode(.inline)
        .task { name = account?.displayName ?? ""; editingKey = focusKey }
        .onChange(of: repository.snapshot.storeScope) { _, _ in secret = ""; name = ""; dismiss() }
        .onDisappear { secret = "" }
        .confirmationDialog("provider_account_remove_confirm_title", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("provider_account_remove", role: .destructive) {
                Task {
                    if await repository.perform(.init(action: "remove", accountId: accountId)) { dismiss() }
                    else { feedback = repository.errorMessage }
                }
            }
        }
    }

    private func run(_ command: ProviderAccountCommand) {
        Task {
            if await repository.perform(command) {
                if command.action == "begin_oauth" { onDeviceCode?() }
                if command.action == "test" { feedback = String(localized: "provider_account_test_success") }
            } else {
                feedback = repository.errorMessage
            }
        }
    }
}

#if DEBUG
@MainActor
enum ProviderAccountFixtureGate {
    static var pending: CheckedContinuation<Void, Never>?
    static func release() { pending?.resume(); pending = nil }
}

/// Isolated UI fixture. Enabled only by the explicit component-test launch flag.
@MainActor
struct ProviderAccountComponentTestFixture: View {
    @State private var ready = false
    @State private var accountID: String?
    @State private var accountName = ""
    @State private var beginAttempts = 0
    @State private var identityGeneration = 1

    var body: some View {
        NavigationStack {
            if ready {
                ProviderAccountsPage(providerId: "openai", executionBindingId: "openai-chatgpt",
                    allowsAPIKey: false, allowsOAuth: true)
            } else {
                ProgressView()
            }
        }
        .task {
            let repository = ProviderAccountRepository.shared
            repository.configure(load: { try snapshot() }, command: { raw, _ in
                let command = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any]
                switch command?["action"] as? String {
                case "add":
                    guard accountID == nil, let id = command?["accountId"] as? String,
                          command?["providerId"] as? String == "openai",
                          command?["authKind"] as? String == "oauth",
                          command?["executionBindingId"] as? String == "openai-chatgpt" else {
                        throw NSError(domain: "fixture", code: 1, userInfo: [NSLocalizedDescriptionKey: "Duplicate or invalid account"])
                    }
                    await withCheckedContinuation { ProviderAccountFixtureGate.pending = $0 }
                    accountID = id
                    accountName = command?["displayName"] as? String ?? ""
                    throw NSError(domain: "fixture", code: 4, userInfo: [NSLocalizedDescriptionKey: "Synthetic lost add reply"])
                case "begin_oauth":
                    guard command?["accountId"] as? String == accountID else {
                        throw NSError(domain: "fixture", code: 2, userInfo: [NSLocalizedDescriptionKey: "Wrong account"])
                    }
                    beginAttempts += 1
                    if beginAttempts == 1 {
                        if ProcessInfo.processInfo.environment["LINGXI_PROVIDER_ACCOUNT_IDENTITY_CHANGE"] == "1" { identityGeneration = 2 }
                        throw NSError(domain: "fixture", code: 3, userInfo: [NSLocalizedDescriptionKey: "Synthetic authorization failure"])
                    }
                    return try json(["mode": "device_code", "flow_id": "fixture-flow", "account_id": accountID!,
                        "user_code": "TEST-CODE", "verification_url": "https://example.com/authorize",
                        "interval_seconds": 60, "expires_in_seconds": 900])
                case "cancel_oauth": return try snapshot()
                default: throw ProviderAccountError.invalidResponse
                }
            })
            await repository.refresh()
            ready = true
        }
    }

    private func snapshot() throws -> String {
        var rows: [[String: Any]] = []
        if let accountID {
            rows = [["accountId": accountID, "providerId": "openai", "displayName": accountName,
                     "authKind": "oauth", "executionBindingId": "openai-chatgpt", "enabled": true,
                     "credentialRef": ["storeScope": "component-test"],
                     "userPriority": 0, "configRevision": 2, "identityGeneration": identityGeneration]]
        }
        return try json(["storeScope": "component-test", "configRevision": accountID == nil ? 1 : 2,
                         "accounts": rows, "health": [], "modelEntitlements": [], "modelAvailability": [], "scopedHealth": []])
    }

    private func json(_ value: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
    }
}
#endif
