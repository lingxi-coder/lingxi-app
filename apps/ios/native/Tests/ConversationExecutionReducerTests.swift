import XCTest
import SwiftUI
import Combine

@testable import LingxiCode

#if canImport(harness_runtimeFFI)
    import harness_runtimeFFI
#endif

#if canImport(harness_runtimeFFI)

    @MainActor
    final class ConversationExecutionReducerTests: XCTestCase {
        private let zeroCost = CostDto(
            totalUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            apiCalls: 0,
            sessionDurationSecs: 0,
            formatted: "$0.00",
            byAccount: []
        )

        private func makeSource(
            permissionModeRepository: PermissionModeConfigurationRepository? = nil,
            appSandboxRoot: String? = nil,
            initialSessionID: String? = nil,
            memoryOnly: Bool = false,
            remoteProjection: Bool = false
        ) -> EngineConversationSource {
            let sandbox = appSandboxRoot ?? FileManager.default.temporaryDirectory.appendingPathComponent("lingxi-reducer-\(UUID().uuidString)").path
            if appSandboxRoot == nil { addTeardownBlock { try? FileManager.default.removeItem(atPath: sandbox) } }
            var config = EngineConfig(
                apiBase: "https://api.anthropic.com",
                model: "",
                appSandboxRoot: sandbox,
                projectCwd: nil,
                sessionMode: .code,
                visionDelegationEnabled: true)
            config.initialSessionId = initialSessionID
            return EngineConversationSource(
                config: config,
                permissionModeRepository: permissionModeRepository,
                memoryOnly: memoryOnly,
                remoteProjection: remoteProjection
            )
        }

        private func enableResume(_ source: EngineConversationSource, ids: [String],
                                  submit: @escaping (ClientCommand) async throws -> Void = { _ in }) {
            source.model.engineSessions = ids.map {
                EngineSession(id: $0, title: $0, mode: .code, messageCount: 0, modifiedAt: nil,
                              relativeTime: "", transcriptPath: "/fixture/\($0).jsonl")
            }
            source.setResumeSubmitterForTesting { id, path in
                XCTAssertEqual(path, "/fixture/\(id).jsonl")
                try await submit(.resumeSession(sessionId: id, cwd: nil, expectedMode: .code))
            }
        }

        func testCompactRefusalLeavesTheActiveTurnAndAutomaticCompactionRunning() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 31, sessionId: "compact-refusal")
            source.applyForTesting(.turnStarted(turnId: 31))
            source.applyForTesting(.textDelta(text: "Working".clientTextDto))
            source.applyForTesting(.compactionStatus(phase: "summarizing", error: nil))
            let before = source.model.compactionStatus
            let run = source.model.items
            source.applyForTesting(.error(kind: .protocol, message: "cannot compact the session while a turn is in flight".clientTextDto))
            XCTAssertTrue(source.model.streaming)
            XCTAssertNil(source.model.error)
            XCTAssertNotNil(source.model.compactRejectionID)
            XCTAssertEqual(source.model.compactionStatus, before)
            XCTAssertEqual(source.model.items, run)
            source.applyForTesting(.textDelta(text: " on it".clientTextDto))
            XCTAssertTrue(source.model.streaming)
        }

        func testSplitUtf16ReplyPreservesTheLiveRow() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 910)
            source.applyForTesting(.turnStarted(turnId: 910))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0x4e2d, 0xd83d])))
            let row = source.model.messages.last!.id
            XCTAssertEqual(source.model.messages.last?.text, "中�")
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xde00])))
            XCTAssertEqual(source.model.messages.last?.id, row)
            XCTAssertEqual(source.model.messages.last?.text, "中😀")
        }

        func testCompleteSnapshotReplacesAndRetiresTheLiveUtf16Tail() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 914)
            source.applyForTesting(.turnStarted(turnId: 914))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xd83d])))
            source.applyForTesting(.messageComplete(stopReason: "max_tokens", message: MessageDto(
                transcriptUuid: nil, role: "assistant", blocks: [
                    .text(text: ClientTextDto(codeUnits: [0x4e2d, 0xd83d, 0xde00, 0xd83d])),
                ])))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xde00])))
            XCTAssertEqual(source.model.messages.filter { $0.role == .ai }.map(\.text), ["中😀�", "�"])
        }

        func testCancelledUtf16TailCannotJoinTheNextTurn() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 911)
            source.applyForTesting(.turnStarted(turnId: 911))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xd83d])))
            let row = source.model.messages.last!.id
            source.applyForTesting(.turnEnded(outcome: .cancelled, stopReason: nil, cost: zeroCost))
            source.beginTurnForTesting(turnId: 912)
            source.applyForTesting(.turnStarted(turnId: 912))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xde00])))
            XCTAssertNotEqual(source.model.messages.last?.id, row)
            XCTAssertEqual(source.model.messages.last?.text, "�")
        }

        func testRetractingAnotherResponsePreservesTheLiveUtf16Tail() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 913)
            source.applyForTesting(.turnStarted(turnId: 913))
            source.applyForTesting(.textDelta(text: "old".clientTextDto))
            source.applyForTesting(.messageIdentity(messageId: "old-response"))
            source.applyForTesting(.messageComplete(stopReason: "max_tokens", message: MessageDto(
                transcriptUuid: nil, role: "assistant", blocks: [.text(text: "old".clientTextDto)])))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xd83d])))
            let row = source.model.messages.last!.id
            source.applyForTesting(.messageRetracted(messageId: "old-response"))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xde00])))
            XCTAssertEqual(source.model.messages.last?.id, row)
            XCTAssertEqual(source.model.messages.last?.text, "😀")
        }

        func testManualCompactDuringTurnIsRejectedBeforeSubmission() async throws {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 32, sessionId: "compact-refusal")
            source.applyForTesting(.turnStarted(turnId: 32))
            let before = source.model.messages
            let refused = await source.send("/compact preserve decisions", images: [])
            XCTAssertNil(refused)
            try await source.submitEngineCommand(.forceCompact)
            XCTAssertNotNil(source.model.compactRejectionID)
            XCTAssertEqual(source.model.messages, before)
            XCTAssertTrue(source.model.streaming)
            XCTAssertNil(source.model.error)
        }

        private func makeSandboxRoot() throws -> String {
            let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(
                at: root,
                withIntermediateDirectories: true
            )
            return root.path
        }

        func testPersistedMessageUUIDSurvivesHistoryReloadAndRepeatedText() {
            let first = "4a16a316-e6fe-4d5a-9a5d-a42e390990da"
            let second = "a4f56aa2-644e-4c1b-9182-e285bfa21828"
            let source = makeSource()
            let history = [MessageDto(transcriptUuid: first, role: "user", blocks: [.text(text: "same".clientTextDto)]),
                           MessageDto(transcriptUuid: second, role: "user", blocks: [.text(text: "same".clientTextDto)])]
            source.expectSessionResumeForTesting("persisted")
            source.applyForTesting(.sessionResumed(sessionId: "persisted", mode: .code, messages: history))
            let ids = source.model.messages.map(\.id)
            XCTAssertEqual(source.model.messages.map(\.transcriptUUID), [UUID(uuidString: first), UUID(uuidString: second)])
            source.expectSessionResumeForTesting("persisted")
            source.applyForTesting(.sessionResumed(sessionId: "persisted", mode: .code, messages: history))
            XCTAssertEqual(source.model.messages.map(\.id), ids)
        }

        func testRestoredToolTranscriptUUIDsMapToCurrentToolIdentity() {
            let source = makeSource()
            let useUUID = UUID()
            let resultUUID = UUID()
            let textUUID = UUID()
            let history = [
                MessageDto(transcriptUuid: useUUID.uuidString, role: "assistant", blocks: [
                    .toolUse(id: "restored-read", tool: "Read", inputJson: "{}", header: currentToolHeader()),
                ]),
                MessageDto(transcriptUuid: resultUUID.uuidString, role: "user", blocks: [
                    .toolResult(id: "restored-read", tool: "Read", resultJson: #"{"result":"ok"}"#, isError: false, display: currentToolDisplay()),
                ]),
                MessageDto(transcriptUuid: textUUID.uuidString, role: "assistant", blocks: [
                    .text(text: "Done".clientTextDto),
                ]),
            ]
            for _ in 0..<2 {
                source.expectSessionResumeForTesting("restored-tools")
                source.applyForTesting(.sessionResumed(sessionId: "restored-tools", mode: .code, messages: history))
                XCTAssertEqual(source.model.transcriptUUIDToolIDs[useUUID], "restored-read")
                XCTAssertEqual(source.model.transcriptUUIDToolIDs[resultUUID], "restored-read")
                XCTAssertNil(source.model.transcriptUUIDToolIDs[textUUID])
            }
        }

        func testContinuationReplacesOnlyItsAssistantRowsAndConsumesThePrefixOnce() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 901)
            source.applyForTesting(.turnStarted(turnId: 901))
            let uuid = UUID().uuidString
            source.applyForTesting(.assistantBlockStart(blockKey: 1))
            source.applyForTesting(.textDelta(text: "obsolete".clientTextDto))
            source.applyForTesting(.assistantBlockIdentity(blockKey: 1, messageUuid: uuid))
            source.applyForTesting(.refusalContinuation(phase: .begin, salvageText: "part ",
                join: .exact, replacesUuids: [uuid], displaySalvageText: true))
            source.applyForTesting(.assistantBlockStart(blockKey: 2))
            source.applyForTesting(.textDelta(text: "two".clientTextDto))
            source.applyForTesting(.assistantBlockStart(blockKey: 3))
            source.applyForTesting(.textDelta(text: "next".clientTextDto))
            XCTAssertEqual(source.model.messages.filter { $0.role == .ai }.map(\.text), ["part two", "next"])
        }

        func testPluginStatusesAndToastsDoNotReplaceEachOther() {
            let source = makeSource()
            source.applyForTesting(.uiStatus(plugin: "first", text: "old".clientTextDto))
            source.applyForTesting(.uiStatus(plugin: "other", text: "visible".clientTextDto))
            source.applyForTesting(.uiStatus(plugin: "first", text: "new".clientTextDto))
            source.applyForTesting(.uiStatus(plugin: "other", text: nil))
            source.applyForTesting(.uiToast(plugin: "first", text: "toast".clientTextDto, timeoutMs: 2000))
            source.applyForTesting(.uiNotify(plugin: "other", text: "notice".clientTextDto))
            XCTAssertEqual(source.model.pluginStatuses, [.init(id: "first", text: "new")])
            XCTAssertEqual(source.model.pluginToast, "notice")
        }

        func testAssistantBlockIdentityBindsPersistedUUIDWithoutChangingVisibleRow() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 901)
            source.applyForTesting(.turnStarted(turnId: 901))
            source.applyForTesting(.assistantBlockStart(blockKey: 17))
            source.applyForTesting(.textDelta(text: "hello".clientTextDto))
            XCTAssertTrue(source.model.messages.last!.streamed)
            let row = source.model.messages.last!.id
            let uuid = "4a16a316-e6fe-4d5a-9a5d-a42e390990da"
            source.applyForTesting(.assistantBlockIdentity(blockKey: 17, messageUuid: uuid))
            source.applyForTesting(.textDelta(text: " world".clientTextDto))
            XCTAssertEqual(source.model.messages.last?.id, row)
            XCTAssertEqual(source.model.messages.last?.transcriptUUID, UUID(uuidString: uuid))
            XCTAssertEqual(source.model.messages.last?.streamed, true)
            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))
            XCTAssertFalse(source.model.streaming)
            XCTAssertEqual(source.model.messages.last?.id, row)
            XCTAssertEqual(source.model.messages.last?.streamed, true)
        }

        func testUserPersistenceIdentityCorrelatesExactQueuedTurnTokens() async throws {
            let source = makeSource()
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { commands.append($0) }
            source.model.activeSessionId = "test-session"
            let accepted = await source.send("same")
            let first = try XCTUnwrap(accepted)
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xd83d])))
            let liveRow = source.model.messages.last!.id
            let queuedToken = await source.send("same")
            XCTAssertNotNil(queuedToken)
            source.applyForTesting(.textDelta(text: ClientTextDto(codeUnits: [0xde00])))
            XCTAssertEqual(source.model.messages.first { $0.id == liveRow }?.text, "😀")
            for _ in 0..<10 { await Task.yield() }
            let turnIDs = commands.compactMap { command -> UInt64? in
                if case let .sendPrompt(_, _, _, turnID, _) = command { return turnID }
                return nil
            }
            XCTAssertEqual(turnIDs.count, 2)
            let queued = try XCTUnwrap(turnIDs.first(where: { $0 != first.clientTurnId }))
            let uuid = "4a16a316-e6fe-4d5a-9a5d-a42e390990da"
            source.applyForTesting(.userTranscriptRowIdentity(rowToken: "client-turn:\(first.clientTurnId),\(queued)", uuid: uuid))
            XCTAssertEqual(source.model.messages.filter { $0.role == .user }.map(\.transcriptUUID), [UUID(uuidString: uuid), UUID(uuidString: uuid)])
            source.applyForTesting(.userTranscriptRowIdentity(rowToken: "client-turn:unrelated", uuid: UUID().uuidString))
            XCTAssertTrue(source.model.messages.filter { $0.role == .user }.allSatisfy { $0.transcriptUUID == UUID(uuidString: uuid) })
        }

        func testRestoredLoopWakeupFoldsQuietTranscript() {
            let source = makeSource()
            source.expectSessionResumeForTesting("loop-restored")
            source.applyForTesting(.sessionResumed(sessionId: "loop-restored", mode: .code, messages: [
                MessageDto(transcriptUuid: nil, role: "system", blocks: [], loopWakeup: LoopWakeupDto(message: "first", companion: nil, streak: 0, sinceMs: 0)),
                MessageDto(transcriptUuid: nil, role: "assistant", blocks: [.text(text: "quiet".clientTextDto)]),
                MessageDto(transcriptUuid: nil, role: "system", blocks: [], loopWakeup: LoopWakeupDto(message: "second", companion: "healthy", streak: 1, sinceMs: 1)),
            ]))
            let visible = source.model.selectedAgentItems.compactMap { item -> String? in
                if case let .message(message) = item { return message.text }
                return nil
            }
            XCTAssertEqual(visible, ["second", "healthy"])
            XCTAssertTrue(source.model.messages.contains { $0.text == "quiet" })
        }

        func testFixedScheduleNoticeArrivesBeforeTurnWithoutCreatingLoopFoldMarker() {
            let source = makeSource()
            source.applyForTesting(.scheduledTaskFire(message: "Fixed task is ready"))
            XCTAssertEqual(source.model.messages.last?.text, "Fixed task is ready")
            XCTAssertNil(source.model.messages.last?.loopWakeupStreak)
            XCTAssertTrue(source.model.messages.last?.loopFoldedItemIDs.isEmpty ?? false)
            XCTAssertFalse(source.model.streaming)
            source.applyForTesting(.systemNotice(message: "Scheduled task text cannot bypass turn gating".clientTextDto, isError: false))
            XCTAssertEqual(source.model.messages.count, 1)
            XCTAssertEqual(source.model.messages.last?.text, "Fixed task is ready")
        }

        func testLoopWakeupFoldsQuietTranscriptBeforeNextTurnStarts() {
            let source = makeSource()
            source.applyForTesting(.loopWakeup(message: "first", companion: nil, streak: 0, sinceMs: 0))
            XCTAssertEqual(source.model.messages.last?.text, "first")
            source.applyForTesting(.loopWakeup(message: "second", companion: "healthy", streak: 1, sinceMs: 1))
            XCTAssertEqual(source.model.selectedAgentItems.count, 2)
            source.applyForTesting(.loopWakeup(message: "third", companion: "still healthy", streak: 2, sinceMs: 1))
            XCTAssertEqual(source.model.selectedAgentItems.count, 2)
            XCTAssertEqual(source.model.messages.count, 5, "Folding preserves transcript data")
            source.applyForTesting(.loopWakeup(message: "actionable", companion: nil, streak: 0, sinceMs: 0))
            XCTAssertEqual(source.model.selectedAgentItems.count, 3)
        }

        func testRetractionUsesExactIdentityAndPreservesLaterResponseAndNotice() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 901, sessionId: "retraction")
            source.applyForTesting(.turnStarted(turnId: 901))
            source.applyForTesting(.thinkingDelta(thinking: "failed reasoning", signature: nil))
            source.applyForTesting(.textDelta(text: "failed".clientTextDto))
            source.applyForTesting(.messageIdentity(messageId: "failed-id"))
            source.applyForTesting(.messageComplete(stopReason: "max_tokens", message: MessageDto(transcriptUuid: nil,
                role: "assistant", blocks: [.text(text: "failed".clientTextDto)]
            )))
            source.applyForTesting(.systemNotice(message: "unrelated notice".clientTextDto, isError: false))
            source.applyForTesting(.thinkingDelta(thinking: "retained reasoning", signature: nil))
            source.applyForTesting(.textDelta(text: "retained".clientTextDto))
            source.applyForTesting(.messageIdentity(messageId: "retained-id"))
            source.applyForTesting(.messageComplete(stopReason: "end_turn", message: MessageDto(transcriptUuid: nil,
                role: "assistant", blocks: [.text(text: "retained".clientTextDto)]
            )))
            source.applyForTesting(.messageRetracted(messageId: "unknown"))
            XCTAssertTrue(source.model.messages.contains { $0.text == "failed" })
            source.applyForTesting(.messageRetracted(messageId: "failed-id"))
            XCTAssertFalse(source.model.messages.contains { $0.text == "failed" })
            XCTAssertTrue(source.model.messages.contains { $0.text == "retained" })
            let runs = source.model.items.compactMap { item -> ConversationExecutionRun? in
                if case let .run(run) = item { return run }
                return nil
            }
            XCTAssertEqual(runs.map(\.reasoning).joined(), "retained reasoning")
            XCTAssertTrue(runs.flatMap(\.notices).contains { $0.text == "unrelated notice" })
            source.applyForTesting(.messageRetracted(messageId: "failed-id"))
            XCTAssertTrue(source.model.messages.contains { $0.text == "retained" })
        }

        func testBypassPermissionsIsSelectableBeforeRiskConfirmation() {
            let source = makeSource()
            let bypass = source.model.permissionOptions.first { $0.id == "bypassPermissions" }

            XCTAssertEqual(bypass?.available, true)
            XCTAssertNil(bypass?.disabledReason)
        }

        func testSuppressedPermissionRequestPropagatesToPendingModel() {
            let request = PermissionRequest(
                requestId: 123,
                kind: .toolUseConfirm(
                    toolName: "Bash",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: nil,
                owner: nil,
                suppressAlwaysAllowRule: true
            )

            let pending = PendingPermission(request: request)

            XCTAssertTrue(pending.suppressAlwaysAllowRule)
        }

        func testBypassWarningIsSkippedOnlyAfterUserSuppressesIt() {
            XCTAssertTrue(ConversationControlsSheet.requiresRiskConfirmation(
                for: "bypassPermissions",
                bypassWarningSuppressed: false
            ))
            XCTAssertFalse(ConversationControlsSheet.requiresRiskConfirmation(
                for: "bypassPermissions",
                bypassWarningSuppressed: true
            ))
            XCTAssertTrue(ConversationControlsSheet.requiresRiskConfirmation(
                for: "dontAsk",
                bypassWarningSuppressed: true
            ))
        }

        func testBypassWarningPreferencePersists() throws {
            let suiteName = "PermissionModeRepositoryTests.\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
            defer {
                defaults.removePersistentDomain(forName: suiteName)
            }
            let repository = PermissionModeConfigurationRepository(defaults: defaults)
            repository.setBypassWarningSuppressed(true)

            XCTAssertTrue(PermissionModeConfigurationRepository(defaults: defaults)
                .bypassWarningSuppressed())
        }

        func testConfirmingBypassSendsTheSessionModeCommand() async throws {
            let suiteName = "BypassSessionTests.\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
            defer {
                defaults.removePersistentDomain(forName: suiteName)
            }
            let repository = PermissionModeConfigurationRepository(defaults: defaults)
            let source = makeSource(permissionModeRepository: repository)
            var confirmations = 0
            var submitted: [ClientCommand] = []
            source.setBypassPermissionsConfirmerForTesting { confirmations += 1 }
            source.setCommandSubmitterForTesting { command in submitted.append(command) }

            source.confirmAndSetBypassPermissions(suppressWarning: true)
            await waitForSubmittedCommands(1, commands: submitted)

            XCTAssertEqual(confirmations, 1)
            guard case .setPermissionMode(mode: "bypassPermissions")? = submitted.first else {
                return XCTFail("expected a bypass permission-mode command")
            }
            XCTAssertTrue(repository.bypassWarningSuppressed())
            XCTAssertFalse(source.model.controlsPending)
        }


        func testModelSwitchWaitsForConfirmationWhileStreaming() async {
            let source = makeSource()
            source.model.activeModelId = "provider/old"
            source.model.streaming = true
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            source.setModel("provider/new")
            await waitForSubmittedCommands(1, commands: submitted)
            XCTAssertEqual(source.model.activeModelId, "provider/old")
            XCTAssertTrue(source.model.streaming)
            guard case let .setModel(model)? = submitted.first else {
                return XCTFail("expected the qualified model switch command")
            }
            XCTAssertEqual(model.codeUnits, Array("provider/new".utf16))
            source.applyForTesting(.modelChanged(model: "provider/new", modelSource: nil))
            XCTAssertEqual(source.model.activeModelId, "provider/new")
            XCTAssertTrue(source.model.streaming)
        }

        func testRejectedModelSwitchDoesNotStopStreaming() async {
            let source = makeSource()
            source.model.activeModelId = "provider/old"
            source.model.streaming = true
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting {
                submitted.append($0)
                throw NSError(domain: "ModelSwitch", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "model unavailable"])
            }

            source.setModel("provider/new")
            await waitForSubmittedCommands(1, commands: submitted)
            XCTAssertEqual(source.model.activeModelId, "provider/old")
            XCTAssertTrue(source.model.streaming)
            XCTAssertNotNil(source.model.controlsError)
            XCTAssertNil(source.model.error)
        }

        func testFastModeWaitsForEngineConfirmationAndRejectsDuplicateChanges() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            source.setFastMode(true)
            source.setFastMode(true)
            XCTAssertTrue(source.model.fastModePending)
            XCTAssertFalse(source.model.fastMode)
            await waitForSubmittedCommands(1, commands: submitted)
            XCTAssertEqual(submitted.count, 1)
            guard case .setFastMode(enabled: true)? = submitted.first else {
                return XCTFail("expected the engine speed command")
            }
            XCTAssertTrue(source.model.fastModePending)
            source.applyForTesting(.fastModeChanged(enabled: true))
            XCTAssertTrue(source.model.fastMode)
            XCTAssertFalse(source.model.fastModePending)
            XCTAssertNil(source.model.fastModeError)

            source.applyForTesting(.fastModeChanged(enabled: false))
            XCTAssertFalse(source.model.fastMode)
        }

        func testRejectedFastModeChangePreservesConfirmedStateAndReply() async {
            let source = makeSource()
            source.model.fastMode = true
            source.model.streaming = true
            source.setCommandSubmitterForTesting { _ in
                throw NSError(domain: "FastMode", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "speed unavailable"])
            }

            source.setFastMode(false)
            for _ in 0..<50 where source.model.fastModePending { await Task.yield() }
            XCTAssertTrue(source.model.fastMode)
            XCTAssertFalse(source.model.fastModePending)
            XCTAssertEqual(source.model.fastModeError, "speed unavailable")
            XCTAssertTrue(source.model.streaming)
            XCTAssertNil(source.model.error)
        }

        func testProactivityUsesConfirmedOptInAndCannotOverridePlanOrBypass() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }
            guard case .conversationControlsChanged(var controls) = planSnapshot(false, mode: "default") else {
                return XCTFail("Expected controls")
            }
            controls.proactivity = .init(optedIn: false, selectorGate: false, selectorGateEverOn: false,
                                         attachmentsEnabled: false, optInAvailable: true, level: "default")
            source.applyForTesting(.conversationControlsChanged(controls: controls))
            source.changeProactivity(.select("proactive"))
            source.changeProactivity(.enable(true))
            await waitForSubmittedCommands(1, commands: submitted)
            guard case .initializeProactivity(true, nil)? = submitted.first else { return XCTFail("Expected opt-in") }
            XCTAssertEqual(source.model.proactivity?.optedIn, false)
            controls.proactivity?.optedIn = true
            controls.proactivity?.selectorGate = true
            source.applyForTesting(.conversationControlsChanged(controls: controls))
            source.changeProactivity(.select("bypassPermissions"))
            source.changeProactivity(.select("proactive"))
            await waitForSubmittedCommands(2, commands: submitted)
            guard case .setProactivityLevel("proactive", false)? = submitted.last else { return XCTFail("Expected level") }
            controls.planActive = true
            source.applyForTesting(.conversationControlsChanged(controls: controls))
            XCTAssertNil(source.model.proactivity)
            source.changeProactivity(.enable(false))
            await Task.yield()
            XCTAssertEqual(submitted.count, 2)
        }

        private func planSnapshot(_ active: Bool, mode: String) -> ClientEvent {
            .conversationControlsChanged(controls: ConversationControlsDto(
                qualifiedModel: "test-model",
                permission: .init(requested: mode, effective: mode, options: []),
                reasoning: .init(
                    requested: .automatic, effective: .automatic,
                    spec: .init(options: [], budgetRange: nil, providerDefault: .automatic,
                                forcedReasoning: false, editable: true, disabledReason: nil)
                ),
                proactivity: nil, planActive: active
            ))
        }

        #if DEBUG
        func testPlanUsesOnlySetPlanModeInLocalAndSideChats() async {
            for side in [false, true] {
                let source = makeSource(memoryOnly: side)
                if side {
                    source.setSideOwnerForTesting(parentSessionID: UUID().uuidString, sideID: "side-a")
                }
                XCTAssertTrue(source.supportsPlanMode)
                source.applyForTesting(planSnapshot(false, mode: "bypassPermissions"))
                var submitted: [ClientCommand] = []
                source.setCommandSubmitterForTesting { submitted.append($0) }

                source.setPlanMode(true)
                source.setPlanMode(true)
                await waitForSubmittedCommands(1, commands: submitted)
                XCTAssertFalse(source.model.planActive)
                XCTAssertTrue(source.model.planModePending)
                XCTAssertEqual(source.model.requestedPermissionMode, "bypassPermissions")
                guard case .setPlanMode(enabled: true)? = submitted.first else {
                    return XCTFail("expected a Plan transition")
                }
                source.applyForTesting(planSnapshot(false, mode: "bypassPermissions"))
                XCTAssertFalse(source.model.planActive)
                XCTAssertTrue(source.model.planModePending, "a stale bootstrap snapshot cannot confirm entry")
                source.applyForTesting(planSnapshot(true, mode: "bypassPermissions"))
                XCTAssertTrue(source.model.planActive)
                XCTAssertFalse(source.model.planModePending)
                source.applyForTesting(planSnapshot(true, mode: "acceptEdits"))
                XCTAssertTrue(source.model.planActive)

                source.setPlanMode(false)
                await waitForSubmittedCommands(2, commands: submitted)
                XCTAssertEqual(submitted.count, 2)
                guard case .setPlanMode(enabled: false)? = submitted.last else {
                    return XCTFail("expected only a Plan exit")
                }
                source.applyForTesting(planSnapshot(true, mode: "acceptEdits"))
                XCTAssertTrue(source.model.planActive)
                XCTAssertTrue(source.model.planModePending, "the previous value cannot confirm exit")
                source.applyForTesting(planSnapshot(false, mode: "acceptEdits"))
                XCTAssertFalse(source.model.planActive)
                XCTAssertFalse(source.model.planModePending)
                XCTAssertEqual(source.model.effectivePermissionMode, "acceptEdits")
            }
        }
        #endif

        func testPlanWaitsForTheActiveModelAndResetsOnSessionSwitch() async {
            let source = makeSource()
            source.applyForTesting(.modelChanged(model: "other-model", modelSource: nil))
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }
            source.setPlanMode(true)
            await waitForSubmittedCommands(1, commands: submitted)
            source.applyForTesting(planSnapshot(true, mode: "default"))
            XCTAssertFalse(source.model.planActive)
            XCTAssertTrue(source.model.planModePending)

            source.applyForTesting(.modelChanged(model: "test-model", modelSource: nil))
            source.applyForTesting(planSnapshot(false, mode: "default"))
            XCTAssertTrue(source.model.planModePending)
            source.applyForTesting(planSnapshot(true, mode: "default"))
            XCTAssertTrue(source.model.planActive)
            XCTAssertFalse(source.model.planModePending)

            source.setPlanMode(false)
            XCTAssertTrue(source.model.planModePending)
            source.expectSessionResumeForTesting("another-session")
            source.applyForTesting(.sessionResumed(sessionId: "another-session", mode: .code, messages: []))
            XCTAssertFalse(source.model.planModePending)
            XCTAssertFalse(source.model.planActive)
        }

        func testLatePlanFailureCannotUnlockANewerRequest() async {
            let source = makeSource()
            var releaseFirst: CheckedContinuation<Void, Never>?
            source.setCommandSubmitterForTesting { command in
                guard case .setPlanMode(enabled: true) = command else { return }
                await withCheckedContinuation { releaseFirst = $0 }
                throw NSError(domain: "Late Plan error", code: 1)
            }
            source.setPlanMode(true)
            for _ in 0..<50 where releaseFirst == nil { await Task.yield() }
            XCTAssertNotNil(releaseFirst)
            source.applyForTesting(planSnapshot(true, mode: "default"))
            source.setPlanMode(false)
            releaseFirst?.resume()
            await flushTasks()
            XCTAssertTrue(source.model.planModePending)
            XCTAssertNil(source.model.controlsError)
            source.applyForTesting(planSnapshot(false, mode: "default"))
            XCTAssertFalse(source.model.planModePending)
            XCTAssertFalse(source.model.planActive)
        }

        func testPlanControlsAreLocalAndCannotChangeDuringATurn() async {
            let remote = makeSource(remoteProjection: true)
            XCTAssertFalse(remote.supportsPlanMode)
            let local = makeSource()
            var submitted: [ClientCommand] = []
            remote.setCommandSubmitterForTesting { submitted.append($0) }
            local.setCommandSubmitterForTesting { submitted.append($0) }
            remote.setPlanMode(true)
            local.model.streaming = true
            local.setPlanMode(true)
            await flushTasks()
            XCTAssertTrue(submitted.isEmpty)
            XCTAssertFalse(local.model.planModePending)
        }

        func testRejectedPlanExitPreservesTheConfirmedPlanAndPermission() async {
            let source = makeSource()
            source.applyForTesting(planSnapshot(true, mode: "default"))
            source.setCommandSubmitterForTesting { _ in
                throw NSError(domain: "Plan", code: 1)
            }
            source.setPlanMode(false)
            for _ in 0..<50 where source.model.planModePending { await Task.yield() }
            XCTAssertFalse(source.model.planModePending)
            XCTAssertNotNil(source.model.controlsError)
            XCTAssertTrue(source.model.planActive)
            XCTAssertEqual(source.model.effectivePermissionMode, "default")
        }

        func testNormalPermissionModeSendsTheSessionModeCommand() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in submitted.append(command) }

            source.setPermissionMode("default")
            await waitForSubmittedCommands(1, commands: submitted)

            guard case .setPermissionMode(mode: "default")? = submitted.first else {
                return XCTFail("expected a default permission-mode command")
            }
            XCTAssertFalse(source.model.controlsPending)
        }

        func testSettingsPermissionSelectionUsesTheSameEnginePersistenceCommand() async throws {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            // SettingsHost calls this path, whereas the composer calls
            // setPermissionMode. Both must reach the engine's persisted setter.
            try await source.submitEngineCommand(.setPermissionMode(mode: "acceptEdits"))

            XCTAssertEqual(submitted.count, 1)
            guard case .setPermissionMode(mode: "acceptEdits")? = submitted.first else {
                return XCTFail("expected the shared engine permission-mode setter")
            }
        }

        func testRejectedPermissionSelectionKeepsThePreviousMode() async {
            let source = makeSource()
            source.model.requestedPermissionMode = "acceptEdits"
            source.model.effectivePermissionMode = "acceptEdits"
            source.model.streaming = true
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting {
                submitted.append($0)
                throw NSError(domain: "PermissionSelection", code: 1)
            }

            source.setPermissionMode("default")
            await waitForSubmittedCommands(1, commands: submitted)

            XCTAssertEqual(source.model.requestedPermissionMode, "acceptEdits")
            XCTAssertEqual(source.model.effectivePermissionMode, "acceptEdits")
            XCTAssertFalse(source.model.controlsPending)
            XCTAssertNotNil(source.model.controlsError)
            XCTAssertTrue(source.model.streaming)
        }

        func testRejectedBypassConfirmationDoesNotSubmitOrSuppressTheWarning() async throws {
            let suiteName = "RejectedBypassTests.\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
            defer { defaults.removePersistentDomain(forName: suiteName) }
            let repository = PermissionModeConfigurationRepository(defaults: defaults)
            let source = makeSource(permissionModeRepository: repository)
            source.model.requestedPermissionMode = "acceptEdits"
            var submitted: [ClientCommand] = []
            var confirmations = 0
            source.setBypassPermissionsConfirmerForTesting {
                confirmations += 1
                throw NSError(domain: "BypassConfirmation", code: 1)
            }
            source.setCommandSubmitterForTesting { submitted.append($0) }

            source.confirmAndSetBypassPermissions(suppressWarning: true)
            for _ in 0..<50 where source.model.controlsPending { await Task.yield() }

            XCTAssertEqual(confirmations, 1)
            XCTAssertTrue(submitted.isEmpty)
            XCTAssertEqual(source.model.requestedPermissionMode, "acceptEdits")
            XCTAssertFalse(repository.bypassWarningSuppressed())
            XCTAssertFalse(source.model.controlsPending)
            XCTAssertNotNil(source.model.controlsError)
        }

        private func flushTasks(_ count: Int = 4) async {
            for _ in 0..<count { await Task.yield() }
        }

        private func waitForSubmittedCommands(
            _ expectedCount: Int,
            commands: @autoclosure () -> [ClientCommand]
        ) async {
            // Task.yield() can immediately resume the same task on a busy simulator.
            let deadline = ContinuousClock.now + .seconds(2)
            while commands().count < expectedCount && ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(5))
            }
        }

        func testHeartbeatsAreClockOnlyAndUnpairedResultsEnterTheActivityLedger() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 7, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 7))
            let initial = source.model.items
            source.applyForTesting(.toolHeartbeat(id: "missing", tool: "Read", elapsedMs: 2_000))
            XCTAssertEqual(source.model.items, initial)
            source.applyForTesting(.toolUseStarted(id: "known", tool: "Read", inputJson: "{}", header: currentToolHeader()))
            source.applyForTesting(.toolHeartbeat(id: "known", tool: "Read", elapsedMs: 1_100))
            let firstTick = source.model.items
            source.applyForTesting(.toolHeartbeat(id: "known", tool: "Read", elapsedMs: 1_900))
            source.applyForTesting(.toolHeartbeat(id: "known", tool: "Read", elapsedMs: 800))
            XCTAssertEqual(source.model.items, firstTick)
            for id in ["known", "orphan"] {
                source.applyForTesting(.toolUseResult(id: id, tool: "Read", resultJson: "{}",
                    isError: false, display: currentToolDisplay()))
            }
            let settled = source.model.items
            let rows = ConversationRenderLayout.timelineRows(settled)
            let tools = rows.compactMap { row -> String? in
                if case let .tool(_, tool) = row { return tool.id }
                return nil
            }
            XCTAssertEqual(tools, ["known", "orphan"])
            source.applyForTesting(.toolHeartbeat(id: "known", tool: "Read", elapsedMs: 5_000))
            XCTAssertEqual(source.model.items, settled)
        }

        func testShellLifecycleBuildsStructuredRunCard() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 7, sessionId: "session-a")

            source.applyForTesting(.turnStarted(turnId: 7))
            source.applyForTesting(
                .toolUseStarted(
                    id: "task-1",
                    tool: "bash",
                    inputJson: #"{"command":"echo ok","cwd":"/home/lingxi/lingxi"}"#,
                    header: currentToolHeader()
                ))
            source.applyForTesting(.toolHeartbeat(id: "task-1", tool: "bash", elapsedMs: 320))
            source.applyForTesting(
                .toolUseResult(
                    id: "task-1",
                    tool: "bash",
                    resultJson: #"{"data":{"stdout":"ok\n","stderr":"","exit_code":0,"duration_ms":480,"truncated":false}}"#,
                    isError: false,
                    display: currentToolDisplay()
                ))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected a run render item")
            }

            XCTAssertEqual(run.status, .running, "tool events do not end the turn")
            XCTAssertEqual(run.shellCards.count, 1)
            XCTAssertEqual(run.shellCards[0].command, "echo ok")
            XCTAssertEqual(run.shellCards[0].cwd, "/home/lingxi/lingxi")
            XCTAssertEqual(run.shellCards[0].stdout, "ok\n")
            XCTAssertEqual(run.shellCards[0].durationMs, 480)
            XCTAssertEqual(run.shellCards[0].status, .completed)
            XCTAssertEqual(run.tools.first?.tool, "Shell")
            XCTAssertEqual(run.tools.first?.status, .completed)
            XCTAssertEqual(source.model.statusLine, "Shell 完成")
        }

        func testStoragePauseFollowsRuntimeAcknowledgmentAndSessionEnd() {
            let source = makeSource()
            source.applyForTesting(.sessionStorageState(diskFull: true))
            XCTAssertTrue(source.model.storagePaused)
            source.applyForTesting(.sessionStorageState(diskFull: false))
            XCTAssertFalse(source.model.storagePaused)
            source.applyForTesting(.sessionStorageState(diskFull: true))
            source.applyForTesting(.sessionEnded)
            XCTAssertFalse(source.model.storagePaused)
        }

        func testQueryModelReceiptDoesNotChangeSelectionOrLeakIntoNextTurn() {
            let source = makeSource()
            source.model.activeModelId = "selected"
            source.beginTurnForTesting(turnId: 9, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 9))
            source.applyForTesting(.queryModelChange(toModel: "served-model"))
            source.applyForTesting(.textDelta(text: "a".clientTextDto))
            source.applyForTesting(.textDelta(text: "b".clientTextDto))
            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))
            XCTAssertEqual(source.model.messages.last?.servedModel, "served-model")
            XCTAssertEqual(source.model.activeModelId, "selected")
            source.beginTurnForTesting(turnId: 10, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 10))
            source.applyForTesting(.textDelta(text: "next".clientTextDto))
            XCTAssertNil(source.model.messages.last?.servedModel)
        }

        func testLiveActivityLedgerPreservesWireOrderAndTextBoundaries() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 8, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 8))
            source.applyForTesting(.thinkingDelta(thinking: "inspect ", signature: nil))
            source.applyForTesting(.thinkingDelta(thinking: "workspace", signature: nil))
            source.applyForTesting(.toolUseStarted(
                id: "tool-a", tool: "Read", inputJson: #"{"path":"a"}"#, header: currentToolHeader()))
            source.applyForTesting(.textDelta(text: "result text".clientTextDto))
            source.applyForTesting(.systemNotice(message: "waiting".clientTextDto, isError: false))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else { return XCTFail("expected active run") }
            XCTAssertEqual(run.activities.count, 4)
            guard case let .reasoning(_, reasoning) = run.activities[0],
                  case .tool(let toolID) = run.activities[1],
                  case .textBoundary = run.activities[2],
                  case .notice(let noticeID) = run.activities[3]
            else { return XCTFail("activity order must follow event order") }
            XCTAssertEqual(reasoning, "inspect workspace")
            XCTAssertEqual(toolID, "tool-a")
            XCTAssertTrue(noticeID.hasPrefix("notice-"))

            let groups = source.model.visibleTimelineGroups
            XCTAssertEqual(groups.filter(\.isToolGroup).count, 1)
            XCTAssertEqual(groups.map(\.status), [.running, .running, nil, .running])
        }

        func testLiveTimelineInterleavesTextToolAndLaterText() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 81, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 81))
            source.applyForTesting(.textDelta(text: "A".clientTextDto))
            source.applyForTesting(.toolUseStarted(
                id: "tool-a",
                tool: "Read",
                inputJson: #"{"path":"a"}"#,
                header: currentToolHeader()
            ))
            source.applyForTesting(.textDelta(text: "B".clientTextDto))
            source.applyForTesting(.messageComplete(
                stopReason: "tool_use",
                message: MessageDto(transcriptUuid: nil, role: "assistant", blocks: [
                    .text(text: "A".clientTextDto),
                    .toolUse(id: "tool-a", tool: "Read", inputJson: #"{"path":"a"}"#, header: currentToolHeader()),
                    .text(text: "B".clientTextDto),
                ])
            ))

            let order = source.model.visibleTimelineGroups.flatMap(\.rows).map { row -> String in
                switch row {
                case let .message(message): return "message:\(message.text)"
                case let .tool(_, trace): return "tool:\(trace.id)"
                case .reasoning: return "reasoning"
                case .notice: return "notice"
                case .commandOutput: return "command-output"
                }
            }
            XCTAssertEqual(order, ["message:A", "tool:tool-a", "message:B"])

            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost)
            )
            XCTAssertEqual(
                source.model.turnCompletion?.finalAssistantText,
                "B",
                "closing MessageComplete must not erase the final text used by turn completion"
            )
        }

        func testSettledDurableTurnRequestsAuthoritativeSessionRefresh() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 31, sessionId: "session-a")

            XCTAssertEqual(source.model.sessionRefreshRevision, 0)
            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))

            XCTAssertEqual(source.model.sessionRefreshRevision, 1)
            XCTAssertFalse(source.model.streaming)
        }

        func testTerminalRunStaysAnchoredBeforeLaterOutOfBandNotice() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 33, sessionId: "session-a")

            source.applyForTesting(.turnStarted(turnId: 33))
            source.applyForTesting(.messageComplete(
                stopReason: "end_turn",
                message: MessageDto(transcriptUuid: nil, role: "assistant", blocks: [.text(text: "完成".clientTextDto)])
            ))
            source.applyForTesting(.taskStatusChanged(
                taskId: "late-task", status: .completed, originSessionId: nil, error: nil))
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))

            let kinds = source.model.items.map { item -> String in
                switch item {
                case .message: return "message"
                case .commandOutput: return "command-output"
                case .run: return "run"
                case .notice: return "notice"
                }
            }
            XCTAssertEqual(
                kinds,
                ["run", "message", "notice"],
                "the terminal result belongs to its assistant message, not the list tail")
        }

        func testCoordinatorWorkerOutlivesStaleRosterAndKeepsReportMetadata() {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            let agent = SessionAgentSummaryDto(reportDelivery: "flagged", agentId: "agent:worker",
                name: "snapshot".clientTextDto, agentType: "worker", model: "model", modelProfile: nil,
                status: "completed", latestActivity: nil, updatedAtMs: 10)
            func worker(_ status: String) {
                source.applyForTesting(.coordinatorWorker(worker: CoordinatorWorkerDto(
                    agentId: agent.agentId, name: "live", agentType: "executor", status: status)))
            }
            worker("working")
            source.applyForTesting(.sessionAgentList(sessionId: "session-a", agents: [agent]))
            source.applyForTesting(.sessionAgentUpdated(sessionId: "session-a", agent: agent))
            source.applyForTesting(.sessionAgentList(sessionId: "session-a", agents: []))
            let live = source.model.agentSummaries.first { $0.id == agent.agentId }
            XCTAssertEqual(live?.name, "live")
            XCTAssertEqual(live?.status, "running")
            XCTAssertEqual(live?.model, "model")
            XCTAssertEqual(live?.reportDelivery, "flagged")
            worker("failed")
            source.applyForTesting(.sessionAgentList(sessionId: "session-a", agents: [agent]))
            XCTAssertEqual(source.model.agentSummaries.first { $0.id == agent.agentId }?.status, "failed")
            source.applyForTesting(.sessionAgentList(sessionId: "session-a", agents: []))
            XCTAssertFalse(source.model.agentSummaries.contains { $0.id == agent.agentId })
            XCTAssertTrue(source.model.items.isEmpty)
        }

        func testWorkspaceAttachmentPathsAreScopedAndDeduplicated() {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            for path in ["sub/notes.md", "sub/notes.md", "  ", "other/notes.md"] {
                source.applyForTesting(.attachment(attachment: .nestedMemory(displayPath: path)))
            }
            XCTAssertEqual(source.model.workspaceAttachments, ["sub/notes.md", "other/notes.md"])
            XCTAssertTrue(ConversationSummarySheet.hasResources(source.model))
            source.model.activeSessionId = "session-b"
            XCTAssertTrue(source.model.workspaceAttachments.isEmpty)
        }

        func testCoordinatorWorkersKeepBackgroundExecutionAfterTurnEndsUntilIdlePush() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 34, sessionId: "session-a")

            source.applyForTesting(.turnStarted(turnId: 34))
            source.applyForTesting(.coordinatorStatus(activeWorkers: 1, team: "review"))
            source.applyForTesting(.messageComplete(
                stopReason: "end_turn",
                message: MessageDto(transcriptUuid: nil, role: "assistant", blocks: [.text(text: "Delegated".clientTextDto)])
            ))
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))

            XCTAssertTrue(
                source.model.requiresBackgroundExecution,
                "a worker can outlive the assistant turn that started it")

            source.applyForTesting(.coordinatorStatus(activeWorkers: 0, team: "review"))
            XCTAssertFalse(source.model.requiresBackgroundExecution)
        }

        func testCoordinatorIdlePushClearsWorkersFromAnEarlierTurn() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 35, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 35))
            source.applyForTesting(.coordinatorStatus(activeWorkers: 1, team: "review"))
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))

            source.beginTurnForTesting(turnId: 36, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 36))
            source.applyForTesting(.coordinatorStatus(activeWorkers: 0, team: "review"))
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))

            let workerCounts = source.model.items.compactMap { item -> UInt32? in
                guard case let .run(run) = item else { return nil }
                return run.activeWorkers
            }
            XCTAssertTrue(workerCounts.allSatisfy { $0 == 0 })
            XCTAssertFalse(source.model.requiresBackgroundExecution)
        }

        func testPendingSessionTransitionDoesNotRequestPrematureCatalogRefresh() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 32, sessionId: "session-a")
            source.model.sessionTransitionPending = true

            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))

            XCTAssertEqual(source.model.sessionRefreshRevision, 0)
        }

        func testReconnectClearsWhenOutputResumesOrTurnEnds() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 3, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 3))
            source.applyForTesting(.apiRetry(message: "offline", attempt: 1, maxRetries: 5, delayMs: 1000))
            XCTAssertEqual(ConversationRenderLayout.pinnedRun(source.model.items)?.retry?.attempt, 1)
            source.applyForTesting(.textDelta(text: "recovered".clientTextDto))
            XCTAssertNil(ConversationRenderLayout.pinnedRun(source.model.items)?.retry)
            source.applyForTesting(.apiRetry(message: "offline", attempt: 2, maxRetries: 5, delayMs: 1000))
            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))
            for item in source.model.items {
                if case let .run(run) = item { XCTAssertNil(run.retry) }
            }
        }

        func testUsageDeltasSnapshotsAndCompactionBoundaries() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 3, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 3))
            let seed = ClientEvent.usageUpdate(isSnapshot: nil, inputTokens: 100, outputTokens: 2, cacheReadTokens: 5, cacheCreationTokens: 4)
            source.applyForTesting(seed)
            source.applyForTesting(.usageUpdate(isSnapshot: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0))
            XCTAssertEqual(source.model.contextUsage?.inputTokens, 100)
            source.applyForTesting(.usageUpdate(isSnapshot: nil, inputTokens: 0, outputTokens: 9, cacheReadTokens: 0, cacheCreationTokens: 0))
            XCTAssertEqual(source.model.contextUsage, ConversationUsageSnapshot(inputTokens: 100, outputTokens: 9, cacheReadTokens: 5, cacheCreationTokens: 4))
            let completed = ClientEvent.compactionCompleted(messagesBefore: 8, messagesAfter: 2, bytesSaved: 10, summary: " notes ".clientTextDto)
            source.applyForTesting(completed)
            XCTAssertNil(source.model.contextUsage)
            source.applyForTesting(seed)
            source.applyForTesting(.compactionStatus(phase: "restoring", error: nil))
            source.applyForTesting(completed)
            XCTAssertEqual(source.model.compactionStatus, .completed(messagesBefore: 8, messagesAfter: 2, bytesSaved: 10, summary: "notes"))
            XCTAssertEqual(source.model.contextUsage?.inputTokens, 100)
            XCTAssertEqual(ConversationRenderLayout.pinnedRun(source.model.items)?.compactions.count, 1)
            source.applyForTesting(.usageUpdate(isSnapshot: true, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0))
            XCTAssertEqual(source.model.contextUsage?.inputTokens, 0)
            source.applyForTesting(.sessionEnded)
            XCTAssertNil(source.model.contextUsage)
        }

        func testColdReplayRestoresUsageRetryAndCost() async throws {
            let root = try makeSandboxRoot()
            let first = makeSource(appSandboxRoot: root)
            try await first.beginDurableTurnForTesting(turnId: 810, sessionId: "session-a")
            let source = makeSource(appSandboxRoot: root)
            source.setCommandSubmitterForTesting { command in
                guard case .attachTurn = command else { return }
                let events = [
                    #"{"type":"api_retry","attempt":-1,"max_retries":3,"message":"bad","delay_ms":1}"#,
                    #"{"type":"usage_update","input_tokens":100,"output_tokens":2,"cache_read_tokens":5,"cache_creation_tokens":4}"#,
                    #"{"type":"usage_update","input_tokens":0,"output_tokens":9,"cache_read_tokens":0,"cache_creation_tokens":0}"#,
                    #"{"type":"cost_update","formatted":"$0.05","by_account":[{"attribution":{"provider_id":"provider","account_id":"a","auth_kind":"api_key","identity_generation":3},"model":"test","total_nano_usd":50000000,"input_tokens":100,"output_tokens":9,"cache_read_input_tokens":5,"cache_creation_input_tokens":4,"reasoning_tokens":2,"web_search_requests":0,"request_count":1}]}"#,
                    #"{"type":"text_delta","text":"partial"}"#,
                    #"{"type":"message_identity","message_id":"message-a"}"#,
                    #"{"type":"message_complete","message":{"role":"assistant","blocks":[{"type":"text","text":"final answer"}]}}"#,
                    #"{"type":"visualization_block","status":"pending"}"#,
                    #"{"type":"visualization_block","status":"ready","reference":{"id":"chart","revision":2}}"#,
                    #"{"type":"api_retry","attempt":2,"max_retries":3,"message":"busy","delay_ms":500}"#
                ]
                source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                    sessionId: "session-a", turnId: 810, state: .pausedRecoverable,
                    firstSequence: 1, lastSequence: UInt64(events.count), safeToResume: true, reason: nil)))
                for (index, json) in events.enumerated() {
                    source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: 810,
                        sequence: UInt64(index + 1), eventJson: json))
                    if index == 0 { XCTAssertTrue(source.model.items.isEmpty) }
                }
                guard case let .run(run)? = source.model.items.first else { return XCTFail("Missing restored run") }
                XCTAssertEqual(run.usage, ConversationUsageSnapshot(inputTokens: 100, outputTokens: 9, cacheReadTokens: 5, cacheCreationTokens: 4))
                XCTAssertEqual(run.retry?.delayMs, 500)
                XCTAssertEqual(run.costFormatted, "$0.05")
                XCTAssertEqual(source.model.accountUsage.first?.tokens, 120)
                XCTAssertEqual(source.model.accountUsage.first?.generation, 3)
                XCTAssertEqual(source.model.messages.first?.text, "final answer")
                XCTAssertEqual(source.model.messages.last?.visualization?.revision, 2)
                XCTAssertFalse(source.model.requiresBackgroundExecution)
            }
            source.expectSessionResumeForTesting("session-a")
            source.applyForTesting(.sessionResumed(sessionId: "session-a", mode: .code, messages: []))
            await source.waitForDurableRecoveryForTesting()
            XCTAssertEqual(source.model.contextUsage?.outputTokens, 9)
        }

        func testTelemetryAndCoordinatorEventsAccumulateOnActiveRun() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 3, sessionId: "session-a")

            source.applyForTesting(.turnStarted(turnId: 3))
            source.applyForTesting(.thinkingDelta(thinking: "reasoning", signature: nil))
            source.applyForTesting(.systemNotice(message: "still working".clientTextDto, isError: false))
            source.applyForTesting(
                .usageUpdate(isSnapshot: nil, inputTokens: 11, outputTokens: 22, cacheReadTokens: 3, cacheCreationTokens: 4))
            source.applyForTesting(.apiRetry(message: "429", attempt: 2, maxRetries: 5, delayMs: 1200))
            source.applyForTesting(.costUpdate(
                totalUsd: 0.12, inputTokens: 11, outputTokens: 22, apiCalls: 1, sessionDurationSecs: 9, formatted: "$0.12", byAccount: []))
            source.applyForTesting(.compactionCompleted(
                messagesBefore: 20,
                messagesAfter: 7,
                bytesSaved: 4096,
                summary: ClientTextDto(codeUnits: Array("kept context".utf16))))
            source.applyForTesting(.coordinatorStatus(activeWorkers: 2, team: "triage"))
            source.applyForTesting(
                .coordinatorWorker(
                    worker: CoordinatorWorkerDto(agentId: "w1", name: "worker-1", agentType: "executor", status: "working")))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected a run render item")
            }

            XCTAssertEqual(run.reasoning, "reasoning")
            XCTAssertEqual(run.notices.last?.text, "still working")
            XCTAssertEqual(run.usage, ConversationUsageSnapshot(inputTokens: 11, outputTokens: 22, cacheReadTokens: 3, cacheCreationTokens: 4))
            XCTAssertEqual(run.retry, ConversationRetrySnapshot(message: "429", attempt: 2, maxRetries: 5, delayMs: 1200))
            XCTAssertEqual(run.costFormatted, "$0.12")
            XCTAssertEqual(run.compactions.first?.messagesAfter, 7)
            XCTAssertEqual(run.activeWorkers, 2)
            XCTAssertEqual(run.coordinatorTeam, "triage")
            XCTAssertEqual(run.workers.first?.name, "worker-1")
        }

        func testMessageCompleteKeepsThoughtAndToolsOutOfMessageBubble() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 9, sessionId: "session-a")

            source.applyForTesting(.turnStarted(turnId: 9))
            source.applyForTesting(.thinkingDelta(thinking: "推理", signature: nil))
            source.applyForTesting(.toolUseStarted(
                id: "t1",
                tool: "Read",
                inputJson: #"{"path":"/tmp/a"}"#,
                header: currentToolHeader()
            ))
            source.applyForTesting(.textDelta(text: "正文".clientTextDto))
            source.applyForTesting(.messageComplete(
                stopReason: "end_turn",
                message: MessageDto(transcriptUuid: nil, role: "assistant", blocks: [
                    .thinking(thinking: "推理", signature: nil),
                    .toolUse(id: "t1", tool: "Read", inputJson: #"{"path":"/tmp/a"}"#, header: currentToolHeader()),
                    .text(text: "正文".clientTextDto),
                    .toolResult(id: "t1", tool: "Read", resultJson: #"{"result":"ok"}"#, isError: false, display: currentToolDisplay()),
                ])))

            XCTAssertEqual(source.model.messages.count, 1)
            let message = source.model.messages[0]
            let detail = source.model.messageDetails[message.id]

            XCTAssertNotNil(detail)
            XCTAssertEqual(detail?.blocks, [.text("正文")])
            XCTAssertEqual(message.text, "正文")

            let rows = source.model.visibleTimelineGroups.flatMap(\.rows)
            XCTAssertEqual(rows.filter { if case .reasoning = $0 { return true }; return false }.count, 1)
            XCTAssertEqual(rows.filter { if case .tool = $0 { return true }; return false }.count, 1)
            XCTAssertEqual(rows.filter { if case .message = $0 { return true }; return false }.count, 1)
        }

        func testUnloadedSlashCatalogNeverRoutesSlashTextAsPrompt() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in submitted.append(command) }

            XCTAssertFalse(source.model.slashCommandsLoaded)
            let refused = await source.send("  /help  ")
            XCTAssertNil(refused)
            await flushTasks()

            XCTAssertTrue(submitted.isEmpty)
            XCTAssertTrue(source.model.messages.isEmpty)
            XCTAssertFalse(source.model.streaming)
        }

        func testStreamingMessageKeepsStableIdentityAcrossUpdates() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 10, sessionId: "session-a")

            source.applyForTesting(.textDelta(text: "Hel".clientTextDto))
            let initialMessageID = source.model.messages[0].id
            let initialRenderID = source.model.items[0].id

            source.applyForTesting(.textDelta(text: "lo".clientTextDto))

            XCTAssertEqual(source.model.messages[0].id, initialMessageID)
            XCTAssertEqual(source.model.items[0].id, initialRenderID)
            XCTAssertEqual(source.model.messages[0].text, "Hello")

            source.applyForTesting(.messageComplete(
                stopReason: "end_turn",
                message: MessageDto(transcriptUuid: nil, role: "assistant", blocks: [.text(text: "Hello!".clientTextDto)])
            ))

            XCTAssertEqual(source.model.messages[0].id, initialMessageID)
            XCTAssertEqual(source.model.items[0].id, initialRenderID)
            XCTAssertEqual(source.model.messages[0].text, "Hello!")
        }

        func testLateEventsDroppedAfterSessionResume() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 4, sessionId: "old-session")

            source.applyForTesting(.turnStarted(turnId: 4))
            source.applyForTesting(
                .toolUseStarted(
                    id: "task-2",
                    tool: "bash",
                    inputJson: #"{"command":"pwd"}"#,
                    header: currentToolHeader()
                ))
            source.expectSessionResumeForTesting("new-session")
            source.applyForTesting(.sessionResumed(sessionId: "new-session", mode: .code, messages: []))
            source.applyForTesting(
                .toolUseResult(
                    id: "task-2",
                    tool: "bash",
                    resultJson: #"{"data":{"stdout":"stale","stderr":"","exit_code":0}}"#,
                    isError: false,
                    display: currentToolDisplay()
                ))

            XCTAssertTrue(source.model.messages.isEmpty)
            XCTAssertFalse(source.model.items.contains {
                if case let .run(run) = $0 {
                    return run.shellCards.contains(where: { $0.stdout == "stale" })
                }
                return false
            })
        }

        func testCancellationKeepsTurnOwnedAndDraftSendBlockedUntilHostReturns() async {
            let source = makeSource()
            var submittedCommands: [ClientCommand] = []
            var releaseCancellation: CheckedContinuation<Void, Never>?
            source.setCommandSubmitterForTesting { command in
                await MainActor.run {
                    submittedCommands.append(command)
                }
                if case .cancel = command {
                    await withCheckedContinuation { continuation in
                        releaseCancellation = continuation
                    }
                }
            }

            source.beginTurnForTesting(turnId: 1, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 1))
            source.applyForTesting(.toolUseStarted(
                id: "tool-a",
                tool: "WebSearch",
                inputJson: #"{"query":"weather"}"#,
                header: currentToolHeader()
            ))
            source.cancel()
            await flushTasks()

            _ = await source.send("B prompt")
            await flushTasks()

            XCTAssertTrue(source.model.isCancelling)
            XCTAssertTrue(source.model.streaming, "the current owner remains live while Cancel awaits Block tools")
            XCTAssertEqual(source.model.statusLine, "正在停止…")
            XCTAssertEqual(submittedCommands.count, 1, "the next prompt must stay local while Cancel is pending")
            if case let .cancel(turnId)? = submittedCommands.first {
                XCTAssertEqual(turnId, 1)
            } else {
                XCTFail("expected the matching cancel submission")
            }
            XCTAssertTrue(source.model.messages.isEmpty, "a blocked send must not append or consume the draft")

            source.applyForTesting(.toolHeartbeat(id: "tool-a", tool: "WebSearch", elapsedMs: 2_000))
            guard case let .run(stoppingRun)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                releaseCancellation?.resume()
                return XCTFail("expected the active run")
            }
            XCTAssertEqual(stoppingRun.tools.first?.status, .running)
            XCTAssertEqual(stoppingRun.tools.first?.elapsedMs, 2_000, "heartbeat must keep advancing during safe cancellation")

            source.applyForTesting(.turnEnded(outcome: .cancelled, stopReason: nil, cost: zeroCost))
            await flushTasks()
            XCTAssertFalse(source.model.streaming, "terminal may settle the visible run")
            XCTAssertTrue(source.model.isCancelling, "terminal must not release send before Cancel FFI returns")

            releaseCancellation?.resume()
            releaseCancellation = nil
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "session-a",
                turnId: 1,
                state: .cancelled,
                firstSequence: 0,
                lastSequence: 0,
                safeToResume: false,
                reason: "user_cancelled"
            )))
            await flushTasks(8)

            XCTAssertFalse(source.model.isCancelling)
            _ = await source.send("B prompt")
            await flushTasks()

            XCTAssertEqual(submittedCommands.count, 2, "B should submit exactly once after cancellation returns")
            if case let .sendPrompt(text, _, _, turnId, _)? = submittedCommands.last {
                XCTAssertEqual(text.codeUnits, Array("B prompt".utf16))
                XCTAssertEqual(turnId, 2)
            } else {
                XCTFail("expected B sendPrompt after cancellation completion")
            }
            XCTAssertEqual(source.model.messages.last?.text, "B prompt")
            XCTAssertTrue(source.model.streaming)
        }

        func testCancellingTurnKeepsRowsLiveUntilTerminalThenClosesThem() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 8, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 8))
            source.applyForTesting(.toolUseStarted(
                id: "search-1",
                tool: "WebSearch",
                inputJson: #"{"query":"Wuhan weather today"}"#,
                header: currentToolHeader()
            ))
            source.applyForTesting(.toolUseStarted(
                id: "shell-1",
                tool: "Bash",
                inputJson: #"{"command":"sleep 30"}"#,
                header: currentToolHeader()
            ))

            source.cancelForTesting()
            source.applyForTesting(.toolHeartbeat(id: "search-1", tool: "WebSearch", elapsedMs: 3_000))

            guard case let .run(stoppingRun)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected a run render item")
            }
            XCTAssertEqual(stoppingRun.status, .running)
            XCTAssertEqual(stoppingRun.tools.map(\.status), [.running, .running])
            XCTAssertEqual(stoppingRun.tools.first?.elapsedMs, 3_000)
            XCTAssertEqual(stoppingRun.shellCards.first?.status, .running)

            source.applyForTesting(.turnEnded(outcome: .cancelled, stopReason: "cancelled", cost: zeroCost))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected the settled run")
            }
            XCTAssertEqual(run.status, .cancelled)
            XCTAssertEqual(run.tools.map(\.status), [.cancelled, .cancelled])
            XCTAssertEqual(run.shellCards.first?.status, .cancelled)
            XCTAssertFalse(run.tools.contains(where: { $0.status == .running }))
            XCTAssertFalse(run.shellCards.contains(where: { $0.status == .running }))
        }

        func testCancellationFailureRestoresRetryableStopState() async {
            enum CancelFailure: Error { case rejected }

            let source = makeSource()
            var cancelAttempts = 0
            source.setCommandSubmitterForTesting { command in
                if case .cancel = command {
                    await MainActor.run { cancelAttempts += 1 }
                    throw CancelFailure.rejected
                }
            }
            source.beginTurnForTesting(turnId: 44, sessionId: "session-a")

            source.cancel()
            await flushTasks(8)

            XCTAssertFalse(source.model.isCancelling)
            XCTAssertTrue(source.model.streaming, "failed delivery must preserve the original turn owner")
            XCTAssertEqual(source.model.error?.kind, .host)
            XCTAssertEqual(cancelAttempts, 1)

            source.cancel()
            await flushTasks(8)
            XCTAssertEqual(cancelAttempts, 2, "Stop must become retryable after a Cancel submission failure")
        }

        func testCancellationFailureKeepsQueuedPermission() async {
            enum CancelFailure: Error { case rejected }

            let source = makeSource()
            let permission = PendingPermission(request: PermissionRequest(
                requestId: 91,
                kind: .toolUseConfirm(
                    toolName: "Bash",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: nil,
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            source.setCommandSubmitterForTesting { command in
                if case .cancel = command { throw CancelFailure.rejected }
            }
            source.beginTurnForTesting(turnId: 46, sessionId: "session-a")
            source.model.pendingPermissions = [permission]

            source.cancel()
            await flushTasks(8)

            XCTAssertFalse(source.model.isCancelling)
            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.pendingPermissions, [permission])
        }

        func testCancellationFailureDoesNotRestoreResolvedPermission() async {
            enum CancelFailure: Error { case rejected }

            let source = makeSource()
            let permission = PendingPermission(request: PermissionRequest(
                requestId: 97,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "design", color: "design", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            var releaseCancellation: CheckedContinuation<Void, Never>?
            source.setCommandSubmitterForTesting { command in
                guard case .cancel = command else { return }
                await withCheckedContinuation { continuation in
                    releaseCancellation = continuation
                }
                throw CancelFailure.rejected
            }
            source.beginTurnForTesting(turnId: 50, sessionId: "session-a")
            source.model.pendingPermissions = [permission]

            source.cancel()
            await flushTasks()
            source.model.pendingPermissions = []
            releaseCancellation?.resume()
            releaseCancellation = nil
            await flushTasks(8)

            XCTAssertTrue(source.model.pendingPermissions.isEmpty)
        }

        func testCancelForTestingKeepsBackgroundPermissionQueued() {
            let source = makeSource()
            let permission = PendingPermission(request: PermissionRequest(
                requestId: 94,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"ls -la"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "review", color: "review", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            source.beginTurnForTesting(turnId: 48, sessionId: "session-a")
            source.model.pendingPermissions = [permission]

            source.cancelForTesting()

            XCTAssertTrue(source.model.isCancelling)
            XCTAssertEqual(source.model.statusLine, String(localized: "chat_stopping"))
            XCTAssertEqual(source.model.pendingPermissions, [permission])
        }

        func testResumeSessionKeepsVisibleTranscriptAndBackgroundPermissionUntilReplay() async {
            let permission = PendingPermission(request: PermissionRequest(
                requestId: 95,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "design", color: "design", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            ))

            let resumedSource = makeSource()
            var resumedCommands: [ClientCommand] = []
            resumedSource.setCommandSubmitterForTesting { command in
                await MainActor.run { resumedCommands.append(command) }
            }
            enableResume(resumedSource, ids: ["session-b"]) { command in await MainActor.run { resumedCommands.append(command) } }
            let resumedMessage = Message(role: .user, text: "keep transcript behavior")
            resumedSource.model.messages = [resumedMessage]
            resumedSource.model.items = [.message(resumedMessage)]
            resumedSource.model.pendingPermissions = [permission]

            resumedSource.resumeSession("session-b")
            await waitForSubmittedCommands(1, commands: resumedCommands)

            XCTAssertEqual(resumedSource.model.messages, [resumedMessage])
            XCTAssertEqual(resumedSource.model.items, [.message(resumedMessage)])
            XCTAssertEqual(resumedSource.model.pendingPermissions, [permission])
            XCTAssertFalse(resumedSource.model.isNew)
            resumedSource.applyForTesting(.sessionResumed(sessionId: "session-b", mode: .code, messages: []))
            XCTAssertTrue(resumedSource.model.messages.isEmpty)
            XCTAssertTrue(resumedSource.model.items.isEmpty)
            XCTAssertEqual(resumedSource.model.pendingPermissions, [permission])
            XCTAssertEqual(resumedSource.model.activeSessionId, "session-b")
        }

        func testVisibleActiveSessionResumeIsNoOpAcrossLifecycleReentry() async {
            let source = makeSource()
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { commands.append(command) }
            }
            let visibleMessage = Message(role: .ai, text: "still visible")
            source.model.activeSessionId = "session-a"
            source.model.messages = [visibleMessage]
            source.model.items = [.message(visibleMessage)]

            source.resumeSession("session-a")
            await flushTasks(8)

            XCTAssertTrue(commands.isEmpty)
            XCTAssertFalse(source.model.sessionTransitionPending)
            XCTAssertEqual(source.model.messages, [visibleMessage])
            XCTAssertEqual(source.model.items, [.message(visibleMessage)])
        }

        func testDurableTurnAttachCursorStaysInMemoryWithinOneSource() async throws {
            let sandboxRoot = try makeSandboxRoot()
            let source = makeSource(appSandboxRoot: sandboxRoot)

            try await source.beginDurableTurnForTesting(turnId: 700, sessionId: "session-a")
            source.recordDurableSequenceForTesting(turnId: 700, sequence: 9)

            let cursor = try await source.durableAttachCursorForTesting()
            XCTAssertEqual(cursor, 9)
        }

        func testDurableTurnColdAttachResetsPersistedCursorToReplayFromRetainedEvents() async throws {
            let sandboxRoot = try makeSandboxRoot()
            let source = makeSource(appSandboxRoot: sandboxRoot)

            try await source.beginDurableTurnForTesting(turnId: 701, sessionId: "session-a")
            source.recordDurableSequenceForTesting(turnId: 701, sequence: 11)

            let resumedSource = makeSource(appSandboxRoot: sandboxRoot, initialSessionID: "session-a")
            let cursor = try await resumedSource.durableAttachCursorForTesting()
            XCTAssertEqual(
                cursor,
                0,
                "a fresh source must not trust a cursor whose UI projection was never durably persisted"
            )
        }

        func testColdRestoreKeepsAuthoritativeTerminalTranscriptWhenRetainedEventsReplay() async throws {
            let sandboxRoot = try makeSandboxRoot()
            let firstSource = makeSource(appSandboxRoot: sandboxRoot)
            try await firstSource.beginDurableTurnForTesting(turnId: 702, sessionId: "session-a")
            let userUUID = UUID(), assistantUUID = UUID(), resultUUID = UUID()

            let source = makeSource(appSandboxRoot: sandboxRoot)
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                submitted.append(command)
                switch command {
                case .attachTurn:
                    // A terminal checkpoint is delivered before its retained
                    // envelopes. The transcript from SessionResumed is the
                    // authoritative rendering in this crash window.
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "session-a",
                        turnId: 702,
                        state: .completed,
                        firstSequence: 1,
                        lastSequence: 3,
                        safeToResume: false,
                        reason: nil
                    )))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "session-a",
                        turnId: 702,
                        sequence: 1,
                        eventJson: #"{"type":"text_delta","text":"terminal answer"}"#
                    ))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "session-a",
                        turnId: 702,
                        sequence: 2,
                        eventJson: #"{"type":"tool_use_started","id":"tool-702","tool":"Read","input_json":"{}","header":{"verb":"read","label":"Read","title":"Read"}}"#
                    ))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "session-a",
                        turnId: 702,
                        sequence: 3,
                        eventJson: #"{"type":"tool_use_result","id":"tool-702","tool":"Read","result_json":"{}","is_error":false,"display":{"headline":"Retained display","body":"retained body","body_lines":1,"diff":{"file_path":"/tmp/a.rs","language":"rust","gutter_width":1,"additions":1,"removals":0,"truncated_rows":0,"rows":[{"kind":"add","line_no":1,"hunk":0,"word_diffed":false,"segments":[{"text":"🚀 source","class":"plain","bold":false,"italic":false,"underline":false,"emph":false}]}]}}}"#
                    ))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "session-a",
                        turnId: 702,
                        sequence: 4,
                        eventJson: #"{"type":"tool_use_started","id":"incomplete-tool","tool":"Read","input_json":"{}"}"#
                    ))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "session-a",
                        turnId: 702,
                        sequence: 5,
                        eventJson: #"{"type":"tool_use_result","id":"incomplete-tool","tool":"Read","result_json":"{}","is_error":false}"#
                    ))
                case .resumeTurn:
                    break
                default:
                    break
                }
            }

            source.expectSessionResumeForTesting("session-a")
            source.applyForTesting(.sessionResumed(
                sessionId: "session-a",
                mode: .code,
                messages: [
                    MessageDto(transcriptUuid: userUUID.uuidString, role: "user", blocks: [.text(text: "run".clientTextDto)]),
                    MessageDto(transcriptUuid: assistantUUID.uuidString, role: "assistant", blocks: [
                        .text(text: "terminal answer".clientTextDto),
                        .toolUse(id: "tool-702", tool: "Read", inputJson: "{}", header: currentToolHeader()),
                    ]),
                    MessageDto(transcriptUuid: resultUUID.uuidString, role: "user", blocks: [
                        .toolResult(
                            id: "tool-702",
                            tool: "Read",
                            resultJson: #"{"result":"ok"}"#,
                            isError: false,
                            display: currentToolDisplay(headline: "Snapshot display", body: "snapshot body")
                        ),
                    ]),
                ]
            ))
            let snapshotMessageIDs = source.model.messages.map(\.id)
            await source.waitForDurableRecoveryForTesting()

            XCTAssertEqual(submitted.compactMap { command -> String? in
                switch command {
                case .attachTurn: return "attach"
                case .resumeTurn: return "resume"
                default: return nil
                }
            }, ["attach"], "a terminal Attach retires ownership without resuming the settled turn")
            XCTAssertEqual(source.model.messages.map(\.text), ["run", "terminal answer"])
            XCTAssertEqual(source.model.messages.map(\.id), snapshotMessageIDs)
            XCTAssertEqual(source.model.messages.map(\.transcriptUUID), [userUUID, assistantUUID])
            XCTAssertEqual(source.model.transcriptUUIDToolIDs, [assistantUUID: "tool-702", resultUUID: "tool-702"])
            XCTAssertEqual(
                source.model.items.filter {
                    if case .run = $0 { return true }
                    return false
                }.count,
                1,
                "retained terminal tool events must not duplicate the restored run"
            )
            XCTAssertFalse(source.model.streaming)
            guard case let .run(restoredRun)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else { return XCTFail("expected the restored run") }
            XCTAssertEqual(
                restoredRun.tools.count,
                1,
                "retained events without current header/display carriers are ignored"
            )
            XCTAssertEqual(restoredRun.tools.first?.header?.title, "Read")
            XCTAssertEqual(restoredRun.tools.first?.display?.headline, "Snapshot display")
            XCTAssertEqual(restoredRun.tools.first?.display?.body, "snapshot body")
            XCTAssertNil(restoredRun.tools.first?.display?.diff,
                "terminal replay must not overwrite the authoritative snapshot display")
            XCTAssertNil(source.model.activeTurnToken)
            XCTAssertFalse(source.model.hasInactiveDurableRecovery)
            XCTAssertFalse(source.model.hasUnresolvedTurnRecovery)
            await source.waitForDurableCleanupForTesting()
            let retiredCursor = try await source.durableAttachCursorForTesting()
            XCTAssertNil(retiredCursor, "terminal proof retires the checkpoint after replay drains")
        }

        func testColdTerminalAttachWithoutRetainedEventsRetiresEveryTerminalState() async throws {
            for (index, state) in [TurnRecoveryStateDto.completed, .failed, .cancelled].enumerated() {
                let sandboxRoot = try makeSandboxRoot(), turnID = UInt64(704 + index)
                let firstSource = makeSource(appSandboxRoot: sandboxRoot)
                try await firstSource.beginDurableTurnForTesting(turnId: turnID, sessionId: "session-a")
                let source = makeSource(appSandboxRoot: sandboxRoot)
                let userUUID = UUID(), assistantUUID = UUID()
                var recoveryCommands: [String] = []
                source.setCommandSubmitterForTesting { command in
                    switch command {
                    case let .attachTurn(id, sequence):
                        recoveryCommands.append("attach")
                        XCTAssertEqual(id, turnID)
                        XCTAssertEqual(sequence, 0)
                        source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                            sessionId: "session-a", turnId: turnID, state: state,
                            firstSequence: 0, lastSequence: 0, safeToResume: false, reason: nil
                        )))
                        // Empty retained history still has this authoritative
                        // terminal proof; no replay envelope is needed to clear.
                    case .resumeTurn:
                        recoveryCommands.append("resume")
                        XCTFail("terminal \(state) must not submit ResumeTurn")
                    default: break
                    }
                }
                source.expectSessionResumeForTesting("session-a")
                source.applyForTesting(.sessionResumed(sessionId: "session-a", mode: .code, messages: [
                    MessageDto(transcriptUuid: userUUID.uuidString, role: "user", blocks: [.text(text: "run".clientTextDto)]),
                    MessageDto(transcriptUuid: assistantUUID.uuidString, role: "assistant", blocks: [.text(text: "authoritative answer".clientTextDto)]),
                ]))
                let snapshotMessageIDs = source.model.messages.map(\.id)
                await source.waitForDurableRecoveryForTesting()
                await source.waitForDurableCleanupForTesting()
                XCTAssertEqual(recoveryCommands, ["attach"])
                XCTAssertEqual(source.model.messages.map(\.text), ["run", "authoritative answer"])
                XCTAssertEqual(source.model.messages.map(\.id), snapshotMessageIDs)
                XCTAssertEqual(source.model.messages.map(\.transcriptUUID), [userUUID, assistantUUID])
                XCTAssertFalse(source.model.streaming)
                XCTAssertNil(source.model.activeTurnToken)
                XCTAssertFalse(source.model.hasInactiveDurableRecovery)
                XCTAssertFalse(source.model.hasUnresolvedTurnRecovery)
                let retiredCursor = try await source.durableAttachCursorForTesting()
                XCTAssertNil(retiredCursor)
            }
        }

        func testColdSafeNonterminalAttachReplaysThenResumesWithoutDuplicatingLiveEnvelope() async throws {
            for (index, state) in [TurnRecoveryStateDto.running, .pausedRecoverable].enumerated() {
                let sandboxRoot = try makeSandboxRoot(), turnID = UInt64(707 + index)
                let firstSource = makeSource(appSandboxRoot: sandboxRoot)
                try await firstSource.beginDurableTurnForTesting(turnId: turnID, sessionId: "session-a")
                let source = makeSource(appSandboxRoot: sandboxRoot)
                let userUUID = UUID()
                var recoveryCommands: [String] = []
                var speechUpdates: [ConversationTurnSpeechUpdate] = []
                let speech = source.model.turnSpeechUpdates.sink { speechUpdates.append($0) }
                source.setTurnAdmissionQueryForTesting { sessionID, ids in
                    XCTAssertEqual(sessionID, "session-a")
                    return ids.map { id in MobileTurnAdmissionDto(
                        turnId: id, admitted: true, queued: false, settled: false, executorActive: false,
                        recovery: TurnRecoverySnapshotDto(sessionId: sessionID, turnId: id, state: state,
                            firstSequence: 1, lastSequence: 2, safeToResume: true, reason: nil))
                    }
                }
                source.setCommandSubmitterForTesting { command in
                    switch command {
                    case let .attachTurn(id, sequence):
                        recoveryCommands.append("attach")
                        XCTAssertEqual(id, turnID)
                        XCTAssertEqual(sequence, 0)
                        source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                            sessionId: "session-a", turnId: id, state: state,
                            firstSequence: 1, lastSequence: 2, safeToResume: true, reason: nil
                        )))
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: id,
                            sequence: 1, eventJson: #"{"type":"text_delta","text":"retained \ud83d"}"#))
                        let prefixRowID = source.model.messages.last?.id
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: id,
                            sequence: 2, eventJson: #"{"type":"text_delta","text":"\ude00 prefix"}"#))
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: id,
                            sequence: 2, eventJson: #"{"type":"text_delta","text":"duplicate prefix"}"#))
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: id,
                            sequence: 1, eventJson: #"{"type":"text_delta","text":"older prefix"}"#))
                        source.applyForTesting(.turnEventReplay(sessionId: "old-session", turnId: id,
                            sequence: 99, eventJson: #"{"type":"text_delta","text":"old session"}"#))
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: id + 1000,
                            sequence: 99, eventJson: #"{"type":"text_delta","text":"old turn"}"#))
                        XCTAssertEqual(source.model.messages.last?.id, prefixRowID)
                    case let .resumeTurn(id):
                        recoveryCommands.append("resume")
                        XCTAssertEqual(id, turnID)
                        XCTAssertFalse(source.model.streaming, "Attach's Running snapshot alone is not live proof")
                        XCTAssertTrue(source.model.hasInactiveDurableRecovery)
                        XCTAssertFalse(source.model.requiresBackgroundExecution, "restored text must not acquire a live execution lease")
                        XCTAssertTrue(speechUpdates.isEmpty, "retained history must not be spoken as live output")
                        XCTAssertEqual(source.model.messages.map(\.text), ["run", "retained 😀 prefix"])
                        let replayCursor = try await source.durableAttachCursorForTesting()
                        XCTAssertEqual(replayCursor, 2, "retained replay must finish before Resume")
                        source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                            sessionId: "session-a", turnId: id, state: .running,
                            firstSequence: 1, lastSequence: 2, safeToResume: true, reason: nil
                        )))
                        source.applyForTesting(.turnStarted(turnId: id))
                        source.applyForTesting(.textDelta(text: "live suffix".clientTextDto))
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: id,
                            sequence: 3, eventJson: #"{"type":"text_delta","text":"live suffix"}"#))
                    default: break
                    }
                }
                source.expectSessionResumeForTesting("session-a")
                source.applyForTesting(.sessionResumed(sessionId: "session-a", mode: .code, messages: [
                    MessageDto(transcriptUuid: userUUID.uuidString, role: "user", blocks: [.text(text: "run".clientTextDto)]),
                ]))
                await source.waitForDurableRecoveryForTesting()
                XCTAssertEqual(recoveryCommands, ["attach", "resume"])
                XCTAssertEqual(source.model.messages.map(\.text), ["run", "retained 😀 prefix", "live suffix"])
                XCTAssertEqual(source.model.messages.first?.transcriptUUID, userUUID)
                XCTAssertTrue(source.model.streaming)
                XCTAssertTrue(source.model.requiresBackgroundExecution)
                XCTAssertEqual(source.model.activeTurnToken?.clientTurnId, turnID)
                XCTAssertFalse(source.model.hasInactiveDurableRecovery)
                XCTAssertFalse(source.model.hasUnresolvedTurnRecovery)
                let liveCursor = try await source.durableAttachCursorForTesting()
                XCTAssertEqual(liveCursor, 3)
                XCTAssertEqual(speechUpdates.map(\.delta), ["live suffix"])
                withExtendedLifetime(speech) {}
            }
        }

        func testColdToolOnlyRetainedReplayDoesNotAcquireLeaseBeforeResume() async throws {
            for (index, tool) in ["Read", "Shell", "Agent"].enumerated() {
                let sandboxRoot = try makeSandboxRoot(), turnID = UInt64(710 + index)
                let firstSource = makeSource(appSandboxRoot: sandboxRoot)
                try await firstSource.beginDurableTurnForTesting(turnId: turnID, sessionId: "session-a")
                let source = makeSource(appSandboxRoot: sandboxRoot)
                let retained = String(decoding: try JSONSerialization.data(withJSONObject: [
                    "type": "tool_use_started", "id": "retained-tool", "tool": tool,
                    "input_json": tool == "Shell" ? #"{"command":"pwd"}"# : "{}",
                    "header": tool == "Agent"
                        ? ["verb": "task", "icon": "agent", "label": tool, "title": tool]
                        : ["verb": "read", "label": tool, "title": tool],
                ]), as: UTF8.self)
                source.setCommandSubmitterForTesting { command in
                    switch command {
                    case .attachTurn:
                        source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                            sessionId: "session-a", turnId: turnID, state: .pausedRecoverable,
                            firstSequence: 1, lastSequence: 6, safeToResume: true, reason: nil
                        )))
                        for (index, empty) in [
                            #"{"type":"unknown"}"#,
                            #"{"type":"tool_use_started","id":"missing-carrier"}"#,
                            #"{"type":"tool_use_started","id":"invalid-icon","tool":"Agent","input_json":"{}","header":{"verb":"task","icon":"unsupported","label":"Agent","title":"Agent"}}"#,
                            #"{"type":"thinking_delta","thinking":""}"#,
                            #"{"type":"system_notice","message":""}"#,
                        ].enumerated() {
                            source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: turnID,
                                sequence: UInt64(index + 1), eventJson: empty))
                        }
                        XCTAssertTrue(source.model.items.isEmpty, "unknown, malformed and empty replay must not create a run")
                        source.applyForTesting(.turnEventReplay(sessionId: "session-a", turnId: turnID,
                            sequence: 6, eventJson: retained))
                        XCTAssertFalse(source.model.streaming)
                        XCTAssertTrue(source.model.hasInactiveDurableRecovery)
                        XCTAssertFalse(source.model.requiresBackgroundExecution,
                            "inactive \(tool)-only replay must not acquire an execution lease before Resume")
                        let restored = source.model.items.compactMap { item -> ConversationExecutionRun? in
                            if case let .run(run) = item { return run }; return nil
                        }.first
                        XCTAssertEqual(restored?.status, .restored)
                        if tool == "Agent" {
                            XCTAssertEqual(restored?.tools.first?.tool, "Agent")
                            XCTAssertEqual(restored?.tools.first?.header?.verb, .task)
                            XCTAssertEqual(restored?.tools.first?.header?.icon, .agent)
                        }
                        source.model.backgroundTasks = [BackgroundTaskSnapshot(
                            id: "independent-task", descriptionText: "Independent work", status: .running)]
                        XCTAssertTrue(source.model.requiresBackgroundExecution)
                        source.model.backgroundTasks.removeAll()
                        source.model.compactionStatus = .queued
                        XCTAssertTrue(source.model.requiresBackgroundExecution)
                        source.model.compactionStatus = nil
                        source.model.items.append(.run(ConversationExecutionRun(
                            id: "independent-run", sessionId: "session-a", turnId: nil, status: .running)))
                        XCTAssertTrue(source.model.requiresBackgroundExecution)
                        source.model.items.removeLast()
                        source.model.items.append(.run(ConversationExecutionRun(
                            id: "independent-workers", sessionId: "session-a", turnId: nil,
                            status: .restored, activeWorkers: 1)))
                        XCTAssertTrue(source.model.requiresBackgroundExecution)
                        source.model.items.removeLast()
                        XCTAssertFalse(source.model.requiresBackgroundExecution)
                    case .resumeTurn:
                        source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                            sessionId: "session-a", turnId: turnID, state: .running,
                            firstSequence: 1, lastSequence: 6, safeToResume: true, reason: nil
                        )))
                        source.applyForTesting(.turnStarted(turnId: turnID))
                    default: break
                    }
                }
                source.expectSessionResumeForTesting("session-a")
                source.applyForTesting(.sessionResumed(sessionId: "session-a", mode: .code, messages: []))
                await source.waitForDurableRecoveryForTesting()
                XCTAssertTrue(source.model.streaming)
                XCTAssertTrue(source.model.requiresBackgroundExecution, "a real Running owner still requires its live lease")
                XCTAssertEqual(source.model.activeTurnToken?.clientTurnId, turnID)
                let run = try XCTUnwrap(source.model.items.compactMap { item -> ConversationExecutionRun? in
                    if case let .run(run) = item { return run }; return nil
                }.first)
                XCTAssertEqual(run.tools.count, 1)
                XCTAssertEqual(run.shellCards.count, tool == "Shell" ? 1 : 0)
                XCTAssertTrue(source.model.messages.isEmpty, "the fixture contains only a retained tool event")
            }
        }

        func testEmptyUnconfirmedActiveSessionStillRequestsProcessRestoreReplay() async {
            let source = makeSource()
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { commands.append(command) }
            }
            enableResume(source, ids: ["session-a"]) { command in await MainActor.run { commands.append(command) } }
            source.model.activeSessionId = "session-a"
            source.model.isNew = true

            source.resumeSession("session-a")
            await waitForSubmittedCommands(1, commands: commands)

            XCTAssertEqual(commands.count, 1)
            guard let command = commands.first else { return }
            guard case let .resumeSession(sessionId, cwd, _) = command else {
                return XCTFail("process restoration must still request transcript replay")
            }
            XCTAssertEqual(sessionId, "session-a")
            XCTAssertNil(cwd)
            XCTAssertTrue(source.model.sessionTransitionPending)
        }

        func testPausedTaskDoesNotHoldBackgroundExecutionLease() {
            let source = makeSource()
            source.model.backgroundTasks = [BackgroundTaskSnapshot(
                id: "job-paused",
                descriptionText: "Paused task",
                status: .paused
            )]

            XCTAssertFalse(source.model.requiresBackgroundExecution)

            source.model.backgroundTasks[0].status = .pending
            XCTAssertTrue(source.model.requiresBackgroundExecution)
            source.model.backgroundTasks[0].status = .running
            XCTAssertTrue(source.model.requiresBackgroundExecution)
        }

        func testPermissionPresentationRequiresForegroundAttachedPresenter() {
            XCTAssertFalse(PermissionPromptPresentationPolicy.canPresent(
                sceneActivationState: .background,
                presenterIsAttached: true
            ))
            XCTAssertFalse(PermissionPromptPresentationPolicy.canPresent(
                sceneActivationState: .foregroundActive,
                presenterIsAttached: false
            ))
            XCTAssertTrue(PermissionPromptPresentationPolicy.canPresent(
                sceneActivationState: .foregroundActive,
                presenterIsAttached: true
            ))
        }

        func testBackgroundWorkerPermissionSurfacesAfterMainTurnEnds() async {
            let source = makeSource()
            let request = PermissionRequest(
                requestId: 92,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"ls -la"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "design", color: "design", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            )

            let listener = EngineListener(source: source)
            await EnginePermissionSink(listener: listener).onRequest(request: request)
            await listener.waitUntilIdle()

            XCTAssertFalse(source.model.streaming)
            XCTAssertEqual(source.model.pendingPermissions, [PendingPermission(request: request)])
        }

        func testAuthoritativePermissionResolutionRemovesOnlyMatchingPrompt() {
            let source = makeSource()
            let first = PendingPermission(request: PermissionRequest(
                requestId: 201,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: nil,
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            let second = PendingPermission(request: PermissionRequest(
                requestId: 202,
                kind: .toolUseConfirm(
                    toolName: "Write",
                    toolInputJson: #"{"path":"notes.md"}"#,
                    defaultAllow: false
                ),
                worker: nil,
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            source.model.pendingPermissions = [first, second]

            source.applyForTesting(.permissionRequestResolved(
                requestId: first.requestId,
                resolution: .expired
            ))

            XCTAssertEqual(source.model.pendingPermissions, [second])
        }

        func testFailedPermissionResponseRestoresQueuedRequest() async {
            enum SubmitFailure: Error { case rejected }

            let source = makeSource()
            let permission = PendingPermission(request: PermissionRequest(
                requestId: 98,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "design", color: "design", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            source.setCommandSubmitterForTesting { _ in
                throw SubmitFailure.rejected
            }
            source.model.pendingPermissions = [permission]

            source.approvePermission(permission.requestId, .allowOnce)
            XCTAssertTrue(source.model.pendingPermissions.isEmpty)
            await flushTasks(8)

            XCTAssertEqual(source.model.pendingPermissions, [permission])
            XCTAssertEqual(source.model.error?.kind, .host)
        }

        func testAllowAutoPermissionResponseSubmitsApproveCommand() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { submitted.append(command) }
            }

            source.approvePermission(55, .allowAuto)
            await waitForSubmittedCommands(1, commands: submitted)

            guard case let .approvePermission(requestId, response)? = submitted.first else {
                return XCTFail("expected an approve permission command")
            }
            XCTAssertEqual(requestId, 55)
            XCTAssertEqual(response, .allowAuto)
        }

        func testTerminalTurnErrorKeepsBackgroundPermissionQueued() {
            let source = makeSource()
            let permission = PendingPermission(request: PermissionRequest(
                requestId: 96,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"whoami"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "review", color: "review", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            ))
            source.beginTurnForTesting(turnId: 49, sessionId: "session-a")
            source.model.pendingPermissions = [permission]

            source.applyForTesting(.error(kind: .internal, message: "boom".clientTextDto))

            XCTAssertEqual(source.model.pendingPermissions, [permission])
            XCTAssertEqual(source.model.error?.kind, .internal)
        }

        func testPermissionPromptPresentsAboveCurrentModal() async throws {
            guard let scene = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive })
            else {
                throw XCTSkip("No foreground window scene")
            }

            let previousKeyWindow = scene.windows.first(where: \.isKeyWindow)
            let source = makeSource()
            let host = UIHostingController(rootView: EnginePermissionPromptHost(
                model: source.model,
                onApprove: { _, _ in },
                onDeny: { _ in }
            ))
            let window = UIWindow(windowScene: scene)
            window.rootViewController = host
            window.makeKeyAndVisible()
            let animationsWereEnabled = UIView.areAnimationsEnabled
            UIView.setAnimationsEnabled(false)
            defer {
                host.dismiss(animated: false)
                window.isHidden = true
                previousKeyWindow?.makeKey()
                UIView.setAnimationsEnabled(animationsWereEnabled)
            }

            let existingModal = UIViewController()
            existingModal.modalPresentationStyle = .fullScreen
            host.present(existingModal, animated: false)

            source.model.pendingPermissions = [PendingPermission(request: PermissionRequest(
                requestId: 93,
                kind: .toolUseConfirm(
                    toolName: "Shell",
                    toolInputJson: #"{"command":"pwd"}"#,
                    defaultAllow: false
                ),
                worker: WorkerInfoDto(name: "design", color: "design", team: nil),
                owner: nil,
                suppressAlwaysAllowRule: false
            ))]

            // `DispatchQueue.main.async` retries need an actual run-loop turn;
            // repeated task yields are not guaranteed to drain GCD while the
            // full test target is running under load.
            for _ in 0..<50 where existingModal.presentedViewController == nil {
                try await Task.sleep(for: .milliseconds(10))
            }

            XCTAssertNotNil(existingModal.presentedViewController)
            XCTAssertEqual(
                existingModal.presentedViewController?.modalPresentationStyle,
                .pageSheet
            )
        }

        func testTerminalBeforeFailedCancellationClearsStoppingStatus() async {
            enum CancelFailure: Error { case rejected }

            let source = makeSource()
            var releaseCancellation: CheckedContinuation<Void, Never>?
            source.setCommandSubmitterForTesting { command in
                guard case .cancel = command else { return }
                await withCheckedContinuation { continuation in
                    releaseCancellation = continuation
                }
                throw CancelFailure.rejected
            }
            source.beginTurnForTesting(turnId: 47, sessionId: "session-a")

            source.cancel()
            await flushTasks()
            source.applyForTesting(.turnEnded(
                outcome: .cancelled,
                stopReason: "cancelled",
                cost: zeroCost
            ))
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "session-a",
                turnId: 47,
                state: .cancelled,
                firstSequence: 0,
                lastSequence: 0,
                safeToResume: false,
                reason: "user_cancelled"
            )))
            releaseCancellation?.resume()
            releaseCancellation = nil
            await flushTasks(8)

            XCTAssertFalse(source.model.isCancelling)
            XCTAssertFalse(source.model.streaming)
            XCTAssertNil(source.model.statusLine)
        }

        func testSessionSwitchCancellationFailureKeepsOriginalTurnRetryable() async {
            enum CancelFailure: Error { case rejected }

            let source = makeSource()
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { commands.append(command) }
                if case .cancel = command { throw CancelFailure.rejected }
            }
            enableResume(source, ids: ["session-b"])
            source.beginTurnForTesting(turnId: 45, sessionId: "session-a")
            source.applyForTesting(.textDelta(text: "still owned".clientTextDto))
            let originalItems = source.model.items

            source.resumeSession("session-b")
            await flushTasks(12)

            XCTAssertFalse(source.model.sessionTransitionPending)
            XCTAssertFalse(source.model.isCancelling)
            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.items, originalItems)
            XCTAssertEqual(commands.count, 1)
            guard let first = commands.first else { return }
            guard case let .cancel(turnId) = first else {
                return XCTFail("a failed cancellation must not submit ResumeSession")
            }
            XCTAssertEqual(turnId, 45)

            source.cancel()
            await flushTasks(8)
            XCTAssertEqual(commands.count, 2, "the same visible turn must expose a retryable Stop")
        }

        func testInterruptionMetadataMarksOnlyInterruptedToolCancelled() {
            XCTAssertTrue(ConversationExecutionParsing.isCancellationResult(
                #"{"error":"interrupted","tool_denial_kind":"interrupted"}"#
            ))
            XCTAssertFalse(ConversationExecutionParsing.isCancellationResult(
                #"{"error":"network unavailable"}"#
            ))
        }

        func testResumeSerializesCancelBeforeSessionTransition() async {
            let source = makeSource()
            var submittedCommands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { submittedCommands.append(command) }
                if case let .cancel(turnId?) = command {
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "session-a",
                        turnId: turnId,
                        state: .cancelled,
                        firstSequence: 0,
                        lastSequence: 0,
                        safeToResume: false,
                        reason: "user_cancelled"
                    )))
                }
            }
            enableResume(source, ids: ["session-b"]) { command in await MainActor.run { submittedCommands.append(command) } }
            source.beginTurnForTesting(turnId: 17, sessionId: "session-a")

            source.resumeSession("session-b")
            await waitForSubmittedCommands(2, commands: submittedCommands)

            XCTAssertEqual(submittedCommands.count, 2)
            guard submittedCommands.count == 2 else { return }
            if case let .cancel(turnId) = submittedCommands[0] {
                XCTAssertEqual(turnId, 17)
            } else {
                XCTFail("the old turn must be cancelled first")
            }
            if case let .resumeSession(sessionId, cwd, _) = submittedCommands[1] {
                XCTAssertEqual(sessionId, "session-b")
                XCTAssertNil(cwd)
            } else {
                XCTFail("resume must follow the awaited cancel")
            }
        }

        func testRapidResumeSubmitsOnlyLatestSessionAfterSharedCancellation() async {
            let source = makeSource()
            var submittedCommands: [ClientCommand] = []
            var releaseCancellation: CheckedContinuation<Void, Never>?
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { submittedCommands.append(command) }
                if case .cancel = command {
                    await withCheckedContinuation { continuation in
                        releaseCancellation = continuation
                    }
                    if case let .cancel(turnId?) = command {
                        source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                            sessionId: "session-a",
                            turnId: turnId,
                            state: .cancelled,
                            firstSequence: 0,
                            lastSequence: 0,
                            safeToResume: false,
                            reason: "user_cancelled"
                        )))
                    }
                }
            }
            enableResume(source, ids: ["session-b", "session-c"]) { command in await MainActor.run { submittedCommands.append(command) } }
            source.beginTurnForTesting(turnId: 18, sessionId: "session-a")

            source.resumeSession("session-b")
            // Recording the command precedes installing its cancellation continuation.
            let deadline = ContinuousClock.now + .seconds(2)
            while releaseCancellation == nil && ContinuousClock.now < deadline {
                try? await Task.sleep(for: .milliseconds(5))
            }
            XCTAssertNotNil(releaseCancellation)
            source.resumeSession("session-c")
            await flushTasks()
            releaseCancellation?.resume()
            releaseCancellation = nil
            await waitForSubmittedCommands(2, commands: submittedCommands)
            await flushTasks(8)

            XCTAssertEqual(submittedCommands.count, 2)
            guard submittedCommands.count == 2 else { return }
            if case let .cancel(turnId) = submittedCommands[0] {
                XCTAssertEqual(turnId, 18)
            } else {
                XCTFail("the shared cancellation must be submitted first")
            }
            if case let .resumeSession(sessionId, cwd, _) = submittedCommands[1] {
                XCTAssertEqual(sessionId, "session-c")
                XCTAssertNil(cwd)
            } else {
                XCTFail("only the latest resume target may be submitted")
            }
        }

        func testSessionSwitchSharesStopWhileWaitingForTerminalReceipt() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { submitted.append(command) }
            }
            enableResume(source, ids: ["session-b", "session-c"]) { command in
                await MainActor.run { submitted.append(command) }
            }
            source.beginTurnForTesting(turnId: 19, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 19))
            source.cancel()
            await waitForSubmittedCommands(1, commands: submitted)
            source.resumeSession("session-b")
            source.resumeSession("session-c")
            await flushTasks(8)
            XCTAssertEqual(submitted.count, 1)
            XCTAssertTrue(source.model.isCancelling)
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "session-a", turnId: 19, state: .cancelled,
                firstSequence: 0, lastSequence: 0, safeToResume: false, reason: "user_cancelled"
            )))
            await waitForSubmittedCommands(2, commands: submitted)
            XCTAssertEqual(submitted.count, 2)
            guard case .cancel(19)? = submitted.first,
                  case .resumeSession("session-c", _, _)? = submitted.last else {
                return XCTFail("Expected a single cancellation followed by the latest requested session")
            }
            XCTAssertFalse(source.model.isCancelling)
        }

        func testNewSessionSerializesCancelBeforeSessionTransition() async {
            let source = makeSource()
            var submittedCommands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                await MainActor.run { submittedCommands.append(command) }
                if case let .cancel(turnId?) = command {
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "session-a",
                        turnId: turnId,
                        state: .cancelled,
                        firstSequence: 0,
                        lastSequence: 0,
                        safeToResume: false,
                        reason: "user_cancelled"
                    )))
                }
            }
            source.beginTurnForTesting(turnId: 23, sessionId: "session-a")

            source.startNewConversation()
            await waitForSubmittedCommands(2, commands: submittedCommands)

            XCTAssertEqual(submittedCommands.count, 2)
            guard submittedCommands.count == 2 else { return }
            if case let .cancel(turnId) = submittedCommands[0] {
                XCTAssertEqual(turnId, 23)
            } else {
                XCTFail("the old turn must be cancelled first")
            }
            if case let .newSession(cwd, model, _) = submittedCommands[1] {
                XCTAssertEqual(cwd, LXISHGuestPaths.conversationWorkspace(for: .code))
                XCTAssertNil(model)
            } else {
                XCTFail("newSession must follow the awaited cancel")
            }
        }

        // MARK: - Engine-derived tool presentation
        //
        // The engine derives the header / result block ONCE and ships them on
        // additive wire fields. These assert the reducer CARRIES them instead of
        // re-deriving anything from `input_json` / `result_json`.

        private func sampleHeader() -> ToolHeaderDto {
            ToolHeaderDto(
                verb: .update,
                icon: .edit,
                label: "Update",
                primary: "src/host.rs",
                qualifier: " (3 edits)",
                count: nil,
                subLine: nil,
                title: "Update(src/host.rs) (3 edits)"
            )
        }

        private func sampleDiff() -> StructuredDiffDto {
            StructuredDiffDto(
                filePath: "src/host.rs",
                language: "rust",
                gutterWidth: 3,
                additions: 1,
                removals: 1,
                truncatedRows: 2,
                rows: [
                    DiffRowDto(
                        kind: .remove, lineNo: 41, hunk: 0, wordDiffed: true,
                        segments: [
                            CodeSegmentDto(text: "let ", class: .keyword, rgb: nil,
                                           bold: false, italic: false, underline: false, emph: false),
                            CodeSegmentDto(text: "old", class: .variable, rgb: 0x00FF_0000,
                                           bold: false, italic: false, underline: false, emph: true),
                        ]
                    ),
                    DiffRowDto(
                        kind: .add, lineNo: 41, hunk: 1, wordDiffed: false,
                        segments: [
                            CodeSegmentDto(text: "let new", class: .plain, rgb: nil,
                                           bold: true, italic: false, underline: false, emph: false),
                        ]
                    ),
                ]
            )
        }

        func testToolUseStartedCarriesTheEngineDerivedHeader() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 60, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 60))

            source.applyForTesting(.toolUseStarted(
                id: "edit-1",
                tool: "MultiEdit",
                inputJson: #"{"file_path":"src/host.rs"}"#,
                header: sampleHeader()
            ))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected a run render item")
            }
            guard let header = run.tools.first?.header else {
                return XCTFail("the derived header must survive onto the trace")
            }
            XCTAssertEqual(header.verb, .update)
            XCTAssertEqual(header.primary, "src/host.rs")
            XCTAssertEqual(header.qualifier, " (3 edits)")
            XCTAssertEqual(header.title, "Update(src/host.rs) (3 edits)")
            XCTAssertEqual(header.icon, .some(.edit))
            // The verb is what a localizing client renders — never the English
            // `label` that rides along for non-localizing surfaces.
            XCTAssertEqual(
                ToolDisplayText.verbLabel(header),
                String(localized: "chat_tool_verb_update"))
        }

        func testToolUseResultCarriesTheEngineDerivedDisplay() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 61, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 61))
            source.applyForTesting(.toolUseStarted(
                id: "edit-1", tool: "Edit",
                inputJson: #"{"file_path":"src/host.rs"}"#, header: sampleHeader()))
            source.applyForTesting(.toolUseResult(
                id: "edit-1",
                tool: "Edit",
                resultJson: #"{"result":"ok"}"#,
                isError: false,
                display: ToolResultDisplayDto(
                    headline: "Added 18 lines, removed 4 lines",
                    headlineKind: .addedRemoved,
                    headlineArgs: [18, 4],
                    diff: sampleDiff(),
                    body: "line a\nline b",
                    bodyLines: 42,
                    bodyTruncated: true,
                    collapsed: true
                )
            ))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected a run render item")
            }
            guard let display = run.tools.first?.display else {
                return XCTFail("the result display must survive onto the trace")
            }
            XCTAssertEqual(display.headlineKind, .addedRemoved)
            XCTAssertEqual(display.headlineArgs, [18, 4])
            XCTAssertEqual(display.bodyLines, 42)
            XCTAssertTrue(display.bodyTruncated)
            XCTAssertTrue(display.collapsed, "an over-budget body renders collapsed")

            // Localized from the KIND + args, not from the English headline.
            XCTAssertEqual(
                ToolDisplayText.headline(display),
                String(localized: "chat_result_added_removed \(18) \(4)"))

            // The structured diff arrives PRE-SPLIT: concatenating a row's
            // segments reproduces the line exactly, with no offsets on the wire.
            guard let diff = display.diff else { return XCTFail("expected a diff") }
            XCTAssertEqual(diff.gutterWidth, 3)
            XCTAssertEqual(diff.truncatedRows, 2)
            XCTAssertEqual(diff.rows.count, 2)
            XCTAssertEqual(diff.rows[0].segments.map(\.text).joined(), "let old")
            XCTAssertEqual(diff.rows[0].kind, .remove)
            XCTAssertEqual(diff.rows[0].segments[0].syntax, .keyword)
            XCTAssertTrue(diff.rows[0].segments[1].emph,
                          "a word-diffed run keeps its emphasis flag")
            XCTAssertEqual(diff.rows[0].segments[1].rgb, 0x00FF_0000)
            // A hunk index CHANGE between consecutive rows is where the `⋯`
            // separator belongs; there is no separator row kind.
            XCTAssertNotEqual(diff.rows[0].hunk, diff.rows[1].hunk)
            XCTAssertTrue(diff.rows[1].segments[0].bold)
        }

        func testEngineOverriddenLabelSurvivesLocalization() {
            // `REPL` and a named subagent share a verb with a canonical English
            // label but override it with a proper noun. That override must be
            // rendered verbatim — the localized verb would erase it.
            let repl = ConversationToolHeader(
                verb: .shell, label: "REPL", primary: nil, qualifier: nil,
                count: nil, subLine: nil, title: "REPL")
            XCTAssertEqual(ToolDisplayText.verbLabel(repl), "REPL")

            let subagent = ConversationToolHeader(
                verb: .task, label: "code-reviewer", primary: "review the diff",
                qualifier: nil, count: nil, subLine: nil,
                title: "code-reviewer(review the diff)")
            XCTAssertEqual(ToolDisplayText.verbLabel(subagent), "code-reviewer")

            // A shell call that DID count is localized with its count.
            let bash = ConversationToolHeader(
                verb: .shell, label: "Running 1 shell command…", primary: nil,
                qualifier: nil, count: 1,
                subLine: ConversationToolSubLine(prefix: "$", text: "cargo test"),
                title: "Running 1 shell command…")
            XCTAssertEqual(
                ToolDisplayText.verbLabel(bash),
                String(localized: "chat_tool_verb_shell \(1)"))
            XCTAssertNotEqual(ToolDisplayText.verbLabel(bash), bash.label)
            XCTAssertEqual(bash.resolvedIcon, .terminal)
            let generic = ConversationToolHeader(
                verb: .generic, label: "custom", primary: nil, qualifier: nil,
                count: nil, subLine: nil, title: "custom")
            XCTAssertEqual(generic.resolvedIcon, .wrench)
        }

        func testPlanUpdatedReplacesTheWholeListAndAnEmptyListClearsIt() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 62, sessionId: "session-a")

            source.applyForTesting(.planUpdated(tasks: [
                PlanTaskDto(id: "1", subject: "写代码", activeForm: "正在写代码", state: .inProgress),
                PlanTaskDto(id: nil, subject: "跑测试", activeForm: nil, state: .pending),
            ]))
            XCTAssertEqual(source.model.planTasks.count, 2)
            XCTAssertEqual(source.model.planTasks[0].state, .inProgress)
            XCTAssertEqual(source.model.planTasks[0].taskId, "1")
            XCTAssertEqual(source.model.planTasks[1].id, "跑测试",
                           "a TodoWrite V1 item has no id and falls back to its subject")

            // FULL-LIST replace, not a merge.
            source.applyForTesting(.planUpdated(tasks: [
                PlanTaskDto(id: "1", subject: "写代码", activeForm: nil, state: .completed),
            ]))
            XCTAssertEqual(source.model.planTasks.count, 1)
            XCTAssertEqual(source.model.planTasks[0].state, .completed)

            // An empty list CLEARS the plan — it is never "no news".
            source.applyForTesting(.planUpdated(tasks: []))
            XCTAssertTrue(source.model.planTasks.isEmpty)
        }

        func testPlanUpdatedIsNotDroppedOutsideATurn() {
            // The plan block outlives the turn that wrote it; the turn gate must
            // allowlist it exactly like TaskRow / AskUserQuestion.
            let source = makeSource()
            source.applyForTesting(.planUpdated(tasks: [
                PlanTaskDto(id: nil, subject: "落库", activeForm: nil, state: .pending),
            ]))
            XCTAssertEqual(source.model.planTasks.count, 1)
        }

        func testSessionResumeClearsThePlanAndTheExpandedRows() {
            let source = makeSource()
            source.applyForTesting(.planUpdated(tasks: [
                PlanTaskDto(id: nil, subject: "旧计划", activeForm: nil, state: .pending),
            ]))
            source.model.expandedToolCalls = ["edit-1"]

            source.expectSessionResumeForTesting("session-z")
            source.applyForTesting(.sessionResumed(sessionId: "session-z", mode: .code, messages: []))

            XCTAssertTrue(source.model.planTasks.isEmpty,
                          "the plan belonged to the transcript we just replaced")
            XCTAssertTrue(source.model.expandedToolCalls.isEmpty)
        }

        func testCurrentToolHeaderAndDisplayAreStoredFromTheWire() {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 63, sessionId: "session-a")
            source.applyForTesting(.turnStarted(turnId: 63))
            source.applyForTesting(.toolUseStarted(
                id: "old-1", tool: "Read",
                inputJson: #"{"file_path":"/tmp/a"}"#, header: currentToolHeader("Read")))
            source.applyForTesting(.toolUseResult(
                id: "old-1", tool: "Read",
                resultJson: #"{"message":"read 3 lines"}"#, isError: false,
                display: currentToolDisplay(headline: "read 3 lines")))

            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected a run render item")
            }
            XCTAssertEqual(run.tools.first?.header?.title, "Read")
            XCTAssertEqual(run.tools.first?.display?.headline, "read 3 lines")
            XCTAssertNil(run.tools.first?.inputSummary, "current non-shell events do not scrape input_json")
        }
    }

#endif
