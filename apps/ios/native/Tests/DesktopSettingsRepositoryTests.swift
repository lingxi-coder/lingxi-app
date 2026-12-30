import XCTest
@testable import LingxiCode

@MainActor
final class DesktopSettingsRepositoryTests: XCTestCase {
    func testAgentsAndDiagnosticsFollowTheCurrentEngineOnly() async {
        let repository = DesktopSettingsRepository()
        var listings = [[ListingKindDto]]()
        repository.configure { command in
            if case let .refreshListings(which) = command { listings.append(which) }
        }
        await repository.refreshAgents()
        await repository.refreshDiagnostics()
        XCTAssertTrue(listings.contains([.agents]))
        XCTAssertTrue(listings.contains([.status, .doctor, .settings]))
        let agent = AgentDto(name: "reviewer", description: "Review changes", toolsAllowed: ["Read", "Grep"])
        let status = StatusSnapshotDto(sessionId: "session", model: "model", modelSource: nil, nMessages: 3,
                                       totalCostUsd: 0.25, inputTokens: 11, outputTokens: 4, nMcpConnected: 1,
                                       nMcpTotal: 2, nHooks: 4, nAgents: 1, startedAt: "start", cwd: "/project",
                                       statusLine: "OK", activeWorkers: nil)
        let doctor = DoctorReportDto(checks: [.init(name: "config", status: .warn, detail: "check")],
                                     summary: .init(passed: 0, warnings: 1, failed: 0))
        XCTAssertNil(repository.agents)
        repository.consume(.agents(agents: [agent, .init(name: "Fusion", description: "", toolsAllowed: [])]))
        repository.consume(.statusSnapshot(snapshot: status))
        repository.consume(.doctorReport(report: doctor))
        XCTAssertEqual(repository.agents, [agent])
        XCTAssertEqual(repository.status, status)
        XCTAssertEqual(repository.doctor, doctor)
        repository.consume(.agents(agents: []))
        XCTAssertEqual(repository.agents, [])
        repository.configure { _ in }
        XCTAssertNil(repository.status)
        XCTAssertNil(repository.doctor)
        XCTAssertNil(repository.agents)
    }

    func testDesktopToolListsAndBlankOutputStyle() {
        XCTAssertEqual(ToolSettingsInput.tools(" Read, Edit,\r\nGrep,\nRead "), ["Read", "Edit", "Grep"])
        XCTAssertEqual(ToolSettingsInput.outputStyle(" concise ") as? String, "concise")
        XCTAssertTrue(ToolSettingsInput.outputStyle(" \n ") is NSNull)
    }

    func testRetryDraftReadsTheEditedLayerAndClearingInherits() throws {
        let routing: [String: Any] = ["aliases": ["fast": "openai/model"], "retry": ["maxAttempts": 5, "backoffMs": 250]]
        var retry = ProviderRoutingRetry(routing: routing)
        XCTAssertEqual(retry.attempts, "5")
        XCTAssertEqual(retry.backoff, "250")
        retry.attempts = "0"
        XCTAssertNil(retry.applying(to: routing))
        retry.attempts = "2.5"
        XCTAssertNil(retry.applying(to: routing))
        retry.attempts = ""
        retry.backoff = "-1"
        XCTAssertNil(retry.applying(to: routing))
        retry.backoff = "0"
        let edited = try XCTUnwrap(retry.applying(to: routing))
        XCTAssertEqual((edited["retry"] as? [String: UInt64])?["backoffMs"], 0)
        retry.backoff = " "
        let cleared = try XCTUnwrap(retry.applying(to: routing))
        XCTAssertNil(cleared["retry"])
        XCTAssertEqual((cleared["aliases"] as? [String: String])?["fast"], "openai/model")
    }

    func testDesktopConfigurationKeysFindTheRightPage() {
        for (key, page) in [
            "baseUrl": "custom-providers", "maxAttempts": "custom-providers",
            "additionalDirectories": "permissions", "disableArtifact": "tools-agent",
            "mcpServers": "mcp", "pluginConfigs": "plugins", "ConfigChange": "hooks", "doctor": "diagnostics",
        ] {
            XCTAssertTrue(DesktopSettingsEntry.search(key).contains { $0.id == page }, key)
        }
    }

    func testPermissionDefaultsAndRulesUseOnlyTheSelectedLayer() async {
        let repository = DesktopSettingsRepository()
        var submitted = [ClientCommand]()
        repository.configure { command in
            if case .refreshListings = command { return }
            submitted.append(command)
        }
        func consume(_ project: String) {
            repository.consume(.settingsSnapshot(
                effectiveJson: #"{"permissions":{"allow":["Read","Grep"]}}"#, provenanceJson: "{}", filesJson: nil,
                activeJson: nil, locked: [], layersJson: #"{"user":{"permissions":{"allow":["Read"]}},"project":\#(project)}"#,
                mergedKeys: ["permissions"]))
        }
        consume(#"{"permissions":{"allow":["Grep"]}}"#)
        await repository.savePermission(field: "defaultMode", value: "bypassPermissions", layer: .project)
        XCTAssertTrue(submitted.isEmpty)
        XCTAssertNotNil(repository.errorMessage)
        await repository.savePermission(field: "defaultMode", value: "auto", layer: .project)
        XCTAssertEqual(submitted, [.setDefaultPermissionMode(destination: .project, mode: "auto")])
        consume(#"{"permissions":{"allow":["Grep"],"defaultMode":"auto"}}"#)
        XCTAssertNil(repository.errorMessage)
        await repository.savePermission(field: "allow", value: ["Glob"], layer: .project)
        XCTAssertEqual(submitted.last, .updatePermissionRules(destination: .project, behavior: .allow,
                                                            add: ["Glob"], remove: ["Grep"]))
        consume(#"{"permissions":{"allow":["Glob"],"defaultMode":"auto"}}"#)
        XCTAssertNil(repository.errorMessage)
        XCTAssertFalse(repository.saving)
    }

    func testMcpNewServersNeverReplaceExistingEntriesAndExplicitRejectionWins() {
        let config = ["command": "demo"]
        XCTAssertEqual(MCPServerEdit.payload(scope: "project", name: " demo ", selected: nil, config: config)["create_only"] as? Bool, true)
        XCTAssertEqual(MCPServerEdit.payload(scope: "project", name: "demo", selected: "other", config: config)["create_only"] as? Bool, true)
        XCTAssertEqual(MCPServerEdit.payload(scope: "project", name: "demo", selected: "demo", config: config)["create_only"] as? Bool, false)
        let snapshot: [String: Any] = ["approval": ["revision_sha256": "r1", "enable_all_project_servers": true, "disabled_servers": ["demo"]] as [String: Any]]
        XCTAssertEqual(MCPProjectAccess(snapshot: snapshot, name: "demo")?.allowed, false)
        XCTAssertEqual(MCPProjectAccess(snapshot: snapshot, name: "other")?.allowed, true)
        XCTAssertEqual(MCPProjectAccess(snapshot: snapshot, name: "other")?.revision, "r1")
        XCTAssertNil(MCPProjectAccess(snapshot: [:], name: "other"))
    }

    func testMcpApprovalCannotClearADenialUnderAutomaticAccessOrCollidingNames() throws {
        let snapshot: [String: Any] = ["approval": ["revision_sha256": "r1", "enable_all_project_servers": true, "disabled_servers": ["demo"]] as [String: Any]]
        let denied = try XCTUnwrap(MCPProjectAccess(snapshot: snapshot, name: "demo"))
        XCTAssertFalse(denied.allowed)
        XCTAssertFalse(denied.permits("clear"))
        XCTAssertFalse(denied.permits("approve_all"))
        XCTAssertTrue(denied.permits("approve"))
        XCTAssertTrue(denied.permits("reject"))
        let separate = try XCTUnwrap(MCPProjectAccess(snapshot: ["approval": ["revision_sha256": "r2"]], name: "demo"))
        XCTAssertTrue(separate.permits("clear"))
        let colliding = try XCTUnwrap(MCPProjectAccess(snapshot: snapshot, name: "my.server", names: ["my.server", "my_server"]))
        for decision in ["approve", "reject", "clear", "approve_all"] { XCTAssertFalse(colliding.permits(decision)) }
        XCTAssertEqual(MCPProjectAccess(snapshot: snapshot, name: "plugin:x", names: ["plugin:x", "plugin_x"])?.collision, false)
        XCTAssertEqual(MCPProjectAccess.approvalName("claude.ai  name___"), "claude_ai_name")
        XCTAssertEqual(MCPProjectAccess.approvalName("a😀b"), "a_b")
    }

    func testMcpTemplateReviewNeverTurnsDraftDiscardIntoReplacement() {
        let review = MCPTemplateReview(generation: 3, scope: "project", revision: "r1", name: "demo", replacing: false)
        XCTAssertTrue(review.stillMatches(generation: 3, scope: "project", revision: "r1", name: "demo", match: .notConfigured))
        XCTAssertFalse(review.stillMatches(generation: 3, scope: "project", revision: "r1", name: "demo", match: .nameConflict))
        XCTAssertFalse(review.stillMatches(generation: 4, scope: "project", revision: "r1", name: "demo", match: .notConfigured))
        XCTAssertFalse(review.stillMatches(generation: 3, scope: "user", revision: "r1", name: "demo", match: .notConfigured))
        XCTAssertFalse(review.stillMatches(generation: 3, scope: "project", revision: "r2", name: "demo", match: .notConfigured))
        XCTAssertFalse(review.stillMatches(generation: 3, scope: "project", revision: "r1", name: "other", match: .notConfigured))
        let explicit = MCPTemplateReview(generation: 3, scope: "project", revision: "r1", name: "demo", replacing: true)
        XCTAssertTrue(explicit.stillMatches(generation: 3, scope: "project", revision: "r1", name: "demo", match: .nameConflict))
    }

    func testMcpAutomaticApprovalIsRevokedWithOnlyTheLocalFlag() async {
        let repository = DesktopSettingsRepository()
        var writes = [ClientCommand]()
        var refreshed = false
        repository.configure { command in
            if case let .mcpAdmin(admin) = command, admin.action == "get_snapshot" { refreshed = true }
            if case .updateSettings = command {
                writes.append(command)
                repository.consume(.settingsSnapshot(effectiveJson: "{}", provenanceJson: "{}", filesJson: nil, activeJson: nil,
                    locked: [], layersJson: #"{"local":{"enableAllProjectMcpServers":false,"disabledMcpjsonServers":["demo"]}}"#, mergedKeys: []))
            }
        }
        XCTAssertFalse(repository.canEditMCPApproval)
        repository.consume(.settingsSnapshot(effectiveJson: "{}", provenanceJson: "{}", filesJson: nil, activeJson: nil,
            locked: ["enabledMcpjsonServers"], layersJson: #"{"local":{}}"#, mergedKeys: []))
        XCTAssertFalse(repository.canEditMCPApproval)
        await repository.disableAutomaticMCPApproval()
        XCTAssertTrue(writes.isEmpty)
        repository.consume(.settingsSnapshot(effectiveJson: "{}", provenanceJson: "{}", filesJson: nil, activeJson: nil,
            locked: [], layersJson: #"{"local":{"enableAllProjectMcpServers":true,"disabledMcpjsonServers":["demo"]}}"#, mergedKeys: []))
        XCTAssertTrue(repository.canEditMCPApproval)
        await repository.disableAutomaticMCPApproval()
        XCTAssertEqual(writes, [.updateSettings(destination: .local, patchJson: DesktopSettingsRepository.json(["enableAllProjectMcpServers": false]))])
        XCTAssertTrue(refreshed)
        repository.configure(submitter: nil)
    }

    func testOwnLayerNeverCopiesMergedProviders() throws {
        let repository = DesktopSettingsRepository()
        repository.consume(.settingsSnapshot(effectiveJson: #"{"providers":{"user":{},"project":{}}}"#, provenanceJson: #"{"providers":"project"}"#, filesJson: nil, activeJson: nil, locked: [], layersJson: #"{"user":{"providers":{"user":{}}},"project":{"providers":{"project":{}}}}"#, mergedKeys: ["providers"]))
        let own = try XCTUnwrap(repository.ownValue(key: "providers", layer: .user) as? [String: Any])
        XCTAssertNotNil(own["user"])
        XCTAssertNil(own["project"])
        XCTAssertEqual(repository.provenanceLabel(for: "providers"), String(localized: "settings_parity_merged_layers"))
    }

    func testManagedAndDisconnectedWritesAreRejected() async {
        let repository = DesktopSettingsRepository()
        await repository.save(key: "fusion", json: "{}", layer: .managed)
        XCTAssertNotNil(repository.errorMessage)
        XCTAssertFalse(repository.saving)
        await repository.save(key: "fusion", json: "{}", layer: .user)
        XCTAssertNotNil(repository.errorMessage)
    }

    func testMcpHasIndependentScopeAndProviderPagesAreLayered() {
        XCTAssertFalse(DesktopSettingsEntry.all.first { $0.id == "mcp" }!.layered)
        XCTAssertTrue(DesktopSettingsEntry.all.first { $0.id == "custom-providers" }!.layered)
        XCTAssertTrue(DesktopSettingsEntry.all.first { $0.id == "fusion" }!.layered)
        XCTAssertEqual(Set(DesktopSettingsEntry.all.map(\.group)).count, 4)
        XCTAssertFalse(DesktopSettingsEntry.search("panelModels").contains { $0.id == "fusion" })
        XCTAssertFalse(DesktopSettingsEntry.search("").contains { $0.id == "fusion" })
        XCTAssertTrue(DesktopSettingsEntry.search("routing").contains { $0.id == "custom-providers" })
    }
    func testSaveNeedsMatchingEngineReadback() async {
        let repository = DesktopSettingsRepository()
        var submittedPatch: String?
        repository.configure { command in
            if case let .updateSettings(_, patchJson) = command { submittedPatch = patchJson }
        }
        repository.consume(snapshot(own: #"{"fusion":{"enabled":false}}"#))
        await repository.save(key: "fusion", json: #"{"enabled":true}"#, layer: .user)
        XCTAssertNotNil(submittedPatch)
        XCTAssertTrue(repository.saving, "Transport submission is not save confirmation")
        repository.consume(snapshot(own: #"{"fusion":{"enabled":true}}"#))
        XCTAssertFalse(repository.saving)
        XCTAssertNotNil(repository.statusMessage)
        XCTAssertNil(repository.errorMessage)
    }

    func testLockedKeyCannotSubmit() async {
        let repository = DesktopSettingsRepository()
        var mutations = 0
        repository.configure { command in if case .updateSettings = command { mutations += 1 } }
        repository.consume(.settingsSnapshot(effectiveJson: "{}", provenanceJson: "{}", filesJson: nil, activeJson: nil,
                                             locked: ["fusion"], layersJson: #"{"user":{}}"#, mergedKeys: []))
        await repository.save(key: "fusion", json: "{}", layer: .user)
        XCTAssertEqual(mutations, 0)
        XCTAssertNotNil(repository.errorMessage)
    }

    func testSourceChangeClearsPrivateSnapshotsAndDraftGeneration() {
        let repository = DesktopSettingsRepository()
        repository.consume(snapshot(own: #"{"providers":{"private":{}}}"#))
        let oldGeneration = repository.sourceGeneration
        repository.configure(submitter: nil)
        XCTAssertGreaterThan(repository.sourceGeneration, oldGeneration)
        XCTAssertTrue(repository.layers.isEmpty)
        XCTAssertFalse(repository.loaded)
    }

    func testMalformedLayerIsReadOnly() {
        let repository = DesktopSettingsRepository()
        repository.configure { _ in }
        repository.consume(.settingsSnapshot(effectiveJson: "{}", provenanceJson: "{}",
                                             filesJson: #"[{"layer":"user","exists":true,"parsed":false,"parse_error":"invalid JSON"}]"#,
                                             activeJson: nil, locked: [], layersJson: #"{"user":{}}"#, mergedKeys: []))
        XCTAssertFalse(repository.canEdit(key: "providers", layer: .user))
    }

    func testPendingSaveCannotRefreshOrPublishErrorIntoNewSource() async {
        let repository = DesktopSettingsRepository()
        var blocked: CheckedContinuation<Void, Error>?
        repository.configure { command in
            if case .updateSettings = command {
                try await withCheckedThrowingContinuation { blocked = $0 }
            }
        }
        repository.consume(snapshot(own: "{}"))
        let task = Task { await repository.save(key: "fusion", json: "{}", layer: .user) }
        for _ in 0..<100 where blocked == nil { await Task.yield() }
        guard let blocked else { XCTFail("Save was not suspended"); task.cancel(); return }
        var refreshCount = 0
        repository.configure { command in if case .refreshListings = command { refreshCount += 1 } }
        await Task.yield()
        let expectedCount = refreshCount
        blocked.resume(throwing: NSError(domain: "old-source", code: 1))
        await task.value
        XCTAssertEqual(refreshCount, expectedCount)
        XCTAssertFalse(repository.loaded)
        XCTAssertFalse(repository.saving)
        XCTAssertFalse(repository.errorMessage?.contains("old-source") == true)
    }

    func testAdminResultMustMatchRequestedOperation() async {
        let repository = DesktopSettingsRepository()
        var operationID: UInt64?
        repository.configure { command in
            if case let .hookAdmin(command) = command { operationID = command.operationId }
        }
        await repository.admin(domain: "hook", action: "save_document", scope: "user", revision: "expected-sha",
                               payload: #"{"scope":"user","hooks":{}}"#, mutation: true)
        guard let operationID else { XCTFail("No correlated admin command"); return }
        repository.consume(.configurationOperation(domain: .hook, operationId: operationID + 1,
                                                     status: .succeeded, effect: .applied, message: "unrelated", detailsJson: nil))
        XCTAssertTrue(repository.saving)
        repository.consume(.configurationOperation(domain: .hook, operationId: operationID,
                                                     status: .failed, effect: .notApplicable, message: "revision conflict", detailsJson: nil))
        XCTAssertFalse(repository.saving)
        XCTAssertEqual(repository.errorMessage, "revision conflict")
    }

    func testSkillCatalogRetainsLoneSurrogateDistinctFromReplacementAndPairedText() throws {
        let json = #"{"entries":[{"id":"command:re\ud800view","name":"re\ud800view","source":"plugin","writable":false,"revision":null},{"id":"command:re\ufffdview","name":"re\ufffdview","source":"plugin","writable":false,"revision":null},{"id":"ordinary","name":"pair\ud83d\ude03","source":"bundled","writable":false,"revision":"sha"},{"id":"plain","name":"plain","source":"user","writable":true}],"trash":[{"trashId":"trash:\ud800","name":"old","source":"trash","revision":null}]}"#
        let catalog = try XCTUnwrap(SkillAdminCatalog.parse(json))

        let lone = try XCTUnwrap(catalog.entries.first { $0.name.codeUnits == [0x0072, 0x0065, 0xd800, 0x0076, 0x0069, 0x0065, 0x0077] })
        let replacement = try XCTUnwrap(catalog.entries.first { $0.identity.codeUnits == Array("command:re�view".utf16) })
        XCTAssertNotEqual(lone.identity, replacement.identity)
        XCTAssertEqual(catalog.matching(link: "re�view", scope: "plugin").map(\.identity), [replacement.identity])
        XCTAssertTrue(catalog.matching(link: lone.identity.id, scope: nil).isEmpty)
        XCTAssertEqual(lone.name.codeUnits, [0x0072, 0x0065, 0xd800, 0x0076, 0x0069, 0x0065, 0x0077])
        XCTAssertEqual(lone.name.displayValue, "re�view")
        XCTAssertNil(lone.revision)

        let paired = try XCTUnwrap(catalog.entries.first { $0.id == SkillAdminIdentity(codeUnits: Array("ordinary".utf16)).id })
        XCTAssertEqual(paired.name.codeUnits, Array("pair😃".utf16))
        XCTAssertEqual(paired.name.displayValue, "pair😃")
        XCTAssertEqual(catalog.entries.first { $0.id == SkillAdminIdentity(codeUnits: Array("plain".utf16)).id }?.name.displayValue, "plain")
        XCTAssertEqual(catalog.trash.first?.identity.codeUnits, Array("trash:".utf16) + [0xd800])
        XCTAssertNil(catalog.trash.first?.revision)
    }

    func testSkillCatalogUsesLastDuplicateIdentityAndRejectsMalformedJSON() throws {
        let duplicateKeyJSON = #"{"entries":[{"id":"discarded","id":"command:re\ud800view","name":"re\ud800view","source":"plugin","writable":false}],"trash":[]}"#
        let catalog = try XCTUnwrap(SkillAdminCatalog.parse(duplicateKeyJSON))
        XCTAssertEqual(catalog.entries.first?.identity.codeUnits, Array("command:re".utf16) + [0xd800] + Array("view".utf16))

        XCTAssertNil(SkillAdminCatalog.parse(#"{"entries":[{"id":"bad\x20","name":"bad","source":"user","writable":true}],"trash":[]}"#))
        XCTAssertNil(SkillAdminCatalog.parse(#"{"entries":[{"id":"bad","name":"bad","source":"user","writable":true},],"trash":[]}"#))
    }

    func testSkillDocumentCorrelationAndAdminSubmissionKeepExactIdentityUnits() async throws {
        let loneUnits = Array("command:re".utf16) + [0xd800] + Array("view".utf16)
        let replacementUnits = Array("command:re�view".utf16)
        let loneIdentity = SkillAdminIdentity(codeUnits: loneUnits)
        let replacementIdentity = SkillAdminIdentity(codeUnits: replacementUnits)
        let loneDocumentJSON = #"{"id":"command:re\ud800view","name":"re\ud800view","source":"plugin","markdown":"lone","writable":false,"revision":"r1"}"#
        let replacementDocumentJSON = #"{"id":"command:re\ufffdview","name":"re\ufffdview","source":"plugin","markdown":"replacement","writable":false,"revision":"r2"}"#
        let loneDocument = try XCTUnwrap(SkillAdminDocument.parse(loneDocumentJSON))
        let replacementDocument = try XCTUnwrap(SkillAdminDocument.parse(replacementDocumentJSON))

        XCTAssertTrue(loneDocument.matches(selectedIdentity: loneIdentity))
        XCTAssertFalse(replacementDocument.matches(selectedIdentity: loneIdentity))
        XCTAssertTrue(replacementDocument.matches(selectedIdentity: replacementIdentity))

        let repository = DesktopSettingsRepository()
        var submitted: [ClientCommand] = []
        repository.configure { command in submitted.append(command) }
        repository.consume(.skillCatalog(catalogJson: #"{"entries":[{"id":"command:re\ud800view","name":"re\ud800view","source":"plugin","writable":false}],"trash":[]}"#))
        repository.consume(.skillDocument(documentJson: loneDocumentJSON))
        XCTAssertEqual(repository.skillCatalog?.entries.first?.identity, loneIdentity)
        XCTAssertEqual(repository.skillDocument?.identity, loneIdentity)

        await repository.admin(domain: "skill", action: "get_document", skillTarget: loneIdentity)
        let command = try XCTUnwrap(submitted.compactMap { item -> SkillAdminCommandDto? in
            guard case let .skillAdmin(command) = item else { return nil }
            return command
        }.last)
        XCTAssertEqual(command.target?.codeUnits, loneUnits)
    }

    func testAdvancedProvidersRejectInlineSecretsBeforeSubmission() async {
        let repository = DesktopSettingsRepository()
        var mutations = 0
        repository.configure { command in if case .updateSettings = command { mutations += 1 } }
        repository.consume(snapshot(own: "{}"))
        await repository.save(key: "providers", json: #"{"custom":{"type":"openai","apiKey":"test-only","models":[{"id":"model"}]}}"#, layer: .user)
        XCTAssertEqual(mutations, 0)
        XCTAssertNotNil(repository.errorMessage)
        XCTAssertFalse(repository.errorMessage?.contains("test-only") == true)
    }

    func testProviderReferencesRoundTripButInlineConnectionSecretsStayOut() async {
        let repository = DesktopSettingsRepository()
        var patches = [String]()
        repository.configure { command in
            if case let .updateSettings(_, patch) = command { patches.append(patch) }
        }
        repository.consume(snapshot(own: "{}"))
        for invalid in [
            #"{"bad/name":{"type":"openai"}}"#,
            #"{"constructor":{"type":"openai"}}"#,
            #"{"p":{"connections":[{"id":"regional"},{"id":" regional "}]}}"#,
            #"{"p":{"connections":[{"id":3}]}}"#,
            #"{"p":{"connections":[{"id":" "}]}}"#,
            #"{"p":{"connections":[{"id":"other:regional"}]}}"#,
            #"{"p":{"connections":[{"id":"other/regional"}]}}"#,
            #"{"p":{"connections":[{"id":"other#regional"}]}}"#,
            #"{"p":{"connections":[{"id":"regional","apiToken":"fixture-hidden"}]}}"#,
            #"{"p":{"connections":[{"id":"regional","headers":{"Authorization":"fixture-hidden"}}]}}"#,
            #"{"p":{"connections":[{"id":"regional","credentialIds":["acct1"," acct1 "]}]}}"#,
            #"{"p":{"connections":[{"id":"regional","apiKeyEnv":"not an env reference"}]}}"#,
            #"{"p":{"custom":{"apiKeyEnv":"MISPLACED"}}}"#,
            #"{"p":{"baseUrl":"https://user:fixture-hidden@example.test/v1"}}"#,
        ] {
            await repository.save(key: "providers", json: invalid, layer: .user)
            XCTAssertNotNil(repository.errorMessage)
            XCTAssertFalse(repository.errorMessage?.contains("fixture-hidden") == true)
        }
        XCTAssertTrue(patches.isEmpty)
        let valid = #"{"p":{"type":"openai","baseUrl":"https://example.test/v1","models":[{"id":"m"}],"apiKeyEnv":"PROVIDER_KEY","credentialIds":["acct1","acct2"],"connections":[{"id":"regional","credentialIds":["acct3"],"apiKeyEnv":"REGIONAL_KEY"}]}}"#
        await repository.save(key: "providers", json: valid, layer: .user)
        XCTAssertEqual(patches.count, 1)
        XCTAssertTrue(patches.first?.contains("REGIONAL_KEY") == true)
        repository.consume(snapshot(own: #"{"providers":\#(valid)}"#))
        XCTAssertFalse(repository.saving)
        XCTAssertNil(repository.errorMessage)
    }

    func testSavedFileDifferencesRequireReconnectButManagedOverlayDoesNot() {
        let repository = DesktopSettingsRepository()
        repository.consume(.settingsSnapshot(effectiveJson: #"{"outputStyle":"Explanatory","managedOnly":true}"#,
                                             provenanceJson: #"{"outputStyle":"user","managedOnly":"managed"}"#,
                                             filesJson: nil, activeJson: #"{"outputStyle":"Concise"}"#,
                                             locked: ["managedOnly"], layersJson: #"{"user":{"outputStyle":"Explanatory"}}"#, mergedKeys: []))
        XCTAssertEqual(repository.pendingSettingsKeys, ["outputStyle"])
        XCTAssertTrue(repository.needsReconnect)
        repository.consume(.settingsSnapshot(effectiveJson: #"{"managedOnly":true}"#, provenanceJson: #"{"managedOnly":"managed"}"#,
                                             filesJson: nil, activeJson: "{}", locked: ["managedOnly"], layersJson: "{}", mergedKeys: []))
        XCTAssertFalse(repository.needsReconnect)
    }

    func testAdminRestartEffectSurvivesSnapshotUntilConnectionChanges() async {
        let repository = DesktopSettingsRepository()
        var operationID: UInt64?
        repository.configure { command in if case let .pluginAdmin(command) = command { operationID = command.operationId } }
        await repository.admin(domain: "plugin", action: "save_config", scope: "user", revision: "revision", payload: "{}", mutation: true)
        guard let operationID else { XCTFail("No admin command"); return }
        repository.consume(.configurationOperation(domain: .plugin, operationId: operationID, status: .succeeded,
                                                     effect: .restartRequired, message: "saved", detailsJson: nil))
        repository.consume(.settingsSnapshot(effectiveJson: "{}", provenanceJson: "{}", filesJson: nil, activeJson: "{}",
                                             locked: [], layersJson: "{}", mergedKeys: []))
        XCTAssertTrue(repository.needsReconnect)
        repository.configure(submitter: nil)
        XCTAssertFalse(repository.needsReconnect)
    }

    private func snapshot(own: String) -> ClientEvent {
        .settingsSnapshot(effectiveJson: own, provenanceJson: "{}", filesJson: nil, activeJson: nil,
                          locked: [], layersJson: "{\"user\":\(own)}", mergedKeys: [])
    }

}
