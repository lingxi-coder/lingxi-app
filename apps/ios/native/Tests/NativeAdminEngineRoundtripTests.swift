import Foundation
import XCTest
@testable import LingxiCode

#if canImport(harness_runtimeFFI)
import harness_runtimeFFI

private actor AdminRoundtripListener: IosEventListener {
    private var events: [ClientEvent] = []

    func onEvent(event: ClientEvent) async { events.append(event) }
    func clear() { events.removeAll(keepingCapacity: true) }
    func pop() -> ClientEvent? { events.isEmpty ? nil : events.removeFirst() }
}

/// Real Swift ABI -> native admin handlers -> typed callbacks. No provider,
/// credential store, user configuration, or successful no-op ACK can satisfy it.
final class NativeAdminEngineRoundtripTests: XCTestCase {
    func testKeylessAdminCatalogsAndCorrelatedHookValidationReturnThroughNativeCallbacks() async throws {
        let fixture = try MobileWorkspaceNativeTestFixture(testCase: self)
        let root = fixture.sandboxRoot
        let directories = MobileUserStorage.directories(managedRoot: root.appendingPathComponent("runtime", isDirectory: true).path)
        let workspace = URL(fileURLWithPath: directories.projects, isDirectory: true)
            .appendingPathComponent("\(UUID().uuidString.lowercased())/workspace", isDirectory: true)
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        try await exercise(fixture: fixture, workspace: workspace)
    }

    // Keeping the handle in this frame releases it before the caller removes its sandbox.
    private func exercise(fixture: MobileWorkspaceNativeTestFixture, workspace: URL) async throws {
        let root = fixture.sandboxRoot
        let listener = AdminRoundtripListener()
        let mediaHost = try await MainActor.run {
            try IOSNativeMediaHostComposition(
                audioConfigurationJSON: try XCTUnwrap(AudioConfigurationStore.shared.mediaRuntimeConfigurationJSON)
            ).nativeHost
        }
        let directories = MobileUserStorage.directories(managedRoot: root.appendingPathComponent("runtime", isDirectory: true).path)
        let handle = try buildIosEngineWithConfig(config: IosEngineLaunchConfigFfi(
            appVersion: nil,
            appAgentHost: false,
            brandId: directories.brandId, linuxUser: directories.linuxUser,
            configDirName: directories.configDirName, nativeConfigHome: directories.configHome,
            apiBase: "https://invalid.example", model: "", sessionMode: .code, initialSessionId: nil, initialSessionTranscriptPath: nil, schedulerController: false,
            visionDelegationEnabled: false, appSandboxRoot: root.path, projectCwd: workspace.path,
            projectAdditionalDirectories: [],
            projectMountGrants: [],
            providerConfig: IosProviderConfigFfi(providerProfilesJson: "{}", routingJson: #"{"mobileEnabledProfiles":[]}"#),
            mobileLinux: try mobileWorkspaceTestConfiguration(sandboxRoot: root),
            physicalMemoryBytes: 0, hostEnvironment: nil),
            listener: listener, mediaHost: mediaHost, share: ShareImpl(),
            notifications: NotificationImpl(), clipboard: ClipboardImpl(),
            permissions: NoopPermissionSink(), secureStorage: nil, deviceControl: nil)
        fixture.track(handle)

        func response(_ command: ClientCommand, matching predicate: (ClientEvent) -> Bool) async throws -> ClientEvent {
            await listener.clear()
            try await handle.submit(command: command)
            let deadline = Date().addingTimeInterval(20)
            while Date() < deadline {
                if let event = await listener.pop() {
                    if case let .error(_, message) = event {
                        throw NSError(domain: "Native admin command failed", code: 1,
                                      userInfo: [NSLocalizedDescriptionKey: message.displayText])
                    }
                    if predicate(event) { return event }
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            throw NSError(domain: "Timed out waiting for typed native admin reply", code: 2)
        }

        let current = await handle.workspaceState()
        let owner = current.sessionId
        XCTAssertFalse(owner.isEmpty)
        let account = try await handle.sessionAccount(expectedSessionId: owner)
        let withdrawn = try await handle.withdrawQueuedPrompt(expectedSessionId: owner, turnId: 782)
        let snapshots = await handle.turnFileSnapshots(expectedSessionId: owner)
        XCTAssertEqual(account, "null")
        XCTAssertFalse(withdrawn)
        XCTAssertTrue(snapshots.isEmpty)
        let invalidToken = await handle.applyTurnFileAction(expectedSessionId: owner, token: "invalid", undo: true)
        XCTAssertEqual(invalidToken, "unavailable")
        do {
            try await handle.setSessionAccount(expectedSessionId: owner,
                requestJson: #"{"action":"set_session_account","selection":null}"#)
            XCTFail("Missing account identity and revision must be rejected")
        } catch is MobileEngineError {}
        let unchanged = try await handle.sessionAccount(expectedSessionId: owner)
        XCTAssertEqual(unchanged, "null")

        func rejectMetadataEdit(_ action: () async throws -> Void) async throws {
            do {
                try await action()
                XCTFail("Stale transcript or unissued receipt was accepted")
            } catch is ClientError {}
        }
        try await rejectMetadataEdit {
            _ = try await handle.captureWorkspaceMetadata(sessionId: owner, transcriptPath: current.transcriptPath + ".wrong", mode: .code)
        }
        try await rejectMetadataEdit { try await handle.renameWorkspaceSession(receipt: "unissued", title: "Unrelated") }
        try await rejectMetadataEdit { try await handle.touchWorkspaceSession(receipt: "unissued") }
        let sameOwner = await handle.workspaceState().sessionId
        XCTAssertEqual(sameOwner, owner)
        guard case .modelList = await handle.scheduledModelCatalog() else { return XCTFail("Expected project catalog") }
        _ = try await response(.refreshListings(which: [.skills])) {
            if case .skills = $0 { return true }; return false
        }
        let tasks = try await response(.taskList(statusFilter: nil, requestId: "native-empty")) {
            if case .taskListComplete("native-empty", _, _) = $0 { return true }; return false
        }
        guard case let .taskListComplete(_, active, failure) = tasks else { return XCTFail("Missing task list receipt") }
        XCTAssertNil(failure)
        XCTAssertEqual(active, 0)

        let mcp = try await response(.mcpAdmin(command: McpAdminCommandDto(
            action: "get_snapshot", operationId: nil, target: nil, scope: nil, revision: nil, payloadJson: nil))) {
            if case .mcpConfigurationSnapshot = $0 { return true }; return false
        }
        guard case let .mcpConfigurationSnapshot(mcpJSON) = mcp else { return XCTFail("Expected typed MCP snapshot") }
        let scopes = try XCTUnwrap(try object(mcpJSON)["scopes"] as? [[String: Any]])
        XCTAssertFalse(scopes.isEmpty)
        XCTAssertEqual((scopes.first?["revision_sha256"] as? String)?.count, 64)

        let skills = try await response(.skillAdmin(command: SkillAdminCommandDto(
            action: "get_catalog", operationId: nil, target: nil, scope: nil, revision: nil, payloadJson: nil))) {
            if case .skillCatalog = $0 { return true }; return false
        }
        guard case let .skillCatalog(skillsJSON) = skills else { return XCTFail("Expected typed skill catalog") }
        XCTAssertNotNil(try object(skillsJSON)["entries"] as? [Any])

        let plugins = try await response(.pluginAdmin(command: PluginAdminCommandDto(
            action: "get_catalog", operationId: nil, target: nil, scope: nil, revision: nil, payloadJson: nil))) {
            if case .pluginCatalog = $0 { return true }; return false
        }
        guard case let .pluginCatalog(pluginsJSON) = plugins else { return XCTFail("Expected typed plugin catalog") }
        XCTAssertNotNil(try object(pluginsJSON)["installed"] as? [Any])
        XCTAssertNotNil(try object(pluginsJSON)["revisions"] as? [String: Any])

        let hooks = try await response(.hookAdmin(command: HookAdminCommandDto(
            action: "get_document", operationId: nil, target: nil, scope: "user", revision: nil, payloadJson: nil))) {
            if case let .configurationOperation(domain, _, _, _, _, details) = $0 {
                return domain == .hook && details != nil
            }
            return false
        }
        guard case let .configurationOperation(_, _, hookStatus, _, _, hookDetails) = hooks else {
            return XCTFail("Expected typed hook document operation")
        }
        XCTAssertEqual(hookStatus, .succeeded)
        let document = try object(XCTUnwrap(hookDetails))
        XCTAssertEqual(document["scope"] as? String, "user")
        XCTAssertEqual((document["revision_sha256"] as? String)?.count, 64)
        _ = try object(XCTUnwrap(document["own_json"] as? String))

        let operationID: UInt64 = 917
        let validation = try await response(.hookAdmin(command: HookAdminCommandDto(
            action: "validate_document", operationId: operationID, target: nil, scope: "user", revision: nil,
            payloadJson: #"{"scope":"user","hooks":{}}"#))) {
            if case let .configurationOperation(domain, id, status, _, _, _) = $0 {
                return domain == .hook && id == operationID && (status == .succeeded || status == .failed)
            }
            return false
        }
        guard case let .configurationOperation(_, returnedID, status, effect, _, _) = validation else {
            return XCTFail("Expected correlated hook validation result")
        }
        XCTAssertEqual(returnedID, operationID)
        XCTAssertEqual(status, .succeeded)
        XCTAssertEqual(effect, .notApplicable)
    }

    private func object(_ json: String) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    }
}
#else
final class NativeAdminEngineRoundtripTests: XCTestCase {
    func testAdminRequiresRealNativeBindings() { XCTFail("Native admin roundtrip requires linked harness_runtimeFFI") }
}
#endif
