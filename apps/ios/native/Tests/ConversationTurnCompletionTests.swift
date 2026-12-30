import Combine
import UIKit
import XCTest

@testable import LingxiCode

#if canImport(harness_runtimeFFI)
    import harness_runtimeFFI
#endif

@MainActor
final class ConversationTurnCompletionTests: XCTestCase {
    #if canImport(harness_runtimeFFI)
    func testMobileSurfaceSerializesForegroundChangesAndDetachesExactlyOnce() async {
        let surface = MobileUISurface()
        var calls = [String]()
        var attachID: String?
        let operation: MobileUISurface.Submit = { command in
            switch command {
            case let .uiAttach(kind, id):
                XCTAssertEqual(kind, .mobile)
                attachID = id
                calls.append("attach")
                await Task.yield()
            case let .uiDetach(id):
                XCTAssertEqual(attachID, id)
                calls.append("detach")
            default: XCTFail("Unexpected surface command")
            }
        }
        surface.attach(operation)
        surface.attach(operation)
        await surface.tail?.value
        surface.detach()
        surface.detach()
        await surface.tail?.value
        XCTAssertEqual(calls, ["attach", "detach"])
        surface.attach(operation)
        await surface.tail?.value
        surface.detach()
        await surface.tail?.value
        XCTAssertEqual(calls, ["attach", "detach", "attach", "detach"])
    }
    #endif

    func testMockBackgroundingKeepsActiveTurnRunning() async {
        let source = MockConversationSource()

        let sentToken = await source.send("hello")
        XCTAssertNotNil(sentToken)
        source.handleBackground()

        XCTAssertTrue(source.model.streaming)
        XCTAssertNil(source.model.turnCompletion)
        source.cancel()
    }

    func testMockSendReturnsTokenAndCancellationPublishesMatchingTerminal() async {
        let source = MockConversationSource()

        let token = await source.send("hello")
        XCTAssertNotNil(token)
        XCTAssertNil(source.model.turnCompletion)

        source.cancel()

        XCTAssertEqual(source.model.turnCompletion?.token, token)
        XCTAssertEqual(source.model.turnCompletion?.outcome, .cancelled)
        XCTAssertEqual(source.model.turnCompletion?.finalAssistantText, "")
    }

    func testMockRunningSendQueuesPendingMessage() async {
        let source = MockConversationSource()
        let originalCount = source.model.messages.count

        let token = await source.send("first")
        XCTAssertNotNil(token)
        let pendingToken = await source.send("pending")
        XCTAssertEqual(pendingToken, token)

        XCTAssertEqual(source.model.messages.count, originalCount + 2)
        XCTAssertEqual(source.model.messages.last?.text, "pending")
        source.cancel()
    }

    #if canImport(harness_runtimeFFI)

        private let zeroCost = CostDto(
            totalUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            apiCalls: 0,
            sessionDurationSecs: 0,
            formatted: "$0.00",
            byAccount: []
        )

        private func makeSource() -> EngineConversationSource {
            let config = EngineConfig(
                apiBase: "https://api.anthropic.com",
                model: "",
                appSandboxRoot: FileManager.default.temporaryDirectory
                    .appendingPathComponent(UUID().uuidString, isDirectory: true).path,
                projectCwd: nil,
                sessionMode: .code,
                visionDelegationEnabled: true
            )
            let source = EngineConversationSource(config: config)
            source.setCommandSubmitterForTesting { _ in }
            source.model.activeSessionId = "test-session"
            return source
        }

        private func flushTasks(_ count: Int = 6) async {
            for _ in 0..<count { await Task.yield() }
        }

        func testEnginePublishesTrimmedFinalTextForMatchingCompletedTurn() async {
            let source = makeSource()

            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(.turnStarted(turnId: token.clientTurnId))
            source.applyForTesting(.textDelta(text: "  final answer  \n".clientTextDto))
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost)
            )

            XCTAssertEqual(
                source.model.turnCompletion,
                ConversationTurnCompletion(
                    token: token,
                    outcome: .completed,
                    finalAssistantText: "final answer"
                )
            )
        }

        func testPromptSuggestionSourceUnitsReachSendPrompt() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }
            let sourceUnits: [UInt16] = [0xD800, 0x0078]

            let sentToken = await source.send(
                "\u{FFFD}x",
                sourceCodeUnits: sourceUnits,
                images: [],
                selectedSlashCommand: nil
            )
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .sendPrompt(text, _, _, _, _) = submitted.first else {
                return XCTFail("accepted suggestion must submit SendPrompt")
            }
            XCTAssertEqual(text.codeUnits, sourceUnits)
        }

        func testEngineBackgroundingKeepsActiveTurnRunning() async {
            let source = makeSource()

            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(.turnStarted(turnId: token.clientTurnId))
            source.handleBackground()

            XCTAssertTrue(source.model.streaming)
            XCTAssertNil(source.model.turnCompletion)
            source.cancel()
        }

        func testEngineRunningSendSubmitsPendingMessageWithoutReplacingActiveTurn() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in submitted.append(command) }

            guard let token = await source.send("first") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: token.clientTurnId))

            let pendingToken = await source.send("pending 🧭")
            XCTAssertEqual(pendingToken, token)
            await flushTasks()

            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.messages.suffix(2).map(\.text), ["first", "pending 🧭"])
            XCTAssertEqual(submitted.count, 2)
            guard case let .sendPrompt(text, _, images, _, _) = submitted.last else {
                return XCTFail("pending send must use SendPrompt")
            }
            XCTAssertEqual(text.codeUnits, Array("pending 🧭".utf16))
            XCTAssertTrue(images.isEmpty)
        }

        func testWithdrawQueuedPromptPreservesExactSourceAndCurrentExecutor() async throws {
            let source = makeSource()
            var withdrawals: [UInt64] = []
            source.setQueuedWithdrawalForTesting { session, id in
                XCTAssertEqual(session, "test-session")
                withdrawals.append(id)
                return true
            }
            let firstSent = await source.send("first")
            let first = try XCTUnwrap(firstSent)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            let units: [UInt16] = [0xD800, 0x0078]
            _ = await source.send("\u{FFFD}x", sourceCodeUnits: units, images: [], selectedSlashCommand: nil)
            await flushTasks()
            let pending = try XCTUnwrap(source.model.editableQueuedPrompts.first)
            _ = await source.send("other")
            await flushTasks()
            let removed = await source.withdrawQueuedPrompt(pending)
            let duplicate = await source.withdrawQueuedPrompt(pending)
            XCTAssertTrue(removed)
            XCTAssertFalse(duplicate)
            XCTAssertEqual(withdrawals, [pending.token.clientTurnId])
            XCTAssertEqual(source.model.editableQueuedPrompts.map(\.text), ["other"])
            XCTAssertEqual(source.model.unsentPrompts.map(\.id), [pending.id])
            XCTAssertEqual(source.model.unsentPrompts.first?.sourceCodeUnits, units)
            XCTAssertEqual(source.model.messages.suffix(2).map(\.text), ["first", "other"])
            XCTAssertEqual(source.model.activeTurnToken, first)
            XCTAssertTrue(source.model.streaming)
        }

        func testWithdrawalRefusalDoesNotRestoreOrDiscardClaimedInput() async throws {
            let source = makeSource()
            source.setQueuedWithdrawalForTesting { _, _ in false }
            let firstSent = await source.send("first")
            let first = try XCTUnwrap(firstSent)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            _ = await source.send("pending")
            await flushTasks()
            let pending = try XCTUnwrap(source.model.editableQueuedPrompts.first)
            let removed = await source.withdrawQueuedPrompt(pending)
            XCTAssertFalse(removed)
            XCTAssertTrue(source.model.unsentPrompts.isEmpty)
            XCTAssertTrue(source.model.editableQueuedPrompts.isEmpty)
            XCTAssertEqual(source.model.messages.last?.text, "pending")
            XCTAssertEqual(source.model.activeTurnToken, first)
        }

        func testEngineRunningSendQueuesBashModeAndExactCommandBody() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            guard let token = await source.send("first") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: token.clientTurnId))

            let pendingToken = await source.send("!  printf !!  ")
            XCTAssertEqual(pendingToken, token)
            await flushTasks()

            XCTAssertEqual(source.model.messages.suffix(2).map(\.text), ["first", "!  printf !!  "])
            guard case let .sendPrompt(text, mode, _, _, _) = submitted.last else {
                return XCTFail("queued bang input must use SendPrompt")
            }
            XCTAssertEqual(text.displayText, "  printf !!  ")
            XCTAssertEqual(mode, .bash)
        }

        func testQueuedBashClaimAdoptsOwnerBeforeOutputCursorAndCancellation() async throws {
            let source = makeSource()
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                commands.append(command)
                if case let .cancel(turnID?) = command {
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "test-session", turnId: turnID, state: .cancelled,
                        firstSequence: 1, lastSequence: 7, safeToResume: false, reason: "explicit_cancel"
                    )))
                }
            }
            let firstSent = await source.send("first")
            let first = try XCTUnwrap(firstSent)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            let queuedToken = await source.send("!printf queued")
            XCTAssertEqual(queuedToken, first)
            await flushTasks()
            let queuedID = try XCTUnwrap(commands.compactMap { command -> UInt64? in
                guard case let .sendPrompt(_, .bash?, _, id?, _) = command else { return nil }
                return id
            }.last)
            let listener = source.makeEventListenerForTesting()
            listener.enqueueForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))
            listener.enqueueForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session", turnId: queuedID, state: .running,
                firstSequence: 0, lastSequence: 0, safeToResume: true, reason: nil
            )))
            listener.enqueueForTesting(.turnStarted(turnId: queuedID))
            listener.enqueueForTesting(.textDelta(text: "queued output".clientTextDto))
            listener.enqueueForTesting(.turnEventReplay(sessionId: "test-session", turnId: queuedID,
                sequence: 7, eventJson: "{\"type\":\"text_delta\",\"text\":\"queued output\"}"))
            await listener.waitUntilIdle()

            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.activeTurnToken?.clientTurnId, queuedID)
            XCTAssertEqual(source.model.messages.last?.text, "queued output")
            let cursor = try await source.durableAttachCursorForTesting()
            XCTAssertEqual(cursor, 7, "the new owner must be durable before its replay cursor is acknowledged")
            try await source.cancelAndWait()
            XCTAssertTrue(commands.contains { if case let .cancel(turnId) = $0 { return turnId == queuedID }; return false })
            XCTAssertFalse(source.model.streaming)
            await source.waitForDurableCleanupForTesting()
            let continued = await source.send("continue")
            XCTAssertNotNil(continued)
        }

        func testQueuedClaimFromPreviousSessionCannotAdoptNewSession() async throws {
            let source = makeSource()
            var queuedID: UInt64?
            source.setCommandSubmitterForTesting { command in
                if case let .sendPrompt(_, .bash?, _, id, _) = command { queuedID = id }
            }
            let firstSent = await source.send("first")
            let first = try XCTUnwrap(firstSent)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            _ = await source.send("!printf old")
            await flushTasks()
            let oldID = try XCTUnwrap(queuedID)
            source.expectSessionResumeForTesting("new-session")
            source.applyForTesting(.sessionResumed(sessionId: "new-session", mode: .code, messages: []))
            let listener = source.makeEventListenerForTesting()
            listener.enqueueForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session", turnId: oldID, state: .running,
                firstSequence: 0, lastSequence: 0, safeToResume: true, reason: nil
            )))
            listener.enqueueForTesting(.turnStarted(turnId: oldID))
            listener.enqueueForTesting(.textDelta(text: "late old output".clientTextDto))
            await listener.waitUntilIdle()
            XCTAssertEqual(source.model.activeSessionId, "new-session")
            XCTAssertFalse(source.model.streaming)
            XCTAssertNil(source.model.activeTurnToken)
            XCTAssertFalse(source.model.messages.contains { $0.text == "late old output" })
        }

        func testQueuedTerminalsBeforeClaimRetireEveryAdmissionAndAllowContinue() async throws {
            let source = makeSource()
            var ids: [UInt64] = []
            source.setCommandSubmitterForTesting { command in
                if case let .sendPrompt(_, _, _, id?, _) = command { ids.append(id) }
            }
            let firstSent = await source.send("first")
            let first = try XCTUnwrap(firstSent)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            _ = await source.send("queued one")
            _ = await source.send("queued two")
            await flushTasks()
            let members = ids.filter { $0 != first.clientTurnId }
            XCTAssertEqual(members.count, 2)
            let listener = source.makeEventListenerForTesting()
            listener.enqueueForTesting(.turnEnded(outcome: .cancelled, stopReason: "cancelled", cost: zeroCost))
            for member in members {
                listener.enqueueForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                    sessionId: "test-session", turnId: member, state: .cancelled,
                    firstSequence: 0, lastSequence: 0, safeToResume: false, reason: "explicit_cancel"
                )))
            }
            await listener.waitUntilIdle()
            await source.waitForDurableCleanupForTesting()
            let continued = await source.send("continue")
            XCTAssertNotNil(continued, "queued terminals must release the idle admission fence")
        }

        func testMidTurnAppendRetiresQueuedClaimWithoutChangingLiveOwner() async throws {
            let source = makeSource()
            var ids: [UInt64] = []
            source.setCommandSubmitterForTesting { command in
                if case let .sendPrompt(_, _, _, id?, _) = command { ids.append(id) }
            }
            let firstSent = await source.send("first")
            let first = try XCTUnwrap(firstSent)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: first.clientTurnId))
            _ = await source.send("append now")
            await flushTasks()
            let queuedID = try XCTUnwrap(ids.last)
            source.applyForTesting(.userTranscriptRowIdentity(rowToken: "client-turn:\(queuedID)", uuid: UUID().uuidString))
            XCTAssertEqual(source.model.activeTurnToken, first)
            source.applyForTesting(.textDelta(text: "current output".clientTextDto))
            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost))
            let listener = source.makeEventListenerForTesting()
            listener.enqueueForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session", turnId: queuedID, state: .running,
                firstSequence: 0, lastSequence: 0, safeToResume: true, reason: nil
            )))
            listener.enqueueForTesting(.turnStarted(turnId: queuedID))
            listener.enqueueForTesting(.textDelta(text: "stale appended output".clientTextDto))
            await listener.waitUntilIdle()
            XCTAssertFalse(source.model.streaming)
            XCTAssertTrue(source.model.messages.contains { $0.text == "current output" })
            XCTAssertFalse(source.model.messages.contains { $0.text == "stale appended output" })
        }

        func testLeadingBangSubmitsExactBashCommandAndMode() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let sentToken = await source.send("!  printf !!  ")
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .sendPrompt(text, mode, _, _, _) = submitted.first else {
                return XCTFail("leading bang must submit a SendPrompt")
            }
            XCTAssertEqual(text.displayText, "  printf !!  ")
            XCTAssertEqual(mode, .bash)
            XCTAssertEqual(source.model.messages.last?.text, "!  printf !!  ")
        }

        func testLeadingBangBeforeCombiningMarkUsesOneUtf16UnitAndBashMode() async {
            let source = makeSource()
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }
            let input = "!\u{0301}cmd"

            let sentToken = await source.send(input)
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .sendPrompt(text, mode, _, _, _) = submitted.first else {
                return XCTFail("leading UTF-16 bang must submit a SendPrompt")
            }
            XCTAssertEqual(mode, .bash)
            XCTAssertEqual(text.codeUnits, Array("\u{0301}cmd".utf16))
            XCTAssertEqual(source.model.messages.last?.text, input)
        }

        func testRecoverablePauseSubmitsPauseInsteadOfCancel() async throws {
            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { commands.append($0) }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            commands.removeAll()

            let pauseTask = Task { try await source.markActiveTurnPausedRecoverable(token) }
            await flushTasks()

            XCTAssertEqual(commands.count, 1)
            XCTAssertTrue(source.model.streaming, "the turn stays owned until the host acknowledgement")
            XCTAssertNil(source.model.turnCompletion)
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 0,
                lastSequence: 0,
                safeToResume: true,
                reason: "background_time_expired"
            )))
            try await pauseTask.value
            XCTAssertFalse(source.model.streaming, "only PausedRecoverable makes the turn sendable")
            guard case let .pauseTurn(turnId, reason) = commands[0] else {
                return XCTFail("expected PauseTurn, got \(commands[0])")
            }
            XCTAssertEqual(turnId, token.clientTurnId)
            XCTAssertEqual(reason, "background_time_expired")
        }

        func testRecoverablePauseSubmissionFailureIsVisibleAndNotCancelled() async {
            enum SubmitFailure: Error { case rejected }

            let source = makeSource()
            source.setCommandSubmitterForTesting { command in
                if case .pauseTurn = command {
                    throw SubmitFailure.rejected
                }
            }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()

            do {
                try await source.markActiveTurnPausedRecoverable(token)
                XCTFail("a rejected PauseTurn must fail")
            } catch {
                // Expected: the source exposes the host error and retains turn
                // ownership because no PausedRecoverable acknowledgement arrived.
            }

            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.error?.kind, .host)
            XCTAssertNil(source.model.turnCompletion)
            XCTAssertNotEqual(source.model.notice, .cancelled)
        }

        func testWarmPausedTurnReattachesFromLatestCursorAndResumesOnForeground() async throws {
            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                commands.append(command)
                if case let .resumeTurn(turnId) = command {
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "test-session",
                        turnId: turnId,
                        state: .running,
                        firstSequence: 1,
                        lastSequence: 7,
                        safeToResume: true,
                        reason: nil
                    )))
                }
            }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            commands.removeAll()
            source.recordDurableSequenceForTesting(turnId: token.clientTurnId, sequence: 7)
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 1,
                lastSequence: 7,
                safeToResume: true,
                reason: "background_time_expired"
            )))

            XCTAssertFalse(source.model.streaming)
            source.handleForeground()
            // A second foreground delivery while the first recovery chain is
            // running must not submit another AttachTurn.
            source.handleForeground()
            await source.waitForDurableRecoveryForTesting()

            let recoveryCommands = commands.compactMap { command -> ClientCommand? in
                switch command {
                case .attachTurn, .resumeTurn: return command
                default: return nil
                }
            }
            XCTAssertEqual(recoveryCommands.count, 2)
            guard case let .attachTurn(turnId, afterSequence) = recoveryCommands[0] else {
                return XCTFail("expected AttachTurn first, got \(recoveryCommands)")
            }
            XCTAssertEqual(turnId, token.clientTurnId)
            XCTAssertEqual(afterSequence, 7)
            guard case let .resumeTurn(resumedTurnID) = recoveryCommands[1] else {
                return XCTFail("expected ResumeTurn second, got \(recoveryCommands)")
            }
            XCTAssertEqual(resumedTurnID, token.clientTurnId)
            XCTAssertTrue(source.model.streaming, "the resumed turn owns the slot again")
        }

        func testAttachRunningSnapshotDoesNotUnlockWhenResumeFails() async throws {
            enum ResumeFailure: Error { case rejected }

            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                commands.append(command)
                switch command {
                case let .attachTurn(turnID, _):
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "test-session",
                        turnId: turnID,
                        state: .running,
                        firstSequence: 1,
                        lastSequence: 2,
                        safeToResume: true,
                        reason: nil
                    )))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "test-session",
                        turnId: turnID,
                        sequence: 2,
                        eventJson: #"{"type":"text_delta","text":"replayed"}"#
                    ))
                case .resumeTurn:
                    throw ResumeFailure.rejected
                default:
                    break
                }
            }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 1,
                lastSequence: 1,
                safeToResume: true,
                reason: "background_time_expired"
            )))

            source.handleForeground()
            await source.waitForDurableRecoveryForTesting()

            XCTAssertTrue(commands.contains { if case .resumeTurn = $0 { return true }; return false })
            XCTAssertFalse(source.model.streaming)
            XCTAssertTrue(source.model.hasInactiveDurableRecovery)
            XCTAssertTrue(source.model.hasUnresolvedTurnRecovery)
            XCTAssertEqual(source.model.activeTurnToken?.clientTurnId, token.clientTurnId)
            XCTAssertFalse(source.model.requiresBackgroundExecution)
            let blockedToken = await source.send("must wait")
            XCTAssertNil(blockedToken)
        }

        func testPausedAttachReplayToolResumeFailureSettlesOnlyCorrelatedMainRun() async throws {
            enum ResumeFailure: Error { case rejected }

            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                commands.append(command)
                switch command {
                case let .attachTurn(turnID, _):
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "test-session",
                        turnId: turnID,
                        state: .pausedRecoverable,
                        firstSequence: 1,
                        lastSequence: 3,
                        safeToResume: true,
                        reason: "background_time_expired"
                    )))
                    source.applyForTesting(.turnEventReplay(
                        sessionId: "test-session",
                        turnId: turnID,
                        sequence: 3,
                        eventJson: #"{"type":"tool_use_started","id":"replayed-tool","tool":"Read","input_json":"{}","header":{"verb":"read","label":"Read","title":"Read"}}"#
                    ))
                case .resumeTurn:
                    throw ResumeFailure.rejected
                default:
                    break
                }
            }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 1,
                lastSequence: 2,
                safeToResume: true,
                reason: "background_time_expired"
            )))

            source.handleForeground()
            await source.waitForDurableRecoveryForTesting()

            XCTAssertTrue(source.model.hasInactiveDurableRecovery)
            XCTAssertTrue(source.model.hasUnresolvedTurnRecovery)
            XCTAssertFalse(source.model.requiresBackgroundExecution)
            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true }
                return false
            }) else {
                return XCTFail("expected the replayed main run")
            }
            XCTAssertEqual(run.status, .restored)
            XCTAssertFalse(run.tools.contains(where: { $0.status == .running }))
            XCTAssertEqual(source.model.activeTurnToken?.clientTurnId, token.clientTurnId)
            XCTAssertTrue(commands.contains { if case .resumeTurn = $0 { return true }; return false })
        }

        func testPausedRecoveryGatesSendAndNewConversationUntilTerminal() async throws {
            let source = makeSource()
            source.model.activeSessionId = "test-session"
            source.setCommandSubmitterForTesting { _ in }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 1,
                lastSequence: 1,
                safeToResume: true,
                reason: "background_time_expired"
            )))

            let blockedToken = await source.send("must wait")
            XCTAssertNil(blockedToken)
            source.startNewConversation()
            XCTAssertEqual(source.model.activeSessionId, "test-session")
            let durableCursor = try await source.durableAttachCursorForTesting()
            XCTAssertEqual(durableCursor, 0)

            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .completed,
                firstSequence: 1,
                lastSequence: 1,
                safeToResume: false,
                reason: nil
            )))
            await source.waitForDurableCleanupForTesting()
            let resumedToken = await source.send("after recovery")
            XCTAssertNotNil(resumedToken)
        }

        func testResumeWaitingForUserRemainsGatedAndForegroundIsIdempotent() async throws {
            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                commands.append(command)
                if case let .resumeTurn(turnId) = command {
                    source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                        sessionId: "test-session",
                        turnId: turnId,
                        state: .waitingForUser,
                        firstSequence: 1,
                        lastSequence: 1,
                        safeToResume: false,
                        reason: "replay_boundary_requires_user"
                    )))
                }
            }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            commands.removeAll()
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 1,
                lastSequence: 1,
                safeToResume: true,
                reason: "background_time_expired"
            )))

            source.handleForeground()
            await source.waitForDurableRecoveryForTesting()
            source.handleForeground()
            await source.waitForDurableRecoveryForTesting()

            XCTAssertEqual(commands.filter {
                if case .attachTurn = $0 { return true }
                return false
            }.count, 1)
            XCTAssertEqual(commands.filter {
                if case .resumeTurn = $0 { return true }
                return false
            }.count, 1)
            XCTAssertFalse(source.model.streaming)
            let blockedToken = await source.send("must wait")
            XCTAssertNil(blockedToken)
        }

        func testInactiveWaitingForUserCanCancelAndTerminalStateReleasesGates() async throws {
            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                commands.append(command)
                guard case let .cancel(turnId?) = command else { return }
                // The host terminalizes the matching inactive checkpoint before
                // the cancel command's completion is observed by the caller.
                source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                    sessionId: "test-session",
                    turnId: turnId,
                    state: .cancelled,
                    firstSequence: 1,
                    lastSequence: 1,
                    safeToResume: false,
                    reason: "user_discarded"
                )))
            }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            commands.removeAll()

            // A live executor-backed WaitingForUser remains ordinary active
            // Stop state. Enter the post-reattach executor-less path first so
            // this test exercises the visible Discard affordance.
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 1,
                lastSequence: 1,
                safeToResume: false,
                reason: "background_time_expired"
            )))
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .waitingForUser,
                firstSequence: 1,
                lastSequence: 1,
                safeToResume: false,
                reason: "permission_required"
            )))
            XCTAssertFalse(source.model.streaming)
            XCTAssertTrue(source.model.hasInactiveDurableRecovery)
            let blockedToken = await source.send("must wait")
            XCTAssertNil(blockedToken)

            try await source.cancelAndWait()

            guard case let .cancel(cancelledTurnID) = commands.first else {
                return XCTFail("expected Cancel for the inactive durable turn, got \(commands)")
            }
            XCTAssertEqual(cancelledTurnID, token.clientTurnId)
            XCTAssertFalse(source.model.streaming)
            XCTAssertFalse(source.model.isCancelling)
            XCTAssertFalse(source.model.hasInactiveDurableRecovery)
            XCTAssertEqual(source.model.notice, .cancelled)
            await source.waitForDurableCleanupForTesting()
            let durableCursor = try await source.durableAttachCursorForTesting()
            XCTAssertNil(durableCursor)
            let resumedToken = await source.send("after discard")
            XCTAssertNotNil(resumedToken, "terminal recovery must release the send gate")
        }

        func testCancelCommandOKRetainsOwnershipUntilMatchingTerminalRecoveryState() async throws {
            let source = makeSource()
            source.model.activeSessionId = "test-session"
            var commands: [ClientCommand] = []
            source.setCommandSubmitterForTesting { commands.append($0) }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            await flushTasks()
            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .pausedRecoverable,
                firstSequence: 0,
                lastSequence: 0,
                safeToResume: false,
                reason: "background_time_expired"
            )))

            let cancellation = Task { try await source.cancelAndWait() }
            await flushTasks(8)
            XCTAssertTrue(source.model.isCancelling)
            XCTAssertTrue(source.model.hasInactiveDurableRecovery)
            XCTAssertTrue(commands.contains {
                if case let .cancel(turnID) = $0 { return turnID == token.clientTurnId }
                return false
            })

            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId + 1,
                state: .cancelled,
                firstSequence: 0,
                lastSequence: 0,
                safeToResume: false,
                reason: "stale"
            )))
            await flushTasks(8)
            XCTAssertTrue(source.model.isCancelling, "a stale turn must not acknowledge Cancel")
            XCTAssertTrue(source.model.hasInactiveDurableRecovery)

            source.applyForTesting(.turnRecoveryState(snapshot: TurnRecoverySnapshotDto(
                sessionId: "test-session",
                turnId: token.clientTurnId,
                state: .cancelled,
                firstSequence: 0,
                lastSequence: 0,
                safeToResume: false,
                reason: "user_discarded"
            )))
            try await cancellation.value
            XCTAssertFalse(source.model.isCancelling)
            XCTAssertFalse(source.model.hasInactiveDurableRecovery)
            await source.waitForDurableCleanupForTesting()
            let resumedToken = await source.send("after discard")
            XCTAssertNotNil(resumedToken)
        }

        func testEngineListenerPreservesFIFOEventOrder() async {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 900, sessionId: "test-session")
            let listener = source.makeEventListenerForTesting()

            listener.enqueueForTesting(.textDelta(text: "before tool".clientTextDto))
            listener.enqueueForTesting(.toolUseStarted(
                id: "ordered-tool",
                tool: "Read",
                inputJson: #"{"path":"a"}"#,
                header: currentToolHeader()
            ))
            listener.enqueueForTesting(.textDelta(text: "after tool".clientTextDto))
            await listener.waitUntilIdle()

            let kinds = source.model.items.map { item -> String in
                switch item {
                case .message: return "message"
                case .run: return "run"
                case .notice: return "notice"
                case .commandOutput: return "command"
                }
            }
            XCTAssertEqual(kinds, ["message", "run", "message"])
            XCTAssertEqual(source.model.messages.map(\.text), ["before tool", "after tool"])
        }

        func testEngineListenerLargeBurstYieldsBetweenBoundedBatchesAndWaitsUntilIdle() async {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 901, sessionId: "test-session")
            let listener = source.makeEventListenerForTesting()
            let deltas = (0..<8192).map { "\($0)," }

            for delta in deltas {
                listener.enqueueForTesting(.textDelta(text: delta.clientTextDto))
            }
            await listener.waitUntilIdle()

            XCTAssertEqual(source.model.messages.map(\.text), [deltas.joined()])
            XCTAssertLessThanOrEqual(listener.peakResidentCountForTesting, 512)
            XCTAssertGreaterThan(listener.spooledCountForTesting, 0)
            XCTAssertEqual(listener.pumpInvocationsForTesting, 32)
            XCTAssertEqual(listener.pumpYieldCountForTesting, 31)
            XCTAssertTrue(listener.isIdleForTesting)
        }

        func testCallbackSpoolPreservesDeltaBoundariesAndOrderAcrossLargeEvents() async {
            let source = makeSource()
            source.beginTurnForTesting(turnId: 902, sessionId: "test-session")
            let listener = source.makeEventListenerForTesting()
            let large = String(repeating: "a", count: 400_000)
            for delta in ["first", large, large, large, "last"] {
                listener.enqueueForTesting(.textDelta(text: delta.clientTextDto))
            }
            XCTAssertLessThanOrEqual(listener.peakResidentBytesForTesting, 2 * 1024 * 1024)
            XCTAssertGreaterThan(listener.spooledCountForTesting, 0)
            await listener.waitUntilIdle()
            XCTAssertEqual(source.model.messages.map(\.text), ["first" + large + large + large + "last"])
            XCTAssertTrue(listener.isIdleForTesting)
        }

        func testEnginePublishesSequencedSpeechDeltasForOwnedTurn() async {
            let source = makeSource()
            var updates: [ConversationTurnSpeechUpdate] = []
            let subscription = source.model.turnSpeechUpdates.sink { updates.append($0) }
            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }

            source.applyForTesting(.textDelta(text: "same".clientTextDto))
            XCTAssertEqual(updates.last, ConversationTurnSpeechUpdate(
                token: token,
                sequence: 1,
                delta: "same"
            ))

            source.applyForTesting(.textDelta(text: "same".clientTextDto))
            XCTAssertEqual(updates.map(\.sequence), [1, 2])
            XCTAssertEqual(updates.map(\.delta), ["same", "same"])
            withExtendedLifetime(subscription) {}
        }

        func testSessionSwitchDropsLateSpeechDelta() async {
            let source = makeSource()
            var updates: [ConversationTurnSpeechUpdate] = []
            let subscription = source.model.turnSpeechUpdates.sink { updates.append($0) }
            let oldToken = await source.send("old question")
            XCTAssertNotNil(oldToken)
            source.applyForTesting(.textDelta(text: "old".clientTextDto))
            XCTAssertEqual(updates.count, 1)

            source.expectSessionResumeForTesting("new-session")
            source.applyForTesting(.sessionResumed(sessionId: "new-session", mode: .code, messages: []))
            source.applyForTesting(.textDelta(text: "late".clientTextDto))
            XCTAssertEqual(updates.count, 1)
            withExtendedLifetime(subscription) {}
        }

        func testCompletedTurnPublishesOnlyAssistantTextBlocksForSpeech() async {
            let source = makeSource()

            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(
                .messageComplete(
                    stopReason: "end_turn",
                    message: MessageDto(transcriptUuid: nil, role: "assistant", blocks: [
                        .thinking(thinking: "private reasoning", signature: nil),
                        .toolUse(id: "tool-1", tool: "Read", inputJson: #"{"path":"/tmp/a"}"#, header: currentToolHeader()),
                        .text(text: "  spoken answer  ".clientTextDto),
                        .toolResult(
                            id: "tool-1",
                            tool: "Read",
                            resultJson: #"{"result":"secret tool output"}"#,
                            isError: false,
                            display: currentToolDisplay()
                        ),
                    ])
                )
            )
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost)
            )

            XCTAssertEqual(source.model.turnCompletion?.token, token)
            XCTAssertEqual(source.model.turnCompletion?.outcome, .completed)
            XCTAssertEqual(source.model.turnCompletion?.finalAssistantText, "spoken answer")
        }

        func testTerminalAPIDiagnosticWaitsForTurnEndAndIsNeverSpeakable() async throws {
            let source = makeSource()
            let submitted = await source.send("question")
            let token = try XCTUnwrap(submitted)
            source.applyForTesting(.turnStarted(turnId: token.clientTurnId))
            let detail = "500 You have no credits remaining. Contact the provider."
            source.applyForTesting(.textDelta(text: detail.clientTextDto))
            XCTAssertFalse(source.model.creditsExhausted)
            source.applyForTesting(.terminalApiError(apiErrorStatus: 500, terminalReason: "provider", stopReason: "stop_sequence"))
            XCTAssertTrue(source.model.creditsExhausted)
            XCTAssertTrue(source.model.streaming)
            XCTAssertNil(source.model.turnCompletion)
            source.applyForTesting(.turnEnded(outcome: .endTurn, stopReason: "stop_sequence", cost: zeroCost))
            XCTAssertEqual(source.model.turnCompletion?.token, token)
            XCTAssertEqual(source.model.turnCompletion?.outcome, .failed)
            XCTAssertEqual(source.model.turnCompletion?.finalAssistantText, "")
            XCTAssertEqual(source.model.messages.last?.text, detail)
            source.applyForTesting(.modelChanged(model: "provider/other", modelSource: nil))
            XCTAssertFalse(source.model.creditsExhausted)
            source.applyForTesting(.terminalApiError(apiErrorStatus: 402, terminalReason: "provider", stopReason: "end_turn"))
            XCTAssertFalse(source.model.creditsExhausted)
        }

        func testFlowDropsDiagnosticAndCreditDetectionIsBounded() {
            var speech = ProviderSpeechBuffer()
            XCTAssertNil(speech.append("first sentence!"))
            XCTAssertEqual(speech.append("provider diagnostic!"), "first sentence!")
            XCTAssertNil(speech.finish(success: false))
            XCTAssertNil(speech.append("normal answer"))
            XCTAssertEqual(speech.finish(success: true), "normal answer")
            XCTAssertTrue(isCreditExhaustion(status: 402, diagnostic: ""))
            XCTAssertTrue(isCreditExhaustion(status: nil, diagnostic: "余额不足"))
            XCTAssertTrue(isCreditExhaustion(status: 500, diagnostic: "error: insufficient_quota"))
            XCTAssertFalse(isCreditExhaustion(status: 429, diagnostic: "too many requests"))
            XCTAssertFalse(isCreditExhaustion(status: 500, diagnostic: String(repeating: "x", count: 2048) + " quota_exhausted"))
        }

        func testEngineFailurePublishesNonSpeakableCompletion() async {
            let source = makeSource()

            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(.textDelta(text: "partial response".clientTextDto))
            source.applyForTesting(.error(kind: .transport, message: "offline".clientTextDto))

            XCTAssertEqual(source.model.turnCompletion?.token, token)
            XCTAssertEqual(source.model.turnCompletion?.outcome, .failed)
            XCTAssertEqual(source.model.turnCompletion?.finalAssistantText, "")
        }

        func testSessionSwitchInvalidatesTokenAndDropsLateTerminal() async {
            let source = makeSource()

            guard let oldToken = await source.send("old question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(.textDelta(text: "stale answer".clientTextDto))
            source.expectSessionResumeForTesting("new-session")
            source.applyForTesting(.sessionResumed(sessionId: "new-session", mode: .code, messages: []))
            source.applyForTesting(
                .turnEnded(outcome: .endTurn, stopReason: "end_turn", cost: zeroCost)
            )

            XCTAssertNil(source.model.turnCompletion)
            XCTAssertFalse(source.model.streaming)

            await source.waitForDurableRecoveryForTesting()
            guard let newToken = await source.send("new question") else {
                return XCTFail("expected a token in the new session")
            }
            XCTAssertNotEqual(newToken, oldToken)
            XCTAssertNotEqual(newToken.sessionEpoch, oldToken.sessionEpoch)
        }

        func testCancelledCompletionNeverCarriesPartialAssistantText() async {
            let source = makeSource()

            guard let token = await source.send("question") else {
                return XCTFail("expected a turn token")
            }
            source.applyForTesting(.textDelta(text: "partial response".clientTextDto))
            source.applyForTesting(
                .turnEnded(outcome: .cancelled, stopReason: "cancelled", cost: zeroCost)
            )

            XCTAssertEqual(source.model.turnCompletion?.token, token)
            XCTAssertEqual(source.model.turnCompletion?.outcome, .cancelled)
            XCTAssertEqual(source.model.turnCompletion?.finalAssistantText, "")
        }

        func testLatePromptSubmissionFailureAfterSessionSwitchIsIgnored() async {
            enum SubmitFailure: Error { case rejected }

            let source = makeSource()
            var releaseSubmission: CheckedContinuation<Void, Never>?
            source.setCommandSubmitterForTesting { command in
                guard case .sendPrompt = command else { return }
                await withCheckedContinuation { continuation in
                    releaseSubmission = continuation
                }
                throw SubmitFailure.rejected
            }

            let oldToken = await source.send("old question")
            XCTAssertNotNil(oldToken)
            await flushTasks()
            source.expectSessionResumeForTesting("new-session")
            source.applyForTesting(.sessionResumed(sessionId: "new-session", mode: .code, messages: []))
            releaseSubmission?.resume()
            releaseSubmission = nil
            await flushTasks()

            XCTAssertNil(source.model.turnCompletion)
            XCTAssertNil(source.model.error)
            XCTAssertTrue(source.model.messages.isEmpty)
        }

    #endif
}

@MainActor
final class ConversationBackgroundExecutionControllerTests: XCTestCase {
    func testActiveTurnHoldsFiniteBackgroundTaskUntilItSettles() {
        var expirationHandler: (() -> Void)?
        var endedTasks: [UIBackgroundTaskIdentifier] = []
        let controller = ConversationBackgroundExecutionController(
            beginTask: { handler in
                expirationHandler = handler
                return UIBackgroundTaskIdentifier(rawValue: 42)
            },
            endTask: { endedTasks.append($0) }
        )

        controller.setTurnActive(true)
        controller.setTurnActive(true)
        XCTAssertNotNil(expirationHandler)
        XCTAssertTrue(endedTasks.isEmpty)

        controller.setTurnActive(false)
        XCTAssertEqual(endedTasks.map(\.rawValue), [42])
    }

    func testExpirationEndsLeaseWithoutCancellingAndCanRearm() {
        var expirationHandlers: [() -> Void] = []
        var nextTask = 0
        var endedTasks: [UIBackgroundTaskIdentifier] = []
        var expirations = 0
        let controller = ConversationBackgroundExecutionController(
            beginTask: { handler in
                nextTask += 1
                expirationHandlers.append(handler)
                return UIBackgroundTaskIdentifier(rawValue: nextTask)
            },
            endTask: { endedTasks.append($0) }
        )
        controller.setExpirationObserver { expirations += 1 }

        controller.setTurnActive(true)
        expirationHandlers[0]()
        XCTAssertEqual(endedTasks.map(\.rawValue), [1])
        XCTAssertEqual(expirations, 1)

        controller.setTurnActive(true)
        XCTAssertEqual(expirationHandlers.count, 2)
    }

    func testInvalidBackgroundTaskIdentifierDoesNotLatchAndCanRetry() {
        var beginCount = 0
        var endedTasks: [UIBackgroundTaskIdentifier] = []
        let controller = ConversationBackgroundExecutionController(
            beginTask: { _ in
                beginCount += 1
                return beginCount == 1
                    ? .invalid
                    : UIBackgroundTaskIdentifier(rawValue: 73)
            },
            endTask: { endedTasks.append($0) }
        )

        controller.setTurnActive(true)
        controller.setTurnActive(true)

        XCTAssertEqual(beginCount, 2, "an invalid acquisition must not block a retry")
        controller.setTurnActive(false)
        XCTAssertEqual(
            endedTasks.map(\.rawValue),
            [73],
            "only a valid task identifier may be ended")
    }

    func testContinuedProcessingDevicesDoNotAcquireFiniteBackgroundAssertion() {
        var beginCount = 0
        let controller = ConversationBackgroundExecutionController(
            beginTask: { _ in
                beginCount += 1
                return UIBackgroundTaskIdentifier(rawValue: 88)
            },
            endTask: { _ in },
            shouldUseFiniteAssertion: { false }
        )

        controller.setTurnActive(true)

        XCTAssertEqual(beginCount, 0)
    }

    func testBackgroundExecutionCoversOutOfBandAndStructuredRunningWork() {
        let model = ConversationModel()
        model.streaming = false
        XCTAssertFalse(model.requiresBackgroundExecution)

        model.backgroundTasks = [
            BackgroundTaskSnapshot(id: "task-1", descriptionText: "Build", status: .running),
        ]
        XCTAssertTrue(
            model.requiresBackgroundExecution,
            "a background task outlives the assistant streaming turn")

        model.backgroundTasks[0].status = .completed
        model.items = [
            .run(ConversationExecutionRun(
                id: "run-1",
                sessionId: "session-a",
                turnId: 1,
                status: .completed,
                tools: [ConversationToolTrace(
                    id: "tool-1",
                    tool: "Shell",
                    status: .running,
                    inputSummary: nil,
                    elapsedMs: nil
                )]
            )),
        ]
        XCTAssertTrue(
            model.requiresBackgroundExecution,
            "a still-running tool must keep the finite background assertion")

        model.items = []
        XCTAssertFalse(model.requiresBackgroundExecution)
    }
}
