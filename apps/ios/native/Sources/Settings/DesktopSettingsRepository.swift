import Foundation
#if canImport(harness_runtimeFFI)
import harness_runtimeFFI
#endif
import Observation

/// Settings file destinations deliberately exclude MCP's independent scopes.
enum DesktopSettingsLayer: String, CaseIterable, Identifiable {
    case user, project, local, managed
    var id: String { rawValue }
    var title: String { String(localized: String.LocalizationValue(stringLiteral: "settings_parity_\(rawValue)_layer")) }
    /// 这一层的值落到哪、影响谁。四个裸标签（用户 / 项目 / 本地 / 托管）本身不解释
    /// 任何东西，而它们的差别有真实后果：`project` 层的文件随仓库提交给整个团队，
    /// `local` 层的同名文件被 gitignore、只在本机生效。
    var summary: String { String(localized: String.LocalizationValue(stringLiteral: "settings_parity_\(rawValue)_layer_desc")) }
    /// 落盘位置是否取决于当前项目。`user` 是本机全局的，给它标一个项目名就是在
    /// 暗示一个并不存在的作用域。
    var isProjectScoped: Bool { self == .project || self == .local }
    var destination: WritableScopeDto? {
        switch self { case .user: .user; case .project: .project; case .local: .local; case .managed: nil }
    }
}

@MainActor @Observable
final class DesktopSettingsRepository {
    static let shared = DesktopSettingsRepository()
    private(set) var connected = false
    private(set) var loaded = false
    private(set) var saving = false
    private(set) var revision = 0
    private(set) var pendingSettingsKeys: Set<String> = []
    private(set) var restartRequested = false
    var needsReconnect: Bool { restartRequested || !pendingSettingsKeys.isEmpty }
    private(set) var sourceGeneration = 0
    private(set) var providerModels: [ProviderModelCatalogEntryDto] = []
    private(set) var effective: [String: Any] = [:]
    private(set) var active: [String: Any] = [:]
    private(set) var layers: [String: [String: Any]] = [:]
    private(set) var provenance: [String: String] = [:]
    private(set) var locked: Set<String> = []
    private(set) var mergedKeys: Set<String> = []
    private(set) var filesJSON = "[]"
    private(set) var doctor: DoctorReportDto?
    private(set) var status: StatusSnapshotDto?
    private(set) var agents: [AgentDto]?
    private(set) var catalogs: [String: String] = [:]
    private(set) var pluginCatalog = PluginCatalog()
    private(set) var documents: [String: String] = [:]
    private(set) var skillCatalog: SkillAdminCatalog?
    private(set) var skillDocument: SkillAdminDocument?
    /// How many catalogs each domain has received, so a reader can wait for
    /// the next one even when it is unchanged.
    private(set) var catalogArrivals: [String: Int] = [:]
    var errorMessage: String?
    private(set) var statusMessage: String?
    @ObservationIgnored private var submitter: ((ClientCommand) async throws -> Void)?
    @ObservationIgnored private var pending: (key: String, json: String, layer: DesktopSettingsLayer)?
    @ObservationIgnored private var operations: Set<UInt64> = []
    @ObservationIgnored private var readRequests: Set<String> = []
    @ObservationIgnored private var nextOperation: UInt64 = 8_400_000
    @ObservationIgnored private var confirmationTimeout: Task<Void, Never>?

    func configure(submitter: ((ClientCommand) async throws -> Void)?) {
        confirmationTimeout?.cancel()
        sourceGeneration += 1
        providerModels = []
        self.submitter = submitter
        connected = submitter != nil
        loaded = false
        pendingSettingsKeys = []
        restartRequested = false
        layers = [:]
        effective = [:]
        active = [:]
        locked = []
        provenance = [:]
        mergedKeys = []
        filesJSON = "[]"
        statusMessage = nil
        errorMessage = nil
        catalogs = [:]
        pluginCatalog = PluginCatalog()
        documents = [:]
        skillCatalog = nil
        skillDocument = nil
        doctor = nil
        status = nil
        agents = nil
        if saving { errorMessage = "The engine connection changed before the save was confirmed." }
        saving = false
        pending = nil
        operations = []
        readRequests = []
        if connected { Task { await refresh() } }
    }

    func refreshAgents() async {
        guard connected else { return }
        readRequests.insert("agents")
        await send(.refreshListings(which: [.agents]))
    }

    func refreshDiagnostics() async {
        guard connected else { return }
        readRequests.formUnion(["status", "doctor", "settings"])
        await send(.refreshListings(which: [.status, .doctor, .settings]))
    }

    func refresh() async {
        guard connected else { return }
        readRequests.insert("settings")
        await send(.refreshListings(which: [.settings, .doctor, .models]))
    }

    func ownValue(key: String, layer: DesktopSettingsLayer) -> Any? { layers[layer.rawValue]?[key] }
    func provenanceLabel(for key: String) -> String {
        mergedKeys.contains(key) ? String(localized: "settings_parity_merged_layers") : (provenance[key] ?? String(localized: "settings_parity_default"))
    }
    func canEdit(key: String, layer: DesktopSettingsLayer) -> Bool {
        connected && loaded && layer != .managed && !locked.contains(key) && layers[layer.rawValue] != nil && !saving && layerParsed(layer)
    }
    func layerIssue(_ layer: DesktopSettingsLayer) -> String? {
        if layer == .managed { return String(localized: "settings_parity_managed_readonly") }
        guard loaded else { return nil }
        if !layerParsed(layer) { return "This settings file contains invalid JSON. Repair it before editing this layer." }
        if layers[layer.rawValue] == nil { return String(localized: "settings_parity_layer_unavailable") }
        return nil
    }

    /// 引擎解析 `project` / `local` 两层时实际用的那个项目目录，或 `nil`。
    ///
    /// 唯一可信的来源是引擎自己在 `files_json` 里回传的路径：`project_dir` 由引擎
    /// 进程启动时的 `--cwd` 定死，而移动端连的是远端桌面桥 —— 客户端这边任何
    /// 「当前项目」状态（`ProjectStore.activeProject`）都可能和答题的那个引擎不是
    /// 同一个。反推只做一件事：去掉末尾的 `<DOT_DIR>/settings.json`；对不上就返回
    /// `nil`，宁可不显示项目，也不猜一个可能是错的。
    var projectDirectory: String? {
        guard let files = try? JSONSerialization.jsonObject(with: Data(filesJSON.utf8)) as? [[String: Any]],
              let file = files.first(where: { $0["layer"] as? String == DesktopSettingsLayer.project.rawValue }),
              let path = file["path"] as? String else { return nil }
        var segments = path.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.count >= 3, segments.removeLast() == "settings.json",
              segments.removeLast() == Self.dotDirectoryName else { return nil }
        let directory = segments.joined(separator: "/")
        return directory.isEmpty ? "/" : directory
    }

    /// 引擎放项目级配置的目录名（Rust 侧的 `branding::DOT_DIR`）。
    private static let dotDirectoryName = ".lingxi"

    /// 项目目录的末段，用作人读的项目名 —— 与抽屉里的项目行同一个约定。完整路径
    /// 永远跟着一起显示：末段会重名，只给名字等于又造一个「到底是哪一个」的问题。
    static func projectDisplayName(_ directory: String) -> String {
        directory.split(separator: "/").last.map(String.init) ?? directory
    }

    private func layerParsed(_ layer: DesktopSettingsLayer) -> Bool {
        guard let files = try? JSONSerialization.jsonObject(with: Data(filesJSON.utf8)) as? [[String: Any]],
              let file = files.first(where: { $0["layer"] as? String == layer.rawValue }) else { return true }
        return file["parsed"] as? Bool != false
    }

    static func json(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys, .fragmentsAllowed]),
              let string = String(data: data, encoding: .utf8) else { return "null" }
        return string
    }
    static func object(_ json: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any]
    }

    var canEditMCPApproval: Bool {
        canEdit(key: "enableAllProjectMcpServers", layer: .local) &&
            locked.isDisjoint(with: ["enabledMcpjsonServers", "disabledMcpjsonServers"])
    }

    func disableAutomaticMCPApproval() async {
        guard canEditMCPApproval else { return }
        let generation = sourceGeneration
        await save(key: "enableAllProjectMcpServers", json: "false", layer: .local)
        do { try await waitForConfirmation(generation: generation) } catch { return }
        await admin(domain: "mcp", action: "get_snapshot")
    }

    static let defaultPermissionModes = ["default", "acceptEdits", "auto", "dontAsk"]

    /// The engine reserves permissions for dedicated delta commands. Build the
    /// delta from the destination's own rules, never the merged effective set.
    func savePermission(field: String, value: Any, layer: DesktopSettingsLayer) async {
        guard let destination = layer.destination, canEdit(key: "permissions", layer: layer) else { return }
        var own = ownValue(key: "permissions", layer: layer) as? [String: Any] ?? [:]
        let command: ClientCommand
        if field == "defaultMode" {
            guard let mode = value as? String, Self.defaultPermissionModes.contains(mode) else {
                errorMessage = String(localized: "settings_permission_mode_session_footer")
                return
            }
            command = .setDefaultPermissionMode(destination: destination, mode: mode)
        } else {
            guard let new = value as? [String] else { return }
            let old = own[field] as? [String] ?? []
            let add = new.filter { !old.contains($0) }
            let remove = old.filter { !new.contains($0) }
            guard !add.isEmpty || !remove.isEmpty else { return }
            switch field {
            case "additionalDirectories":
                command = .updateWorkspaceDirectories(destination: destination, add: add, remove: remove)
            case "deny", "ask", "allow":
                let behavior: PermissionBehaviorDto = field == "deny" ? .deny : field == "ask" ? .ask : .allow
                command = .updatePermissionRules(destination: destination, behavior: behavior, add: add, remove: remove)
            default: return
            }
        }
        own[field] = value
        await save(key: "permissions", json: Self.json(own), layer: layer, command: command)
    }

    func save(key: String, json: String, layer: DesktopSettingsLayer) async {
        guard key != "permissions" else {
            errorMessage = String(localized: "settings_parity_permissions")
            return
        }
        await save(key: key, json: json, layer: layer, command: nil)
    }

    private func save(key: String, json: String, layer: DesktopSettingsLayer, command: ClientCommand?) async {
        guard canEdit(key: key, layer: layer), let destination = layer.destination, let submitter else {
            errorMessage = "Connect the engine and load a writable layer. Managed values are read-only."
            return
        }
        let generation = sourceGeneration
        do {
            let value = try JSONSerialization.jsonObject(with: Data(json.utf8), options: [.fragmentsAllowed])
            if key == "providers", !(value is NSNull) {
                guard let providers = value as? [String: [String: Any]] else {
                    throw ProviderBulkImport.ImportError(String(localized: "settings_parity_provider_validation_invalid"))
                }
                for (name, provider) in providers {
                    if let issue = ProviderBulkImport.validateStoredProvider(provider, name: name) {
                        throw ProviderBulkImport.ImportError(issue)
                    }
                }
            }
            let patch = Self.json([key: value])
            pending = (key, Self.json(value), layer)
            saving = true
            startConfirmationTimeout()
            errorMessage = nil
            statusMessage = "Waiting for engine confirmation…"
            try await submitter(command ?? .updateSettings(destination: destination, patchJson: patch))
            guard generation == sourceGeneration else { return }
            try await submitter(.refreshListings(which: [.settings]))
        } catch { if generation == sourceGeneration { fail(error.localizedDescription) } }
    }

    func send(_ command: ClientCommand) async {
        guard let submitter else { errorMessage = "Connect to an engine to load or change these settings."; return }
        let generation = sourceGeneration
        do { try await submitter(command) } catch { if generation == sourceGeneration { fail(error.localizedDescription) } }
    }

    func admin(domain: String, action: String, target: String? = nil,
               skillTarget: SkillAdminIdentity? = nil, scope: String? = nil,
               revision: String? = nil, payload: String? = nil, mutation: Bool = false,
               timeout: Duration = .seconds(20)) async {
        guard connected else { return }
        guard !saving else { errorMessage = "Wait for the current engine operation to finish."; return }
        if scope == "managed" && mutation { errorMessage = "Managed configuration is read-only."; return }
        if domain == "skill" && target != nil {
            errorMessage = "Skill targets must retain their source identity."
            return
        }
        if domain != "skill" && skillTarget != nil {
            errorMessage = "A source skill identity can only target Skill Admin."
            return
        }
        nextOperation += 1
        let operation = nextOperation
        if !["get_catalog", "get_snapshot", "get_document"].contains(action) { operations.insert(operation) } else { readRequests.insert(domain) }
        if mutation { saving = true; startConfirmationTimeout(timeout); statusMessage = "Waiting for engine confirmation…" }
        errorMessage = nil
        let command: ClientCommand
        switch domain {
        case "skill":
            let sourceTarget = skillTarget.map { ClientTextDto(codeUnits: $0.codeUnits) }
            command = .skillAdmin(command: .init(
                action: action,
                operationId: operation,
                target: sourceTarget,
                scope: scope,
                revision: revision,
                payloadJson: payload
            ))
        case "mcp": command = .mcpAdmin(command: .init(action: action, operationId: operation, target: target, scope: scope, revision: revision, payloadJson: payload))
        case "plugin": command = .pluginAdmin(command: .init(action: action, operationId: operation, target: target, scope: scope, revision: revision, payloadJson: payload))
        case "hook": command = .hookAdmin(command: .init(action: action, operationId: operation, target: target, scope: scope, revision: revision, payloadJson: payload))
        default: fail("Unknown configuration domain."); return
        }
        await send(command)
    }

    /// Used by multi-step import so a command submission never masquerades
    /// as a confirmed write. Existing command handlers own correlation/timeouts.
    func waitForConfirmation(generation: Int) async throws {
        while saving && generation == sourceGeneration {
            try Task.checkCancellation()
            try await Task.sleep(for: .milliseconds(40))
        }
        try Task.checkCancellation()
        guard generation == sourceGeneration else { throw ProviderBulkImport.ImportError("The engine connection changed before confirmation.") }
        if let errorMessage { throw ProviderBulkImport.ImportError(errorMessage) }
    }

    func consume(_ event: ClientEvent) {
        switch event {
        case let .settingsSnapshot(effectiveJson, provenanceJson, filesJson, activeJson, locked, layersJson, mergedKeys):
            guard let effective = Self.object(effectiveJson) else { fail("The engine returned invalid settings."); return }
            readRequests.remove("settings")
            self.effective = effective
            active = activeJson.flatMap(Self.object) ?? [:]
            provenance = Self.object(provenanceJson) as? [String: String] ?? [:]
            layers = layersJson.flatMap(Self.object) as? [String: [String: Any]] ?? [:]
            self.locked = Set(locked ?? [])
            self.mergedKeys = Set(mergedKeys ?? [])
            if activeJson.flatMap(Self.object) != nil {
                let candidateKeys = Set(effective.keys).union(active.keys)
                pendingSettingsKeys = Set(candidateKeys.filter { key in
                    !self.locked.contains(key) && provenance[key] != "managed"
                        && Self.json(effective[key] ?? NSNull()) != Self.json(active[key] ?? NSNull())
                })
            }
            filesJSON = filesJson ?? "[]"
            loaded = true
            revision += 1
            if let pending {
                let actual = ownValue(key: pending.key, layer: pending.layer) ?? NSNull()
                if Self.json(actual) == pending.json {
                    confirmationTimeout?.cancel()
                    saving = false
                    self.pending = nil
                    restartRequested = true
                    statusMessage = "Saved and confirmed by the engine. Apply saved changes to refresh this connection."
                } else {
                    fail("The engine snapshot does not match the requested change. Review the layer and retry.")
                }
            }
        case let .providerModelCatalog(providers):
            providerModels = providers
        case let .doctorReport(report):
            readRequests.remove("doctor")
            doctor = report
        case let .statusSnapshot(snapshot):
            readRequests.remove("status")
            status = snapshot
        case let .agents(agents):
            readRequests.remove("agents")
            self.agents = agents.filter { FusionAvailability.enabled || $0.name.lowercased() != "fusion" }
        case let .skillCatalog(json):
            readRequests.remove("skill")
            catalogs["skill"] = json
            skillCatalog = SkillAdminCatalog.parse(json)
        case let .pluginCatalog(json):
            readRequests.remove("plugin")
            var catalog = PluginCatalog.parse(json)
            if !DistributionFeatures.localApps {
                catalog.available.removeAll { $0.name == "local-app-builder" }
                catalog.installed.removeAll { $0.name == "local-app-builder" }
            }
            pluginCatalog = catalog
            catalogs["plugin"] = json
            catalogArrivals["plugin", default: 0] += 1
        case let .mcpConfigurationSnapshot(json): readRequests.remove("mcp"); catalogs["mcp"] = json
        case let .skillDocument(json):
            readRequests.remove("skill")
            documents["skill"] = json
            skillDocument = SkillAdminDocument.parse(json)
        case let .configurationOperation(domain, operationId, status, effect, message, detailsJson):
            let name = String(describing: domain)
            if operationId == 0, name == "hook", let detailsJson {
                readRequests.remove("hook")
                documents["hook"] = detailsJson
                return
            }
            guard operations.contains(operationId) else { return }
            if let detailsJson { documents[name] = detailsJson }
            if status == .succeeded || status == .failed {
                operations.remove(operationId)
                confirmationTimeout?.cancel()
                saving = false
                if status == .failed { errorMessage = message ?? "Configuration operation failed." }
                else {
                    if effect == .restartRequired { restartRequested = true }
                    statusMessage = message ?? (effect == .restartRequired ? String(localized: "settings_parity_saved_pending") : nil)
                }
            }
        case let .error(_, message):
            let displayMessage = message.displayText
            if saving { fail(displayMessage) }
            else if connected && !readRequests.isEmpty { errorMessage = displayMessage; readRequests = [] }
        default: break
        }
    }

    private func startConfirmationTimeout(_ timeout: Duration = .seconds(20)) {
        confirmationTimeout?.cancel()
        let generation = sourceGeneration
        confirmationTimeout = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled, let self, self.sourceGeneration == generation, self.saving else { return }
            self.fail("The engine has not confirmed this operation. Refresh before retrying; the change may already have been written.")
        }
    }

    private func fail(_ message: String) {
        confirmationTimeout?.cancel()
        errorMessage = message
        statusMessage = nil
        saving = false
        pending = nil
        operations = []
    }
}
