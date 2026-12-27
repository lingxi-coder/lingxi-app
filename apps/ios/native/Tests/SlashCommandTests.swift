import XCTest

@testable import LingxiCode

#if canImport(harness_runtimeFFI)
    import harness_runtimeFFI
#endif

#if canImport(harness_runtimeFFI)

    @MainActor
    final class SlashCommandTests: XCTestCase {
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
            return source
        }

        private func sourceText(_ value: String) -> ClientTextDto {
            ClientTextDto(codeUnits: Array(value.utf16))
        }

        private func command(
            name: String,
            description: String,
            aliases: [String] = [],
            argumentHint: String? = nil,
            argumentNames: [String] = [],
            menuDescription: String? = nil,
            hidden: Bool = false
        ) -> SlashCommandDto {
            SlashCommandDto(
                name: sourceText(name),
                description: sourceText(description),
                source: "builtin",
                aliases: aliases.map(sourceText),
                argumentHint: argumentHint.map(sourceText),
                argumentNames: argumentNames.map(sourceText),
                menuDescription: menuDescription,
                hidden: hidden
            )
        }

        private func flushTasks(_ count: Int = 6) async {
            for _ in 0..<count { await Task.yield() }
        }

        func testMatcherSortsAliasesAndKeepsHiddenToExactMatches() {
            let catalog = [
                ConversationSlashCommand(
                    name: "help",
                    description: "Show help",
                    aliases: ["h"],
                    argumentHint: "[topic]",
                    menuDescription: nil,
                    source: "builtin",
                    hidden: false
                ),
                ConversationSlashCommand(
                    name: "hello",
                    description: "Greet",
                    aliases: [],
                    argumentHint: nil,
                    menuDescription: nil,
                    source: "builtin",
                    hidden: false
                ),
                ConversationSlashCommand(
                    name: "heapdump",
                    description: "Hidden command",
                    aliases: ["hd"],
                    argumentHint: nil,
                    menuDescription: nil,
                    source: "builtin",
                    hidden: true
                ),
            ]

            XCTAssertEqual(
                SlashCommandMatcher.suggestions(
                    for: "/h", catalog: catalog
                ).map(\.command.name),
                ["help", "hello"]
            )
            XCTAssertEqual(
                SlashCommandMatcher.suggestions(
                    for: "/heapdump", catalog: catalog
                ).map(\.command.name),
                ["heapdump"]
            )
            XCTAssertTrue(
                SlashCommandMatcher.suggestions(
                    for: "/", catalog: catalog
                )
                    .map(\.command.name)
                    .allSatisfy { $0 != "heapdump" }
            )
            XCTAssertTrue(
                SlashCommandMatcher.suggestions(
                    for: "/help topic", catalog: catalog
                ).isEmpty
            )
            XCTAssertNil(SlashCommandMatcher.argumentHint(for: "/help topic", catalog: catalog))
            XCTAssertEqual(SlashCommandMatcher.argumentHint(for: "/help ", catalog: catalog), "[topic]")
        }

        func testArgumentHintMatchesNativeSlashAndCursorGatesWithoutTrimming() {
            let rawHint = " [low|medium|high|xhigh|max|ultra] [--fix]  "
            let catalog = [ConversationSlashCommand(
                name: "code-review",
                description: "Review changes",
                aliases: ["cr"],
                argumentHint: rawHint,
                menuDescription: nil,
                source: "builtin",
                hidden: true
            )]

            for text in ["/code-review ", "/cr "] {
                XCTAssertEqual(SlashCommandMatcher.argumentHint(for: text, catalog: catalog), rawHint)
                XCTAssertEqual(SlashCommandMatcher.argumentHint(for: text, catalog: catalog, cursor: 1), rawHint)
                XCTAssertNil(SlashCommandMatcher.argumentHint(for: text, catalog: catalog, cursor: 0))
            }
            for text in [
                "/", "/code-review", " /code-review ", "/CODE-REVIEW ",
                "/code-review\t", "/code-review\n", "/code-review  ",
                "/code-review staged", "/code-review staged ", "/unknown ",
            ] {
                XCTAssertNil(SlashCommandMatcher.argumentHint(for: text, catalog: catalog), text)
            }
        }

        func testArgumentHintExactNameTakesPrecedenceOverEarlierAlias() {
            let catalog = [
                ConversationSlashCommand(
                    name: "other", description: "", aliases: ["review"],
                    argumentHint: "[wrong]", menuDescription: nil, source: "builtin", hidden: false
                ),
                ConversationSlashCommand(
                    name: "review", description: "", aliases: [],
                    argumentHint: "[correct]", menuDescription: nil, source: "builtin", hidden: false
                ),
            ]
            XCTAssertEqual(SlashCommandMatcher.argumentHint(for: "/review ", catalog: catalog), "[correct]")
            XCTAssertEqual(SlashCommandMatcher.exactCommand(in: "/review high", catalog: catalog)?.name, "review")
        }

        func testBundledReviewCompactHintAndAliasAreIndependentOfProjectCommands() {
            let bundled = ConversationSlashCommand(
                name: "code-review", description: "", aliases: ["review"],
                argumentHint: "[level] [--fix] [target]", menuDescription: nil, source: "bundled", hidden: false
            )
            for text in ["/code-review ", "/review "] {
                XCTAssertEqual(SlashCommandMatcher.exactCommand(in: text, catalog: [bundled]), bundled)
                XCTAssertEqual(
                    SlashCommandMatcher.argumentHint(for: text, catalog: [bundled]),
                    "[low|medium|high|xhigh|max] [<pr#>|<branch>|<path>]"
                )
            }
        }

        func testCommandCompletionAddsOneSpaceAndPreservesMatchedAlias() {
            let command = ConversationSlashCommand(
                name: "review", description: "", aliases: ["rv"],
                argumentHint: "[instructions]", menuDescription: nil, source: "builtin", hidden: false
            )
            XCTAssertEqual(SlashCommandMatcher.completedInput(for: command, in: "/rev"), "/review ")
            XCTAssertEqual(SlashCommandMatcher.completedInput(for: command, in: "/rv"), "/rv ")
            XCTAssertEqual(SlashCommandMatcher.completedInput(for: command, in: "/r"), "/review ")
        }

        func testNamedArgumentHintsUseNativePromptArgumentCount() {
            let catalog = [ConversationSlashCommand(
                name: "deploy", description: "", aliases: [],
                argumentHint: " <environment> [options] ",
                argumentNames: ["environment", "region", "tag"],
                menuDescription: nil, source: "mcp", hidden: false
            )]
            let cases: [(String, String?)] = [
                ("/deploy ", " <environment> [options] "),
                ("/deploy  ", "[environment] [region] [tag]"),
                ("/deploy production", nil),
                ("/deploy production ", "[region] [tag]"),
                ("/deploy \"two words\" ", "[region] [tag]"),
                ("/deploy '' ", "[region] [tag]"),
                ("/deploy one\\ two ", "[region] [tag]"),
                ("/deploy \"unterminated ", "[region] [tag]"),
                ("/deploy one; ignored two ", nil),
                ("/deploy ENV=value production ", "[tag]"),
                ("/deploy one $(echo two) three ", nil),
                ("/deploy staging\nv1 ", "[tag]"),
                ("/deploy one two ", "[tag]"),
                ("/deploy one two three ", nil),
            ]
            for (text, expected) in cases {
                XCTAssertEqual(SlashCommandMatcher.argumentHint(for: text, catalog: catalog), expected, text)
            }
            let namesOnly = [ConversationSlashCommand(
                name: "named-only", description: "", aliases: [], argumentHint: nil,
                argumentNames: ["first", "second"], menuDescription: nil, source: "mcp", hidden: false
            )]
            XCTAssertEqual(
                SlashCommandMatcher.argumentHint(for: "/named-only ", catalog: namesOnly),
                "[first] [second]"
            )
        }

        func testComposerWaitsForSlashCatalogBeforeSubmittingSlashInput() {
            XCTAssertTrue(
                ComposerSubmissionPolicy.isWaitingForSlashCatalog(
                    draft: "/help",
                    slashCommandsLoaded: false
                )
            )
            XCTAssertTrue(
                ComposerSubmissionPolicy.isWaitingForSlashCatalog(
                    draft: "  /review staged changes",
                    slashCommandsLoaded: false
                )
            )
            XCTAssertFalse(
                ComposerSubmissionPolicy.isWaitingForSlashCatalog(
                    draft: "ordinary prompt",
                    slashCommandsLoaded: false
                )
            )
            XCTAssertFalse(
                ComposerSubmissionPolicy.isWaitingForSlashCatalog(
                    draft: "/help",
                    slashCommandsLoaded: true
                )
            )
        }

        func testCatalogReducerUpdatesSlashCommandsAndSkills() {
            let source = makeSource()

            source.applyForTesting(.slashCommandCatalog(commands: [
                command(
                    name: "help",
                    description: "Show help",
                    aliases: ["h"],
                    argumentHint: "[topic]",
                    argumentNames: ["topic"],
                    menuDescription: "Help",
                    hidden: false
                ),
            ]))

            XCTAssertTrue(source.model.slashCommandsLoaded)
            XCTAssertEqual(source.model.slashCommands.map(\.name), ["help", "side"])
            XCTAssertEqual(source.model.slashCommands.first?.aliases, ["h"])
            XCTAssertEqual(source.model.slashCommands.first?.argumentHint, "[topic]")
            XCTAssertEqual(source.model.slashCommands.first?.argumentNames, ["topic"])
            XCTAssertEqual(source.model.skills.first?.triggers, ["/help", "/h"])

            source.applyForTesting(.commandsChanged(commands: [
                command(
                    name: "review",
                    description: "Review diff",
                    aliases: ["rv"],
                    argumentHint: nil,
                    menuDescription: "Review",
                    hidden: false
                ),
            ]))

            XCTAssertEqual(source.model.slashCommands.map(\.name), ["review", "side"])
            XCTAssertEqual(source.model.skills.map(\.name), ["review"])
        }

        func testSendRoutesExactSlashToRunSlashAndUnknownSlashToPrompt() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "help", description: "Show help", aliases: ["h"])
            ]))

            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                submitted.append(command)
            }

            let helpToken = await source.send("/help topic")
            XCTAssertNotNil(helpToken)
            await flushTasks()
            guard case let .runSlashCommand(raw, _, turnId) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected runSlashCommand")
            }
            XCTAssertEqual(raw.codeUnits, Array("/help topic".utf16))
            XCTAssertNotNil(turnId)

            submitted.removeAll()
            source.applyForTesting(.slashCommandResult(turnId: turnId, display: "help output".clientTextDto, isError: false))
            let spacedHelpToken = await source.send("  /help spaced topic  ")
            XCTAssertNotNil(spacedHelpToken)
            await flushTasks()
            guard case let .runSlashCommand(spacedRaw, _, spacedTurnId) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected normalized runSlashCommand")
            }
            XCTAssertEqual(spacedRaw.codeUnits, Array("/help spaced topic".utf16))

            submitted.removeAll()
            source.applyForTesting(.slashCommandResult(
                turnId: spacedTurnId,
                display: "spaced help output".clientTextDto,
                isError: false
            ))
            let unknownToken = await source.send("/unknown")
            XCTAssertNotNil(unknownToken)
            await flushTasks()
            guard case let .sendPrompt(text, _, _, unknownTurnId, _) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected sendPrompt for unknown slash")
            }
            XCTAssertEqual(text.codeUnits, Array("/unknown".utf16))
            XCTAssertNotNil(unknownTurnId)
        }

        func testSelectedSlashKeepsRawArgumentSourceAfterWhitespaceTrim() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "help", description: "Show help")
            ]))
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }
            let sourceUnits: [UInt16] = Array("  /help ".utf16) + [0xD800] + Array(" tail  ".utf16)
            let display = String(decoding: sourceUnits, as: UTF16.self)

            let sentToken = await source.send(
                display,
                sourceCodeUnits: sourceUnits,
                images: [],
                selectedSlashCommand: nil
            )
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .runSlashCommand(raw, _, _) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected a selected slash command")
            }
            XCTAssertEqual(raw.codeUnits, Array("/help ".utf16) + [0xD800] + Array(" tail".utf16))
        }

        func testSelectedCommandUsesCatalogUtf16IdentityForSlashSubmission() async throws {
            let source = makeSource()
            let nameUnits: [UInt16] = [0xd800]
            source.applyForTesting(.slashCommandCatalog(commands: [
                SlashCommandDto(
                    name: ClientTextDto(codeUnits: nameUnits),
                    description: sourceText("Malformed source name"),
                    source: "user",
                    aliases: [],
                    argumentHint: nil,
                    argumentNames: [],
                    menuDescription: nil,
                    hidden: false
                ),
            ]))
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let sentToken = await source.send("/� topic")
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .runSlashCommand(raw, _, _) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected selected command to use RunSlashCommand")
            }
            XCTAssertEqual(raw.codeUnits, [0x002f, 0xd800] + Array(" topic".utf16))
        }

        func testSelectedAliasUsesCatalogUtf16IdentityForSlashSubmission() async throws {
            let source = makeSource()
            let aliasUnits: [UInt16] = [0xd800]
            source.applyForTesting(.slashCommandCatalog(commands: [
                SlashCommandDto(
                    name: sourceText("inspect"),
                    description: sourceText("Inspect workspace"),
                    source: "user",
                    aliases: [ClientTextDto(codeUnits: aliasUnits)],
                    argumentHint: nil,
                    argumentNames: [],
                    menuDescription: nil,
                    hidden: false
                ),
            ]))
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let sentToken = await source.send("/� target")
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .runSlashCommand(raw, _, _) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected selected alias to use RunSlashCommand")
            }
            XCTAssertEqual(raw.codeUnits, [0x002f, 0xd800] + Array(" target".utf16))
        }

        func testSelectedCatalogIdentitySurvivesLossyDisplayCollision() async throws {
            let source = makeSource()
            source.applyForTesting(.slashCommandCatalog(commands: [
                SlashCommandDto(
                    name: sourceText("�"),
                    description: sourceText("Replacement scalar"),
                    source: "user",
                    aliases: [],
                    argumentHint: nil,
                    argumentNames: [],
                    menuDescription: nil,
                    hidden: false
                ),
                SlashCommandDto(
                    name: ClientTextDto(codeUnits: [0xd800]),
                    description: sourceText("Isolated surrogate"),
                    source: "user",
                    aliases: [],
                    argumentHint: nil,
                    argumentNames: [],
                    menuDescription: nil,
                    hidden: false
                ),
            ]))
            let first = try XCTUnwrap(source.model.slashCommands.first {
                $0.sourceNameCodeUnits == [0xfffd]
            })
            let selected = try XCTUnwrap(source.model.slashCommands.first {
                $0.sourceNameCodeUnits == [0xd800]
            })
            XCTAssertNotEqual(first.id, selected.id)
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let sentToken = await source.send("/� item", sourceCodeUnits: nil, images: [], selectedSlashCommand: selected)
            XCTAssertNotNil(sentToken)
            await flushTasks()

            guard case let .runSlashCommand(raw, _, _) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected selected command to use RunSlashCommand")
            }
            XCTAssertEqual(raw.codeUnits, [0x002f, 0xd800] + Array(" item".utf16))
        }

        func testUtilityErrorsStayTemporaryAndFusionRepliesStayInMessages() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [command(name: "recap", description: "Recap"), command(name: "fusion", description: "Fusion")]))
            source.setCommandSubmitterForTesting { _ in }
            let recapSent = await source.send("/recap")
            let recapToken = try XCTUnwrap(recapSent)
            await flushTasks()
            source.applyForTesting(.slashCommandResult(turnId: recapToken.clientTurnId, display: "Unavailable".clientTextDto, isError: true))
            XCTAssertTrue(source.model.messages.isEmpty)
            XCTAssertTrue(source.model.items.isEmpty)
            XCTAssertEqual(source.model.commandResult?.text, "Unavailable")
            XCTAssertEqual(source.model.commandResult?.isError, true)
            let fusionSent = await source.send("/fusion compare")
            if !FusionAvailability.enabled {
                XCTAssertNil(fusionSent)
                XCTAssertFalse(source.model.slashCommands.contains { $0.name == "fusion" })
                XCTAssertTrue(source.model.messages.isEmpty)
                XCTAssertTrue(FusionAvailability.blocks(" /FUSION setup"))
                XCTAssertFalse(FusionAvailability.blocks("/fusion-other"))
                return
            }
            let fusionToken = try XCTUnwrap(fusionSent)
            await flushTasks()
            XCTAssertNil(source.model.commandResult)
            source.applyForTesting(.slashCommandResult(turnId: fusionToken.clientTurnId, display: "Fusion started".clientTextDto, isError: false))
            XCTAssertEqual(source.model.messages.map(\.text), ["/fusion compare", "Fusion started"])
            XCTAssertNil(source.model.commandResult)
        }

        func testLocalSlashCommandResultStaysOutsideHistoryAndClearsPending() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "help", description: "Show help")
            ]))

            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { command in
                submitted.append(command)
            }

            let sentToken = await source.send("/help")
            let token = try XCTUnwrap(sentToken)
            await flushTasks()
            XCTAssertTrue(source.model.slashCommandPending)

            source.applyForTesting(.slashCommandResult(
                turnId: token.clientTurnId,
                display: "Available commands".clientTextDto,
                isError: false
            ))

            XCTAssertFalse(source.model.slashCommandPending)
            XCTAssertFalse(source.model.streaming)
            XCTAssertEqual(source.model.turnCompletion?.token, token)
            XCTAssertEqual(source.model.turnCompletion?.outcome, .completed)
            XCTAssertEqual(source.model.turnCompletion?.finalAssistantText, "")
            XCTAssertTrue(source.model.messages.isEmpty)
            XCTAssertTrue(source.model.items.isEmpty)
            let output = try XCTUnwrap(source.model.commandResult)
            XCTAssertEqual(output.command, "/help")
            XCTAssertEqual(output.text, "Available commands")
            XCTAssertFalse(output.isError)
            XCTAssertEqual(submitted.count, 1)
        }

        func testCompactSlashShowsCliProgressThenSettlesFromCompactionEvent() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "compact", description: "Compact the conversation")
            ]))
            source.setCommandSubmitterForTesting { _ in }

            let sentToken = await source.send("/compact")
            let token = try XCTUnwrap(sentToken)
            await flushTasks()

            XCTAssertEqual(source.model.compactionStatus, .queued)
            source.applyForTesting(.compactionStatus(phase: "summarizing", error: nil))
            guard case let .running(_, startedAt, phaseStartedAt, _) = source.model.compactionStatus else {
                return XCTFail("expected running compaction status")
            }
            XCTAssertTrue(source.model.requiresBackgroundExecution)
            XCTAssertLessThanOrEqual(abs(startedAt.timeIntervalSinceNow), 1)
            XCTAssertEqual(ConversationCompactionProgress.percent(phase: "summarizing", elapsed: 0), 10)
            XCTAssertEqual(ConversationCompactionProgress.percent(phase: "summarizing", elapsed: 4), 13)
            XCTAssertEqual(ConversationCompactionProgress.percent(phase: "summarizing", elapsed: 90), 57)
            XCTAssertEqual(ConversationCompactionProgress.percent(phase: "summarizing", elapsed: 10_000), 84)
            source.applyForTesting(.compactionStatus(phase: "summarizing", error: nil))
            XCTAssertEqual(source.model.compactionStatus, .running(phase: "summarizing", startedAt: startedAt, phaseStartedAt: phaseStartedAt))
            source.applyForTesting(.compactionStatus(phase: "restoring", error: nil))
            guard case let .running(phase, operationStart, _, _) = source.model.compactionStatus else {
                return XCTFail("Expected restoring progress")
            }
            XCTAssertEqual(phase, "restoring")
            XCTAssertEqual(operationStart, startedAt)

            source.applyForTesting(.compactionCompleted(
                messagesBefore: 20,
                messagesAfter: 7,
                bytesSaved: 4096,
                summary: "kept context".clientTextDto
            ))
            XCTAssertEqual(source.model.compactionStatus, .completed(
                messagesBefore: 20,
                messagesAfter: 7,
                bytesSaved: 4096
            ))
            // The compaction event settles the PROGRESS, not the turn: the
            // engine still owes a slash result, so the background-execution
            // lease is still legitimately held here. Asserting `false` at this
            // point was the original spelling of this check and it hid the real
            // defect below — the lease was never released at ALL.
            XCTAssertTrue(
                source.model.requiresBackgroundExecution,
                "the turn is still open until its slash result arrives"
            )

            source.applyForTesting(.slashCommandResult(
                turnId: token.clientTurnId,
                display: "Compacted (ctrl+o to see full summary)".clientTextDto,
                isError: false
            ))
            XCTAssertEqual(source.model.compactionStatus, .completed(
                messagesBefore: 20,
                messagesAfter: 7,
                bytesSaved: 4096
            ))
            // A CLI slash turn gets no TurnEnded, so `.slashCommandResult` is
            // the only place its run can be settled. Before the fix the run
            // stayed `.running` forever and the conversation held a background
            // -execution lease for the rest of the session.
            XCTAssertFalse(
                source.model.requiresBackgroundExecution,
                "a settled /compact turn must release the background-execution lease"
            )
            guard case let .run(run)? = source.model.items.first(where: {
                if case .run = $0 { return true } else { return false }
            }) else {
                return XCTFail("expected the /compact turn to have a run card")
            }
            XCTAssertEqual(run.status, .completed)
        }

        func testCompactSlashFailureSettlesProgressWithoutPretendingSuccess() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "compact", description: "Compact the conversation")
            ]))
            source.setCommandSubmitterForTesting { _ in }

            let sentToken = await source.send("/compact")
            let token = try XCTUnwrap(sentToken)
            await flushTasks()
            source.applyForTesting(.slashCommandResult(
                turnId: token.clientTurnId,
                display: "Not enough messages to compact.".clientTextDto,
                isError: false
            ))

            XCTAssertEqual(
                source.model.compactionStatus,
                .failed(detail: "Not enough messages to compact.")
            )
        }

        func testPromptSlashCommandTransitionsIntoNormalStreamingTurn() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "review", description: "Review", aliases: ["rv"])
            ]))

            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let sentToken = await source.send("/rv staged")
            let token = try XCTUnwrap(sentToken)
            await flushTasks()
            guard case let .runSlashCommand(raw, _, turnId) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected runSlashCommand")
            }
            XCTAssertEqual(raw.codeUnits, Array("/rv staged".utf16))
            XCTAssertEqual(turnId, token.clientTurnId)
            XCTAssertTrue(source.model.slashCommandPending)
            XCTAssertFalse(source.model.streaming)

            XCTAssertTrue(source.model.messages.isEmpty)
            source.applyForTesting(.turnStarted(turnId: token.clientTurnId))
            XCTAssertFalse(source.model.slashCommandPending)
            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.messages.map(\.text), ["/rv staged"])
            source.applyForTesting(.slashCommandResult(turnId: token.clientTurnId, display: "started".clientTextDto, isError: false))
            XCTAssertTrue(source.model.streaming)
            XCTAssertNil(source.model.commandResult)
            source.applyForTesting(.textDelta(text: "review result".clientTextDto))
            source.applyForTesting(.turnEnded(
                outcome: .endTurn,
                stopReason: "end_turn",
                cost: CostDto(
                    totalUsd: 0,
                    inputTokens: 0,
                    outputTokens: 0,
                    apiCalls: 0,
                    sessionDurationSecs: 0,
                    formatted: "$0.00",
                    byAccount: []
                )
            ))

            XCTAssertEqual(source.model.messages.last?.text, "review result")
            XCTAssertEqual(source.model.turnCompletion?.outcome, .completed)
        }

        func testGoalClearReturnsDuringStreamingWithoutSettlingTheMainTurn() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                command(name: "goal", description: "Set a session goal"),
                command(name: "review", description: "Review")
            ]))
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let mainSubmission = await source.send("/review")
            let main = try XCTUnwrap(mainSubmission)
            await flushTasks()
            source.applyForTesting(.turnStarted(turnId: main.clientTurnId))
            let raw = "/goal\u{2002}OFF"
            let clearSubmission = await source.send(raw)
            let clear = try XCTUnwrap(clearSubmission)
            XCTAssertNotEqual(main, clear)
            guard case let .runSlashCommand(text, images, turnID) = try XCTUnwrap(submitted.last) else {
                return XCTFail("expected an independent slash command")
            }
            XCTAssertEqual(text.codeUnits, Array(raw.utf16))
            XCTAssertTrue(images.isEmpty)
            XCTAssertEqual(turnID, clear.clientTurnId)
            source.applyForTesting(.slashCommandResult(
                turnId: clear.clientTurnId, display: "Goal cleared: ship café 🦀".clientTextDto, isError: false
            ))
            XCTAssertTrue(source.model.streaming)
            XCTAssertEqual(source.model.activeTurnToken, main)
            XCTAssertTrue(source.model.items.contains { item in
                guard case let .commandOutput(output) = item else { return false }
                return output.text == "Goal cleared: ship café 🦀"
            })
        }

        func testSelectedSlashCommandSendsOriginalUtf16Identity() async throws {
            let source = makeSource()
            source.model.activeSessionId = "session-a"
            source.applyForTesting(.slashCommandCatalog(commands: [
                SlashCommandDto(
                    name: ClientTextDto(codeUnits: [0xD800]),
                    description: "Custom skill".clientTextDto,
                    source: "user",
                    aliases: [],
                    argumentHint: nil,
                    argumentNames: [],
                    menuDescription: nil,
                    hidden: false
                ),
            ]))
            let selected = try XCTUnwrap(source.model.slashCommands.first { $0.sourceNameCodeUnits == [0xD800] })
            var submitted: [ClientCommand] = []
            source.setCommandSubmitterForTesting { submitted.append($0) }

            let attachedImage = ImageRefDto(mediaType: "image/png", base64: "AQID")
            let sentToken = await source.send(
                "/� argument",
                sourceCodeUnits: nil,
                images: [attachedImage],
                selectedSlashCommand: selected
            )
            let token = try XCTUnwrap(sentToken)
            await flushTasks()

            guard case let .runSlashCommand(raw, images, turnId) = try XCTUnwrap(submitted.first) else {
                return XCTFail("expected exact selected slash command")
            }
            XCTAssertEqual(raw.codeUnits, [0x002F, 0xD800] + Array(" argument".utf16))
            XCTAssertEqual(images.count, 1)
            XCTAssertEqual(images.first?.mediaType, attachedImage.mediaType)
            XCTAssertEqual(images.first?.base64, attachedImage.base64)
            XCTAssertEqual(turnId, token.clientTurnId)
        }
    }

#endif
