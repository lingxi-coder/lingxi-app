import SwiftUI

/// MCP's three storage scopes are independent of settings file layers.
private enum MCPAdminDirectoryTab: String, Hashable {
    case publicDirectory
    case personal
}

private enum PendingPublicMCPAction {
    case navigate(scope: String, name: String?)
    case useTemplate(PublicExtensionItem, MCPTemplateReview)
    case openExisting(name: String)
    case approveAll(name: String, access: MCPProjectAccess, generation: Int, document: String?)
    case removeExisting(name: String, scope: String, revision: String, generation: Int)
}

struct DesktopMCPAdminPage: View {
    let host: SettingsHost
    @Environment(\.openURL) private var openURL
    var initialName: String? = nil
    var initialScope: String? = nil
    @State private var initialSelectionError: String?
    @State private var initialSelectionResolved = false
    @State private var repository = DesktopSettingsRepository.shared
    @State private var scope = "user"
    @State private var selectedName: String?
    @State private var approvedReplacement: String?
    @State private var name = ""
    @State private var draft = "{}"
    @State private var baselineName = ""
    @State private var baselineDraft = "{}"
    @State private var draftRevision: String?
    @State private var directoryTab = MCPAdminDirectoryTab.personal
    @State private var pendingPublicMCPAction: PendingPublicMCPAction?
    @State private var confirmsTemplateReplacement = false
    @State private var directoryConfirmationTitle = ""
    @State private var directoryConfirmationMessage = ""
    @State private var catalogCache = MCPCatalogCache()
    private var catalog: MCPCatalogCache.Catalog {
        catalogCache.read(generation: repository.sourceGeneration, document: repository.catalogs["mcp"], scope: scope)
    }
    private var snapshot: [String: Any] { catalog.snapshot }
    private var scopeRow: [String: Any] { catalog.row }
    private var servers: [String: Any] { catalog.servers }
    /// 当前作用域的落盘位置。具体路径不写死在文案里 —— 引擎在 `scopeRow["path"]`
    /// 上回传真实路径，就在下面一行显示；这里只讲含义与影响范围。
    private var mcpScopeDescription: String {
        switch scope {
        case "project": String(localized: "mcp_scope_project_desc")
        case "local": String(localized: "mcp_scope_local_desc")
        default: String(localized: "mcp_scope_user_desc")
        }
    }
    private var mcpScopeLabel: String {
        switch scope {
        case "project": String(localized: "mcp_scope_project_title")
        case "local": String(localized: "mcp_scope_local_title")
        default: String(localized: "settings_parity_user_layer")
        }
    }
    private func templateMatch(_ item: PublicExtensionItem) -> PublicMCPTemplateMatch? {
        guard let config = item.mcpConfig else { return nil }
        return publicMCPTemplateMatch(name: item.mcpName ?? item.name, template: config, configuredServers: servers)
    }
    private var writable: Bool { repository.connected && !repository.saving && draftRevision != nil && initialSelectionError == nil }
    private var hasUnsavedDraft: Bool { name != baselineName || draft != baselineDraft }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Picker(String(localized: "public_extensions_source"), selection: $directoryTab) {
                Text("extension_directory_recommended").tag(MCPAdminDirectoryTab.publicDirectory)
                Text("public_extensions_personal_tab").tag(MCPAdminDirectoryTab.personal)
            }.pickerStyle(.segmented)

            if directoryTab == .publicDirectory {
                Text("public_extensions_mcp_note")
                    .font(.footnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(String(format: String(localized: "public_extensions_mcp_scope_format"), mcpScopeLabel))
                    .font(.caption).foregroundStyle(.secondary)
                PublicExtensionDirectoryList(
                    kind: .mcp,
                    actionTitle: { item in
                        switch templateMatch(item) {
                        case .some(.sameConfiguration):
                            return String(localized: "public_extensions_mcp_open_existing")
                        case .some(.nameConflict):
                            return String(localized: "public_extensions_mcp_name_conflict_action")
                        case .some(.notConfigured):
                            return String(localized: "public_extensions_use_template")
                        case .none:
                            return String(localized: "public_extensions_open_documentation")
                        }
                    },
                    action: { item in
                        switch templateMatch(item) {
                        case .some(.sameConfiguration):
                            requestOpenExisting(item)
                        case .some(.nameConflict):
                            requestTemplate(item, hasNameConflict: true)
                        case .some(.notConfigured):
                            requestTemplate(item)
                        case .none:
                            openOfficialDocumentation(for: item)
                        }
                    },
                    canAct: { item in item.mcpConfig == nil || (repository.connected && !repository.saving && scopeRow["revision_sha256"] != nil) },
                    statusTitle: { item in templateMatch(item) == .sameConfiguration ? String(localized: "extension_directory_configured") : nil },
                    removalTitle: { item in templateMatch(item) == .sameConfiguration ? String(localized: "settings_parity_remove_server") : nil },
                    remove: { item in
                        guard templateMatch(item) == .sameConfiguration,
                              let name = item.mcpName,
                              let revision = scopeRow["revision_sha256"] as? String else { return }
                        pendingPublicMCPAction = .removeExisting(name: name, scope: scope, revision: revision, generation: repository.sourceGeneration)
                        directoryConfirmationTitle = String(localized: "settings_parity_remove_server")
                        directoryConfirmationMessage = String(localized: "public_extensions_remove_mcp_note")
                        confirmsTemplateReplacement = true
                    }
                )
            } else {
                SettingsConnectionStatus()
                if let initialSelectionError {
                    ContentUnavailableView(String(localized: "mcp_server_unavailable"), systemImage: "link", description: Text(initialSelectionError))
                }
                Picker(String(localized: "mcp_storage_scope"), selection: Binding(get: { scope }, set: { value in
                    if scope != value { requestNavigation(value, nil) }
                })) {
                    Text("settings_parity_user_layer").tag("user")
                    Text("mcp_scope_project_title").tag("project")
                    if scope == "local" { Text("mcp_scope_local_title").tag("local") }
                }.pickerStyle(.segmented)
                Text(mcpScopeDescription).font(.caption).foregroundStyle(.secondary)
                Text(scopeRow["path"] as? String ?? String(localized: "mcp_scope_load_hint"))
                    .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                DisclosureGroup(String(localized: "mcp_runtime_servers")) {
                    ForEach(host.convo.mcpServers) { server in
                        HStack {
                            Text(server.name)
                            Spacer()
                            Text(String(describing: server.status)).foregroundStyle(.secondary)
                        }.padding(.vertical, 4)
                    }
                }
                ForEach(catalog.names, id: \.self) { serverName in
                    Button(serverName) { requestNavigation(scope, serverName) }
                }
                HStack {
                    Button("settings_linux_refresh_button") { Task { await load() } }.disabled(!repository.connected)
                    Button("settings_parity_new_server") { requestNavigation(scope, nil) }.disabled(scopeRow.isEmpty)
                }
                TextField("settings_parity_server_name", text: $name).textFieldStyle(.roundedBorder)
                    .disabled(selectedName != nil || !writable).autocorrectionDisabled().textInputAutocapitalization(.never)
                TextEditor(text: $draft).font(.system(.body, design: .monospaced)).frame(minHeight: 180)
                    .disabled(!writable).autocorrectionDisabled().textInputAutocapitalization(.never)
                if selectedName != nil {
                    Button("settings_parity_remove_server", role: .destructive) {
                        guard let selectedName, let draftRevision else { return }
                        pendingPublicMCPAction = .removeExisting(name: selectedName, scope: scope, revision: draftRevision, generation: repository.sourceGeneration)
                        directoryConfirmationTitle = String(localized: "settings_parity_remove_server")
                        directoryConfirmationMessage = selectedName + " · " + mcpScopeLabel
                        confirmsTemplateReplacement = true
                    }.disabled(!writable)
                }
                projectApproval
            }
        }
        .toolbar {
            if directoryTab == .personal {
                SettingsConfirmAction(id: "settings.mcp.save", label: "settings_parity_save_server",
                                      enabled: writable && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                                      action: save)
            }
        }
        .task(id: repository.sourceGeneration) { await load() }
        .onChange(of: scope) { _, newScope in
            if let initialName, selectedName == initialName,
               MCPDeepLinkSelection.resolve(name: initialName, requestedScope: initialScope, snapshot: snapshot) == .selected(scope: newScope) { select(initialName) }
            else { select(nil) }
        }
        .onChange(of: repository.sourceGeneration) { _, _ in
            pendingPublicMCPAction = nil
            confirmsTemplateReplacement = false
            initialSelectionResolved = false; initialSelectionError = nil; select(nil)
        }
        .onChange(of: repository.catalogs["mcp"], initial: true) { _, _ in
            resolveInitialSelection()
            if hasUnsavedDraft {
                // Only matching content confirms a save. A competing edit must
                // leave our original revision intact for conflict detection.
                if let saved = servers[name] as? [String: Any],
                   let edited = DesktopSettingsRepository.object(draft),
                   DesktopSettingsRepository.json(saved) == DesktopSettingsRepository.json(edited) {
                    select(name)
                } else if draftRevision == nil {
                    draftRevision = scopeRow["revision_sha256"] as? String
                }
            } else {
                select(selectedName.flatMap { servers[$0] == nil ? nil : $0 })
            }
        }
        .alert(directoryConfirmationTitle, isPresented: $confirmsTemplateReplacement) {
            Button(String(localized: "public_extensions_continue"), role: .destructive) {
                switch pendingPublicMCPAction {
                case .some(.navigate(let destination, let server)):
                    if scope != destination { scope = destination } else { select(server) }
                case .some(.useTemplate(let item, let review)): applyTemplate(item, review: review)
                case .some(.approveAll(let server, let access, let generation, let document)):
                    if generation == repository.sourceGeneration, document == repository.catalogs["mcp"] {
                        setApproval("approve_all", server: server, access: access)
                    }
                case .some(.openExisting(let name)):
                    select(name)
                    directoryTab = .personal
                case .some(.removeExisting(let name, let targetScope, let revision, let generation)):
                    Task {
                        guard generation == repository.sourceGeneration else { return }
                        await repository.admin(domain: "mcp", action: "remove_server", target: name, scope: targetScope,
                                               revision: revision, payload: DesktopSettingsRepository.json(["name": name, "scope": targetScope]), mutation: true)
                    }
                case .none: break
                }
                pendingPublicMCPAction = nil
            }
            Button(String(localized: "common_cancel"), role: .cancel) { pendingPublicMCPAction = nil }
        } message: {
            Text(directoryConfirmationMessage)
        }
    }
    @ViewBuilder private var projectApproval: some View {
        if scope == "project", let selectedName, selectedName == name, servers[selectedName] != nil,
           let access = MCPProjectAccess(snapshot: snapshot, name: selectedName, names: catalog.names) {
            VStack(alignment: .leading, spacing: 8) {
                if access.collision { Text("settings_mcp_approval_collision").foregroundStyle(.red) }
                Button(access.allowed ? String(localized: "settings_mcp_approval_reject") : String(localized: "settings_mcp_approval_allow")) {
                    setApproval(access.allowed ? "reject" : "approve", server: selectedName, access: access)
                }.disabled(access.collision)
                if access.automatic {
                    Button("settings_mcp_approval_disable_all") {
                        let generation = repository.sourceGeneration
                        let document = repository.catalogs["mcp"]
                        Task {
                            guard generation == repository.sourceGeneration, document == repository.catalogs["mcp"] else { return }
                            await repository.disableAutomaticMCPApproval()
                        }
                    }
                } else {
                    Button("settings_mcp_approval_clear") { setApproval("clear", server: selectedName, access: access) }
                        .disabled(access.collision)
                    Button("settings_mcp_approval_all") {
                        pendingPublicMCPAction = .approveAll(name: selectedName, access: access, generation: repository.sourceGeneration, document: repository.catalogs["mcp"])
                        directoryConfirmationTitle = String(localized: "settings_mcp_approval_all")
                        directoryConfirmationMessage = [String(localized: "settings_mcp_approval_all_detail"), scopeRow["path"] as? String ?? mcpScopeLabel, catalog.names.joined(separator: ", ")].joined(separator: "\n")
                        confirmsTemplateReplacement = true
                    }.disabled(access.collision)
                }
            }
            .disabled(!writable || !repository.canEditMCPApproval || hasUnsavedDraft || draftRevision != scopeRow["revision_sha256"] as? String)
        }
    }

    private func setApproval(_ decision: String, server: String, access: MCPProjectAccess) {
        guard access.permits(decision) else { return }
        let generation = repository.sourceGeneration
        let document = repository.catalogs["mcp"]
        Task {
            guard generation == repository.sourceGeneration, document == repository.catalogs["mcp"], repository.canEditMCPApproval else { return }
            await repository.admin(domain: "mcp", action: "set_approval", scope: "local", revision: access.revision,
                payload: DesktopSettingsRepository.json(["name": server, "decision": decision]), mutation: true)
        }
    }

    private func load() async {
        await repository.admin(domain: "mcp", action: "get_snapshot")
        resolveInitialSelection()
    }
    private func resolveInitialSelection() {
        guard let initialName, (!initialSelectionResolved || initialSelectionError != nil), !snapshot.isEmpty else { return }
        initialSelectionError = nil
        initialSelectionResolved = true
        switch MCPDeepLinkSelection.resolve(name: initialName, requestedScope: initialScope, snapshot: snapshot) {
        case .selected(let selectedScope): scope = selectedScope; select(initialName)
        case .missing: initialSelectionError = String(localized: "mcp_link_missing")
        case .ambiguous: initialSelectionError = String(localized: "mcp_link_ambiguous")
        case .invalidScope: initialSelectionError = String(localized: "mcp_link_scope_invalid")
        }
    }
    private func requestNavigation(_ destination: String, _ server: String?) {
        initialSelectionError = nil
        initialSelectionResolved = true
        guard hasUnsavedDraft else {
            if scope != destination { scope = destination } else { select(server) }
            return
        }
        pendingPublicMCPAction = .navigate(scope: destination, name: server)
        directoryConfirmationTitle = String(localized: "public_extensions_replace_title")
        directoryConfirmationMessage = String(localized: "public_extensions_replace_message")
        confirmsTemplateReplacement = true
    }

    private func select(_ selected: String?) {
        selectedName = selected
        approvedReplacement = nil
        name = selected ?? ""
        draft = DesktopSettingsRepository.json(selected.flatMap { servers[$0] } ?? [:])
        baselineName = name
        baselineDraft = draft
        draftRevision = scopeRow["revision_sha256"] as? String
    }

    private func requestTemplate(_ item: PublicExtensionItem, hasNameConflict: Bool = false) {
        guard item.mcpConfig != nil, let revision = scopeRow["revision_sha256"] as? String, !revision.isEmpty else { return }
        let review = MCPTemplateReview(generation: repository.sourceGeneration, scope: scope, revision: revision,
                                       name: item.mcpName ?? item.name, replacing: hasNameConflict)
        guard hasNameConflict || hasUnsavedDraft else {
            applyTemplate(item, review: review)
            return
        }
        pendingPublicMCPAction = .useTemplate(item, review)
        if hasNameConflict {
            directoryConfirmationTitle = String(localized: "public_extensions_mcp_name_conflict_title")
            directoryConfirmationMessage = String(localized: "public_extensions_mcp_name_conflict_message")
        } else {
            directoryConfirmationTitle = String(localized: "public_extensions_replace_title")
            directoryConfirmationMessage = String(localized: "public_extensions_replace_message")
        }
        confirmsTemplateReplacement = true
    }

    private func requestOpenExisting(_ item: PublicExtensionItem) {
        let name = item.mcpName ?? item.name
        guard hasUnsavedDraft else {
            select(name)
            directoryTab = .personal
            return
        }
        pendingPublicMCPAction = .openExisting(name: name)
        directoryConfirmationTitle = String(localized: "public_extensions_open_existing_title")
        directoryConfirmationMessage = String(localized: "public_extensions_open_existing_message")
        confirmsTemplateReplacement = true
    }

    private func applyTemplate(_ item: PublicExtensionItem, review: MCPTemplateReview) {
        guard let config = item.mcpConfig, repository.connected, !repository.saving,
              review.stillMatches(generation: repository.sourceGeneration, scope: scope, revision: scopeRow["revision_sha256"] as? String,
                                  name: item.mcpName ?? item.name, match: templateMatch(item)) else {
            repository.errorMessage = String(localized: "settings_link_import_config_changed")
            directoryTab = .personal
            return
        }
        selectedName = nil
        name = review.name
        approvedReplacement = review.replacing ? review.name : nil
        draft = DesktopSettingsRepository.json(config)
        draftRevision = review.revision
        directoryTab = .personal
    }

    private func openOfficialDocumentation(for item: PublicExtensionItem) {
        guard let url = URL(string: item.documentationURL), url.scheme?.lowercased() == "https" else { return }
        openURL(url)
    }

    private func save() {
        guard writable, let config = DesktopSettingsRepository.object(draft) else { repository.errorMessage = String(localized: "mcp_json_object_required"); return }
        let generation = repository.sourceGeneration
        let destination = scope
        let revision = draftRevision
        let server = name.trimmingCharacters(in: .whitespacesAndNewlines)
        name = server
        let payload = MCPServerEdit.payload(scope: destination, name: server, selected: selectedName ?? approvedReplacement, config: config)
        let json = DesktopSettingsRepository.json(payload)
        Task {
            guard generation == repository.sourceGeneration else { return }
            await repository.admin(domain: "mcp", action: "save_server", target: server, scope: destination,
                                   revision: revision, payload: json, mutation: true)
        }
    }
}
