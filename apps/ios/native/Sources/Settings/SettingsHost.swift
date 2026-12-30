import SwiftUI

// MARK: - Settings page identity (the prototype's `stack` of `{id, ...}`)
enum SettingsPage: Hashable {
    case main, account, connect
    case group(SettingsGroup)
    case general, customProviders, fusion, permissions, toolsAgent, hooks, plugins, diagnostics, about, archivedChats, projectsTrust
    case providerList(ProviderKindBox)
    case providerEdit(ProviderKindBox, String)
    case voice, linuxRuntime, browser, knowledge, memory
    case appearance, language, notifications, input, appIntegration, privacy, permissionMode, typescriptLsp
    case skills, skillDetail(String)
    case pluginDetail(String), pluginsAdvanced, skillDirectory
    case mcpList, mcpEdit(String)
    case linkedMcp(String, scope: String?), linkedSkill(String, scope: String?), linkedProvider(String, scope: String?)
    case dream
}

extension SettingsPage {
    var contentTopPadding: CGFloat {
        switch self {
        case .skills, .skillDetail, .skillDirectory, .plugins, .pluginDetail, .pluginsAdvanced,
             .mcpList, .mcpEdit, .linkedMcp, .linkedSkill: 8
        default: 16
        }
    }

    /// Pages built on a native `List`/`Form` scroll themselves; the host's
    /// ScrollView-and-padding wrapper would collapse them to zero height.
    var ownsScrolling: Bool {
        switch self {
        case .main, .account, .voice, .connect, .group: true
        case .providerList(let box), .providerEdit(let box, _): box.kind == .llm
        default: false
        }
    }
}

/// Equatable/Hashable wrapper so ProviderKind can live inside the enum.
struct ProviderKindBox: Equatable, Hashable {
    let kind: ProviderKind
    init(_ k: ProviderKind) { kind = k }
    static func == (l: ProviderKindBox, r: ProviderKindBox) -> Bool {
        String(describing: l.kind) == String(describing: r.kind)
    }
    func hash(into h: inout Hasher) { h.combine(String(describing: kind)) }
}

// MARK: - Settings tab host
struct SettingsHost: View {
    @Environment(AppState.self) private var app
    @Environment(\.isWideLayout) private var wide
    @Environment(\.theme) private var t
    @Bindable var store: SettingsStore
    /// The conversation model — its `mcpServers` carry the engine's real MCP
    /// listing (out-of-band). The settings store starts with persisted config
    /// and is replaced by the engine's authoritative live listing on refresh.
    @ObservedObject var convo: ConversationModel
    /// Active project root used to read/write the engine's project `.mcp.json`.
    var projectCwd: String? = nil
    var projectStore: ProjectStore? = nil
    /// 由根视图提供：把当前会话切到另一个项目。设置页自己做不了这件事 ——
    /// 「项目」层写到哪个目录由引擎进程的 `--cwd` 决定，而换 cwd 就意味着重建
    /// 会话源，那套状态机住在 `RootView.switchScope` 里。nil 表示本宿主不提供
    /// 切换能力，此时层切换器下不画切换入口。
    var onSwitchProject: ((String) -> Void)? = nil
    /// Supplied by the root only when it can rebuild an idle engine safely.
    var onReconnectAfterSecretChange: (() async throws -> Void)? = nil
    @State private var providerRepository = ProviderRepository.shared
    /// Pull the real MCP listing from the engine (`RefreshListings(.mcp)`).
    var onRefreshMcp: () -> Void = {}
    /// Pull the engine's live slash-command/skill catalog.
    var onRefreshSkills: () -> Void = {}
    let mcpRepository: MCPConfigurationRepository = .shared
    /// Promote the runtime's PTY surface to the app-owned full-screen route.
    var openTerminal: () -> Void = {}
    var onPermissionModeChanged: (String) async throws -> Void = { _ in }
    var onTypescriptLspModeChanged: (String) async throws -> Void = { _ in }

    /// Settings deep links and in-sheet navigation share the app-owned typed
    /// navigation model instead of copying a View that owns a Binding.
    @Bindable var navigation: AppNavigationModel

    func push(_ page: SettingsPage) {
        navigation.pushSettings(page)
    }
    func pop() {
        navigation.popSettings()
    }
    func reset() {
        navigation.resetSettings()
    }
    /// Replaces the top two pages (used by the picker → edit flow).
    func replaceTopTwo(with pages: [SettingsPage]) {
        navigation.replaceSettingsTail(removing: 2, with: pages)
    }

    func applyPermissionMode(_ mode: String) {
        let previous = store.permissionMode
        let previousEffective = store.effectivePermissionMode
        guard store.setPermissionMode(mode) else { return }
        Task { @MainActor in
            do {
                try await onPermissionModeChanged(mode)
            } catch {
                store.restorePermissionMode(previous, effectiveMode: previousEffective, error: error.localizedDescription)
            }
        }
    }

    func applyTypescriptLspMode(_ mode: String) {
        let previous = store.typescriptLspMode
        let previousEffective = store.effectiveTypescriptLspMode
        let previousAvailable = store.typescriptLspAvailable
        guard store.setTypescriptLspMode(mode) else { return }
        Task { @MainActor in
            do {
                try await onTypescriptLspModeChanged(mode)
            } catch {
                store.restoreTypescriptLspMode(
                    previous,
                    effectiveMode: previousEffective,
                    available: previousAvailable,
                    error: error.localizedDescription
                )
            }
        }
    }

    var body: some View {
        Group {
            if wide {
                HStack(spacing: 0) {
                    NavigationStack { navigationPage(for: .main) }.frame(width: 280)
                    Divider()
                    NavigationStack { navigationPage(for: navigation.settingsPath.last ?? .general) }
                        .frame(maxWidth: .infinity)
                }
            } else { compactNavigation }
        }
        .task { await DesktopSettingsRepository.shared.refresh() }
        // 项目切换能力一次性注入给整棵设置树：`SettingsLayerPicker` 出现在四个页面
        // 上，逐个页面加构造参数只会把同一个值抄四遍。`onSwitchProject` 为 nil 时
        // `switchTo` 也是 nil，切换入口就整个不画 —— 不画按钮好过画一个点了没反应的。
        .environment(\.settingsProjectSwitching, SettingsProjectSwitching(
            projects: (projectStore?.projects ?? []).map {
                SettingsProjectChoice(id: $0.record.id, name: $0.record.name)
            },
            activeProjectID: projectStore?.activeProjectId,
            switchTo: onSwitchProject
        ))
        .background(Color(uiColor: .systemGroupedBackground))
        .tint(t.accent)
        // Pull the real MCP listing when the sheet opens; mirror it into the store
        // (so the existing MCP page renders real servers) once it arrives.
        .onAppear {
            // Configured rows are useful before the first engine event; the
            // event itself remains authoritative for connection health.
            if convo.mcpServersLoaded {
                syncMcpServers(convo.mcpServers)
            } else if store.mcpServers.isEmpty {
                store.mcpServers = mcpRepository.loadServers(projectCwd: projectCwd)
            }
            store.skills = convo.skills
            store.skillsLoaded = convo.skillsLoaded
            onRefreshMcp()
            onRefreshSkills()
            store.permissionMode = convo.requestedPermissionMode
            store.effectivePermissionMode = convo.effectivePermissionMode
            store.permissionModeError = nil
            store.typescriptLspMode = convo.requestedTypescriptLspMode
            store.effectiveTypescriptLspMode = convo.effectiveTypescriptLspMode
            store.typescriptLspAvailable = convo.typescriptLspAvailable
            store.typescriptLspError = nil
        }
        .onChange(of: convo.requestedPermissionMode) { _, mode in
            store.permissionMode = mode
        }
        .onChange(of: convo.effectivePermissionMode) { _, mode in
            store.effectivePermissionMode = mode
        }
        .onChange(of: convo.requestedTypescriptLspMode) { _, mode in
            store.typescriptLspMode = mode
        }
        .onChange(of: convo.effectiveTypescriptLspMode) { _, mode in
            store.effectiveTypescriptLspMode = mode
        }
        .onChange(of: convo.typescriptLspAvailable) { _, available in
            store.typescriptLspAvailable = available
        }
        .onChange(of: convo.mcpServers) { _, servers in
            syncMcpServers(servers)
        }
        .onChange(of: convo.mcpServersLoaded) { _, _ in
            syncMcpServers(convo.mcpServers)
        }
        .onChange(of: convo.skills) { _, skills in
            store.skills = skills
        }
        .onChange(of: convo.skillsLoaded) { _, loaded in
            store.skillsLoaded = loaded
        }
        .alert(
            String(localized: "mcp_configuration_error_title"),
            isPresented: Binding(
                get: { store.mcpConfigurationError != nil },
                set: { if !$0 { store.mcpConfigurationError = nil } }
            )
        ) {
            Button("settings_done") { store.mcpConfigurationError = nil }
        } message: {
            Text(store.mcpConfigurationError ?? String(localized: "mcp_configuration_save_failed"))
        }
        .accessibilityIdentifier("settings.root")
    }


    private var compactNavigation: some View {
        NavigationStack(path: $navigation.settingsPath) {
            navigationPage(for: .main)
                .navigationDestination(for: SettingsPage.self) { page in
                    navigationPage(for: page)
                }
        }
    }

    private func syncMcpServers(_ servers: [MCPServer]) {
        let configured = Dictionary(
            uniqueKeysWithValues: mcpRepository.loadServers(projectCwd: projectCwd).map { ($0.id, $0) }
        )
        store.mcpServers = servers.map { live in
            guard let saved = configured[live.id] else { return live }
            var merged = live
            merged.url = saved.url
            merged.command = saved.command
            merged.args = saved.args
            merged.env = saved.env
            merged.headers = saved.headers
            merged.enabled = saved.enabled
            merged.auth = saved.auth
            merged.scope = saved.scope
            return merged
        }
        store.mcpListingLoaded = convo.mcpServersLoaded
    }

    @ViewBuilder
    private func pageContent(for page: SettingsPage) -> some View {
        if page.ownsScrolling {
            SettingsPages(store: store, host: self, page: page)
                .id(page)
        } else {
            scrollingPageContent(for: page)
        }
    }

    private func scrollingPageContent(for page: SettingsPage) -> some View {
        ScrollView(showsIndicators: false) {
            VStack(alignment: .leading, spacing: 16) {
                if showsEngineApplyAction(page) {
                    SettingsApplyChangesBanner(reconnect: onReconnectAfterSecretChange)
                }
                SettingsPages(store: store, host: self, page: page)
            }
                .padding(.horizontal, 16).padding(.top, page.contentTopPadding).padding(.bottom, 28)
        }
        .scrollDismissesKeyboard(.interactively)
        .id(page)
    }

    private func showsEngineApplyAction(_ page: SettingsPage) -> Bool {
        switch page {
        case .customProviders, .linkedProvider, .permissions, .toolsAgent, .skills, .mcpList, .hooks, .plugins, .pluginDetail,
             .pluginsAdvanced, .skillDirectory, .diagnostics, .projectsTrust:
            true
        case .providerList(let kind): kind.kind == .llm
        default: false
        }
    }

    // A local NavigationLink already owns its back button, even in the wide detail column.
    func linkedPage(for page: SettingsPage) -> some View {
        pageContent(for: page)
            .background(Color(uiColor: .systemGroupedBackground).ignoresSafeArea())
            .navigationTitle(title(of: page))
            .navigationBarTitleDisplayMode(.inline)
    }

    private func navigationPage(for requestedPage: SettingsPage) -> some View {
        let page = requestedPage == .fusion && !FusionAvailability.enabled ? SettingsPage.main : requestedPage
        let drawerRoot = page == .main && navigation.settingsOrigin == nil
        return pageContent(for: page)
            .background(Color(uiColor: .systemGroupedBackground).ignoresSafeArea())
            .navigationTitle(title(of: page))
            .mainDrawerToolbar(.settings, titleDisplayMode: page == .main ? .large : .inline, enabled: drawerRoot)
            .toolbar {
                if page == .main && !drawerRoot {
                    SettingsDismissAction(id: "settings.done", role: .close, action: navigation.closeSettings)
                }
                if case .mcpEdit(let serverID) = page {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("settings_save") { saveMcpAndClose(serverID) }
                            .font(.subheadline.weight(.semibold)).foregroundStyle(t.accent)
                    }
                }
                if wide, page != .main, !navigation.settingsPath.isEmpty {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { navigation.settingsBack() } label: { Image(systemName: "chevron.backward") }
                            .accessibilityLabel("remote_back").accessibilityIdentifier("settings.back")
                    }
                }
            }
    }

    func addMcpServer() {
        let id = "new-" + UUID().uuidString.lowercased()
        store.mcpServers.append(
            MCPServer(
                id: id,
                name: "",
                url: nil,
                command: "",
                args: [],
                env: [:],
                headers: [:],
                tools: nil,
                status: .idle,
                enabled: true,
                transport: "http"
            )
        )
        push(.mcpEdit(id))
    }

    func refreshMcp() {
        onRefreshMcp()
    }

    func refreshSkills() {
        onRefreshSkills()
    }

    @discardableResult
    func saveMcpServer(_ server: MCPServer) -> Bool {
        do {
            try mcpRepository.save(server, projectCwd: projectCwd)
            onRefreshMcp()
            return true
        } catch {
            store.mcpConfigurationError = String(localized: "mcp_configuration_save_failed")
            return false
        }
    }

    func removeMcpServer(_ server: MCPServer) {
        if !server.id.hasPrefix("new-") {
            do {
                try mcpRepository.delete(server, projectCwd: projectCwd)
            } catch {
                store.mcpConfigurationError = String(localized: "mcp_configuration_save_failed")
                return
            }
        }
        store.mcpServers.removeAll { $0.id == server.id }
        onRefreshMcp()
        pop()
    }

    private func saveProviderAndClose(_ providerID: String) {
        Task {
            await providerRepository.applyChanges(providerID)
            store.llmProviders = providerRepository.settingsProviders()
            guard providerRepository.state(for: providerID)?.connectionState != .failed else {
                return
            }
            reset()
        }
    }

    private func saveMcpAndClose(_ serverID: String) {
        guard let server = store.mcpServers.first(where: { $0.id == serverID }) else { return }
        guard !server.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              server.isConfigured else {
            store.mcpConfigurationError = String(localized: "mcp_configuration_invalid")
            return
        }
        guard saveMcpServer(server) else { return }
        reset()
    }

    // MARK: titles
    func title(of page: SettingsPage) -> String {
        switch page {
        case .main: return String(localized: "settings_title_main")
        case .account: return String(localized: "settings_title_account")
        case .group(let group): return group.title
        case .general: return String(localized: "settings_parity_general")
        case .customProviders: return String(localized: "settings_parity_custom_providers")
        case .fusion: return String(localized: "settings_parity_fusion")
        case .permissions: return String(localized: "settings_parity_permissions")
        case .toolsAgent: return String(localized: "settings_parity_tools_agent")
        case .hooks: return String(localized: "settings_parity_hooks")
        case .plugins: return String(localized: "settings_parity_plugins")
        case .pluginDetail(let id):
            return DesktopSettingsRepository.shared.pluginCatalog.installed(id)?.displayName ?? String(localized: "plugins_detail_title")
        case .pluginsAdvanced: return String(localized: "plugins_advanced")
        case .skillDirectory: return String(localized: "skills_browse_store")
        case .diagnostics: return String(localized: "settings_parity_diagnostics")
        case .about: return String(localized: "settings_section_about")
        case .archivedChats: return String(localized: "settings_parity_archived")
        case .projectsTrust: return String(localized: "settings_parity_projects_trust")
        case .providerList(let b): return b.kind.title
        case .providerEdit(let b, let id):
            if b.kind == .llm {
                return providerRepository.state(for: id)?.profile.name ?? String(localized: "settings_title_edit")
            }
            return store.providers(b.kind).first(where: { $0.id == id })?.name ?? String(localized: "settings_title_edit")
        case .voice: return String(localized: "settings_group_voice")
        case .connect: return String(localized: "settings_group_connect")
        case .linuxRuntime: return String(localized: "settings_linux_runtime")
        case .browser: return String(localized: "settings_browser_title")
        case .knowledge: return String(localized: "settings_knowledge")
        case .memory: return String(localized: "settings_memory")
        case .appearance: return String(localized: "settings_appearance")
        case .language: return String(localized: "settings_language_title")
        case .notifications: return String(localized: "settings_notifications")
        case .input: return String(localized: "settings_keyboard_input")
        case .appIntegration: return String(localized: "settings_app_integration")
        case .privacy: return String(localized: "settings_data_privacy")
        case .permissionMode: return String(localized: "settings_permission_mode_title")
        case .typescriptLsp: return String(localized: "settings_typescript_lsp_title")
        case .skills: return String(localized: "settings_title_skills")
        case .skillDetail(let id): return store.skills.first(where: { $0.id == id })?.name ?? "Skill"
        case .mcpList: return String(localized: "settings_mcp_servers")
        case .linkedProvider(let id, _): return id
        case .linkedMcp(let id, _): return id
        case .linkedSkill(let id, _): return id
        case .mcpEdit(let id): return store.mcpServers.first(where: { $0.id == id })?.name ?? "MCP"
        case .dream: return String(localized: "settings_dream_mode")
        }
    }
}
