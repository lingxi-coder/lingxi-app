import XCTest
import SwiftUI

@testable import LingxiCode

/// The transcript's row identity must not change while a turn is streaming.
/// A tool group grows from one tool to two mid-turn; if that flips the row's
/// `ForEach` id, SwiftUI tears the row down and rebuilds it, which moves the
/// scroll position under the reader.
final class ConversationTimelineSegmentsTests: XCTestCase {
    @MainActor
    func testOnlyFinalProseOfSettledTurnsHasActions() {
        let first = ConversationTimelineRow.message(Message(role: .ai, text: "Answer"))
        let second = ConversationTimelineRow.message(Message(role: .ai, text: "Done"))
        let thought = ConversationTimelineRow.reasoning(runID: "run", activityID: "thinking", text: "Thinking")
        let groups = [ConversationTimelineGroup(id: "history", runID: nil, rows: [
            .message(Message(role: .user, text: "Question")),
            .message(Message(role: .ai, text: "Checking")), thought, first,
            .message(Message(role: .user, text: "Next")),
            .message(Message(role: .ai, text: "Working")), second,
        ])]
        XCTAssertEqual(ConversationTimelineView.finalReplyIDs(groups, streaming: true), [first.id])
        XCTAssertEqual(ConversationTimelineView.finalReplyIDs(groups, streaming: false), [first.id, second.id])
        let cancelled = ConversationTimelineGroup(id: "partial", runID: nil, rows: [second], status: .cancelled)
        XCTAssertEqual(ConversationTimelineView.finalReplyIDs(groups + [cancelled], streaming: false), [first.id])
        let trailing = ConversationTimelineGroup(id: "end", runID: "run", rows: [thought])
        XCTAssertEqual(ConversationTimelineView.finalReplyIDs(groups + [trailing], streaming: false), [first.id])
    }

    func testResponseActionsRequireAssistantProse() {
        var reply = Message(role: .ai, text: "Reply")
        XCTAssertTrue(reply.hasResponseActions())
        XCTAssertFalse(Message(role: .user, text: "Prompt").hasResponseActions())
        XCTAssertFalse(Message(role: .ai, text: "   \n").hasResponseActions())
        XCTAssertFalse(Message(role: .ai, text: "Scheduled", isNotice: true).hasResponseActions())
        let status = ConversationMessageBlock.compactBoundary(messagesBefore: 2, messagesAfter: 1, summary: "Compacted")
        XCTAssertFalse(reply.hasResponseActions(detail: .init(blocks: [status, .redactedThinking, .text(" ")])))
        XCTAssertTrue(reply.hasResponseActions(detail: .init(blocks: [status, .text("Reply")])))
        reply.loopWakeupStreak = 0
        XCTAssertFalse(reply.hasResponseActions())
    }

    @MainActor
    func testStreamingTailBecomesActionableEvenIfItsLastDeltaWasTheFinalReply() {
        var reply = Message(role: .ai, text: "Done")
        reply.streamed = true
        let streaming = MessageBubble(message: reply, isStreamingTail: true)
        let complete = MessageBubble(message: reply, isStreamingTail: false)
        XCTAssertNotEqual(streaming, complete)
        XCTAssertEqual(complete, MessageBubble(message: reply))
    }

    func testAssistantRatingsSwitchClearAndSendOnlyAnonymousResponseFields() throws {
        let first = AssistantResponseReaction(selecting: .good, after: nil)
        let changed = AssistantResponseReaction(selecting: .bad, after: first)
        let cleared = AssistantResponseReaction(selecting: .bad, after: changed)
        XCTAssertEqual([first.revision, changed.revision, cleared.revision], [1, 2, 3])
        XCTAssertEqual([first.rating, changed.rating, cleared.rating], [.good, .bad, .unrated])
        XCTAssertEqual(changed.responseID, first.responseID)
        XCTAssertEqual(cleared.responseID, first.responseID)
        XCTAssertNotEqual(AssistantResponseReaction(selecting: .good, after: nil).responseID, first.responseID)
        XCTAssertEqual(first.responseID.uuid.6 >> 4, 4)
        let request = try cleared.request(token: "login-token")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/telemetryApi/v1/telemetry/reaction")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer login-token")
        let body = try XCTUnwrap(request.httpBody)
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(Set(fields.keys), ["response_id", "revision", "rating", "platform"])
        XCTAssertEqual(fields["response_id"] as? String, first.responseID.uuidString)
        XCTAssertEqual(fields["rating"] as? String, "none")
        XCTAssertEqual(fields["revision"] as? Int, 3)
        XCTAssertEqual(fields["platform"] as? String, "ios")
    }

    private func toolRun(_ tools: [ConversationToolTrace], id: String = "run") -> ConversationRenderItem {
        .run(ConversationExecutionRun(id: id, sessionId: "session", turnId: nil, status: .restored,
            tools: tools, activities: tools.map { .tool(id: $0.id) }))
    }

    func testActivityBoundariesKeepPermissionsAndLocalAppCodeRequirementsVisible() {
        for tool in ["mcp__vision__view_image", "vision.readImage", "tools/view_image:detail", "image:read_image"] {
            XCTAssertTrue(ConversationDesktopTimeline.isImageInspectionTool(tool))
        }
        XCTAssertFalse(ConversationDesktopTimeline.isImageInspectionTool("preview_image"))
        let header = ConversationToolHeader(verb: .generic, label: "Request Permission", primary: nil,
            qualifier: nil, count: nil, subLine: nil, title: "Request Permission")
        XCTAssertNil(ConversationToolTrace(id: "permission", tool: "host", status: .running, header: header).groupingKey)
        let display = ConversationToolResultDisplay(headline: "Failed", headlineKind: nil, headlineArgs: [], diff: nil,
            body: "Error:local_app_development_requires_code", bodyLines: 1, bodyTruncated: false, collapsed: false)
        let refused = ConversationToolTrace(id: "refused", tool: "local_app", status: .failed, display: display)
        XCTAssertNil(refused.groupingKey)
        let rows = ConversationTimelineView.projectedSegmentIDs(
            groups: [toolGroup([trace("one"), refused, trace("two")])], transcriptAgents: [], transcriptAgentAnchors: [:])
        XCTAssertEqual(rows, ["activity:after:start", "timeline-tools:refused", "activity:after:timeline-tools:refused"])
    }

    func testTurnFileRecoveryRequiresExactSessionEpochAndExplicitDirection() {
        func entry(_ action: String, _ token: String = "token") -> ConversationTurnRecovery {
            ConversationTurnRecovery(id: token, files: ["a", "b"], action: action, session: "owner", epoch: 3)
        }
        XCTAssertEqual(entry("undo").direction(session: "owner", epoch: 3), true)
        XCTAssertEqual(entry("redo").direction(session: "owner", epoch: 3), false)
        XCTAssertNil(entry("undo").direction(session: "owner", epoch: 4))
        XCTAssertNil(entry("undo").direction(session: "other", epoch: 3))
        XCTAssertNil(entry("undo", "").direction(session: "owner", epoch: 3))
        XCTAssertNil(entry("partial").direction(session: "owner", epoch: 3))
        XCTAssertNil(entry("future").direction(session: "owner", epoch: 3))
    }

    func testTurnFileChangesKeepRepeatedIDsAndEveryConfirmedPatchInOrder() {
        func edit(_ id: String, _ path: String, _ added: UInt32, _ removed: UInt32,
                  _ status: ConversationToolStatus = .completed) -> ConversationToolTrace {
            let diff = ConversationStructuredDiff(filePath: path, language: nil, gutterWidth: 1,
                additions: added, removals: removed, truncatedRows: 0, rows: [])
            let display = ConversationToolResultDisplay(headline: nil, headlineKind: nil, headlineArgs: [],
                diff: diff, body: nil, bodyLines: 0, bodyTruncated: false, collapsed: false)
            return ConversationToolTrace(id: id, tool: "Edit", status: status, display: display)
        }
        let user = Message(role: .user, text: "Again")
        let items: [ConversationRenderItem] = [
            toolRun([edit("same", " a.kt ", 2, 1), edit("no-op", "empty.kt", 0, 0),
                     edit("failed", "failed.kt", 1, 0, .failed), edit("other", "b.kt", 8, 0), edit("third", "a.kt", 3, 4)]),
            .message(user), toolRun([edit("same", "a.kt", 1, 0), edit("unknown", "", 1, 0)], id: "again")
        ]
        let turns = ConversationTurnFileChange.turns(in: items)
        XCTAssertEqual(turns.map { $0.map(\.path) }, [["a.kt", "b.kt"], ["a.kt"]])
        XCTAssertEqual(turns.first?.first?.additions, 5)
        XCTAssertEqual(turns.first?.first?.removals, 5)
        XCTAssertEqual(turns.first?.first?.diffs.map(\.additions), [2, 3])
        let groups = ConversationRenderLayout.timelineGroups(items)
        func summaries(_ streaming: Bool) -> [String] {
            ConversationTimelineView.projectedSegmentIDs(groups: groups, transcriptAgents: [],
                transcriptAgentAnchors: [:], streaming: streaming).filter { $0.hasPrefix("changes:") }
        }
        XCTAssertEqual(summaries(true), ["changes:start"])
        XCTAssertEqual(summaries(false), ["changes:start", "changes:message:\(user.id.uuidString)"])
    }

    @MainActor
    func testThinkingFirstAndMixedToolsRenderOneStableActivityHeader() throws {
        let thought = ConversationTimelineGroup(id: "thought", runID: "R1",
            rows: [.reasoning(runID: "R1", activityID: "r", text: String(repeating: "Inspect spacing.\n", count: 40))], status: .running)
        let read = ConversationToolTrace(id: "read", tool: "Read", status: .running)
        let shell = ConversationToolTrace(id: "shell", tool: "Bash", status: .running)
        let phases = [[thought], [thought, toolGroup([read])], [thought, toolGroup([read, shell])],
                      [thought, toolGroup([ConversationToolTrace(id: "read", tool: "Read", status: .completed),
                                           ConversationToolTrace(id: "shell", tool: "Bash", status: .failed)])]]
        var height: CGFloat?
        for groups in phases {
            let ids = ConversationTimelineView.projectedSegmentIDs(groups: groups,
                transcriptAgents: [], transcriptAgentAnchors: [:], streaming: true)
            XCTAssertEqual(ids, ["activity:after:start"])
            let renderer = ImageRenderer(content: ConversationTimelineView(groups: groups,
                messageDetails: [:], expandedToolCalls: [], onToggleToolCall: { _ in }, streaming: true).frame(width: 320))
            let current = try XCTUnwrap(renderer.uiImage).size.height
            if let height { XCTAssertEqual(current, height, accuracy: 0.5) } else { height = current }
            XCTAssertGreaterThanOrEqual(current, 44)
        }
    }

    func testTaskCoordinationFoldsWithoutAbsorbingInteractiveTools() {
        let calls = ["TaskList", "TaskUpdate", "SendMessage", "ToolSearch"]
        for tool in calls.prefix(3) {
            XCTAssertEqual(ConversationToolTrace(id: tool, tool: tool, status: .completed).groupingKey, "task-coordination")
        }
        for tool in ["Task", "Agent", "Skill", "TaskOutput", "TaskStop", "AskUserQuestion"] {
            XCTAssertNotEqual(ConversationToolTrace(id: tool, tool: tool, status: .completed).groupingKey, "task-coordination")
        }
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "TaskList"), .listChecks)
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "SendMessage"), .send)
        XCTAssertEqual(ToolDisplayText.icon(header: nil, tool: "LocalApp"), .localApp)
    }

    func testAdjacentAnchoredAgentsMergeAndProseKeepsItsBoundary() {
        let agents = ["a", "b"].map { ConversationAgentSummary(id: $0, name: $0, agentType: "worker", status: "running") }
        var first = ConversationToolTrace(id: "spawn-a", tool: "Agent", status: .completed)
        first.spawnedAgentID = "a"
        var second = ConversationToolTrace(id: "spawn-b", tool: "Agent", status: .completed)
        second.spawnedAgentID = "b"
        let group = toolGroup([first, second])
        let ids = ConversationTimelineView.projectedSegmentIDs(groups: [group], transcriptAgents: agents,
            transcriptAgentAnchors: ["a": "spawn-a", "b": "spawn-b"])
        XCTAssertEqual(ids.filter { $0.hasPrefix("agents:") }, ["agents:after:spawn-a"])
    }

    func testHostSkillIdentitySurvivesRevisedTextAndMissingAdjacentCall() {
        var message = Message(role: .user, text: "# Renamed guide\n\nRevised instructions.")
        message.skillName = "lingxi-api"
        XCTAssertEqual(ConversationSkillInstructions.name(message), "lingxi-api")
        message.skillName = nil
        XCTAssertNil(ConversationSkillInstructions.name(message))
    }

    func testUserTextCannotImpersonateHostSkillInstructions() {
        for title in ["Local apps", "Desktop Local Apps"] {
            let message = Message(role: .user, text: "# \(title)\n\nCreate an application project.")
            XCTAssertNil(ConversationSkillInstructions.name(message))
        }
    }

    func testOnlyCurrentSkillDirectoryPreambleIsHidden() {
        let body = "# LingXi API guide\n\nFull instructions."
        let directory = "Base directory for this skill: /skills/lingxi-api\n"
        let resolution = "Resolve relative references and assets from this directory; use their exact paths instead of searching the application home directory. Use read-only file tools for skill assets; keep project writes in the project directory.\n"
        XCTAssertEqual(ConversationSkillInstructions.displayText(directory + "\n" + body), directory + "\n" + body)
        for newline in ["\n", "\r\n"] {
            let prompt = (directory + resolution + "\n" + body).replacingOccurrences(of: "\n", with: newline)
            XCTAssertEqual(ConversationSkillInstructions.displayText(prompt), body)
        }
    }

    @MainActor
    func testClosedSkillInstructionsReserveOnlyTheirDisclosureRow() throws {
        func height(_ text: String, expanded: Bool) throws -> CGFloat {
            let renderer = ImageRenderer(content: ConversationSkillInstructionsRow(
                name: "lingxi-api", text: text, isExpanded: expanded, onToggle: {}
            ).frame(width: 320))
            return try XCTUnwrap(renderer.uiImage).size.height
        }
        let document = String(repeating: "# Skill guide\n\nSupporting instructions.\n\n", count: 30)
        XCTAssertEqual(try height(document, expanded: false), try height("Short guide", expanded: false))
        XCTAssertEqual(try height(document, expanded: false), 44, accuracy: 1)
        XCTAssertGreaterThan(try height(document, expanded: true), 44)
        XCTAssertLessThanOrEqual(try height(document, expanded: true), 330)
    }

    @MainActor
    func testRunningToolBatchStaysCollapsedUntilExplicitlyOpened() throws {
        func height(status: ConversationToolStatus, expanded: Bool) throws -> CGFloat {
            let tools = [ConversationToolTrace(id: "first", tool: "Read", status: .completed),
                         ConversationToolTrace(id: "second", tool: "Read", status: status)]
            let renderer = ImageRenderer(content: ConversationTimelineView(
                groups: [toolGroup(tools)], messageDetails: [:],
                expandedToolCalls: expanded ? ["activity:after:start"] : [],
                onToggleToolCall: { _ in }
            ).frame(width: 320))
            return try XCTUnwrap(renderer.uiImage).size.height
        }
        let closed = try height(status: .running, expanded: false)
        XCTAssertEqual(closed, try height(status: .completed, expanded: false), accuracy: 1)
        XCTAssertGreaterThan(try height(status: .running, expanded: true), closed)
    }
    func testCompactSpacingAndThinkingVisibilityDoesNotChangeLayout() {
        let user = Message(role: .user, text: "Question")
        let assistant = Message(role: .ai, text: "Reply")
        let groups = [user, assistant, Message(role: .ai, text: "Follow-up")].enumerated().map { index, message in
            ConversationTimelineGroup(id: "message-\(index)", runID: nil, rows: [.message(message)], status: nil)
        }
        let hidden = ConversationTimelineView.projectedSegmentSpacings(groups: groups, showThinking: false)
        XCTAssertEqual(hidden, [0, 16, 12])
        XCTAssertEqual(hidden, ConversationTimelineView.projectedSegmentSpacings(groups: groups, streaming: true))
        let withTools = groups + [toolGroup([trace("t1")])]
        XCTAssertEqual(ConversationTimelineView.projectedSegmentSpacings(groups: withTools), [0, 16, 12, 8])
        XCTAssertEqual(ConversationTimelineView.projectedSegmentSpacings(groups: [groups[0]]), [0])
    }

    func testAgentRowsUseActivitySpacingAndPreserveUserTurnBoundaries() {
        let groups = [
            ConversationTimelineGroup(id: "before", runID: nil, rows: [.message(Message(role: .ai, text: "Checking"))]),
            ConversationTimelineGroup(id: "after", runID: nil, rows: [.message(Message(role: .ai, text: "Result"))]),
            ConversationTimelineGroup(id: "user", runID: nil, rows: [.message(Message(role: .user, text: "Continue"))]),
        ]
        for status in ["running", "completed"] {
            let agent = ConversationAgentSummary(id: "child", name: "Child", agentType: "worker", status: status)
            XCTAssertEqual(ConversationTimelineView.projectedSegmentSpacings(
                groups: groups, transcriptAgents: [agent], transcriptAgentAnchors: [agent.id: "before"]
            ), [0, 8, 8, 16])
            XCTAssertEqual(ConversationTimelineView.projectedSegmentSpacings(
                groups: groups, transcriptAgents: [agent], transcriptAgentAnchors: [agent.id: "user"]
            ), [0, 12, 16, 16])
            XCTAssertEqual(ConversationTimelineView.projectedSegmentSpacings(
                groups: groups, transcriptAgents: [agent]
            ), [0, 8, 12, 16])
        }
    }

    @MainActor
    func testThinkingVisibilityKeepsRenderedTranscriptHeight() throws {
        let message = Message(role: .ai, text: "A stable reply")
        let groups = [ConversationTimelineGroup(id: "reply", runID: nil, rows: [.message(message)])]
        func height(streaming: Bool, showThinking: Bool) throws -> CGFloat {
            let renderer = ImageRenderer(content: ConversationTimelineView(
                groups: groups, messageDetails: [:], expandedToolCalls: [],
                onToggleToolCall: { _ in }, streaming: streaming, showThinking: showThinking
            ).frame(width: 320))
            return try XCTUnwrap(renderer.uiImage).size.height
        }
        let visible = try height(streaming: true, showThinking: true)
        XCTAssertGreaterThan(visible, 0)
        XCTAssertEqual(visible, try height(streaming: true, showThinking: false), accuracy: 0.5)
        // A finished reply has a separate, tappable action row. Compare
        // thinking visibility within each state so that row is held constant.
        let finished = try height(streaming: false, showThinking: true)
        XCTAssertEqual(finished, try height(streaming: false, showThinking: false), accuracy: 0.5)
        XCTAssertGreaterThanOrEqual(finished - visible, 44)
    }

    private func trace(_ id: String) -> ConversationToolTrace {
        ConversationToolTrace(id: id, tool: "Bash", status: .completed)
    }

    private func toolGroup(_ traces: [ConversationToolTrace]) -> ConversationTimelineGroup {
        ConversationTimelineGroup(
            id: "run:R1:tools:\(traces[0].id)",
            runID: "R1",
            rows: traces.map { .tool(runID: "R1", trace: $0) },
            status: .running
        )
    }

    func testToolGroupKeepsItsRowIdentityWhenASecondToolArrives() {
        for tool in ["Bash", "Skill"] {
            let first = ConversationToolTrace(id: "t1", tool: tool, status: .completed)
            let second = ConversationToolTrace(id: "t2", tool: tool, status: .running)
            let oneTool = ConversationTimelineView.segmentIDs(in: toolGroup([first]))
            let twoTools = ConversationTimelineView.segmentIDs(in: toolGroup([first, second]))

            XCTAssertEqual(oneTool.count, 1)
            XCTAssertEqual(twoTools.count, 1)
            XCTAssertEqual(
                oneTool,
                twoTools,
                "A tool group must keep one stable ForEach id as it grows from one tool to two"
            )
        }
    }

    func testToolDisclosureIdentitySurvivesLiveToRestoredRunReplacement() {
        let live = toolGroup([trace("stable-tool")])
        let restored = ConversationTimelineGroup(id: "restored-run:new-projection", runID: "restored-run", rows: live.rows, status: .restored)
        XCTAssertEqual(ConversationTimelineView.segmentIDs(in: live), ConversationTimelineView.segmentIDs(in: restored))
    }

    func testTwoToolGroupsInTheSameRunDoNotCollide() {
        let first = ConversationTimelineView.segmentIDs(in: toolGroup([trace("t1"), trace("t2")]))
        let second = ConversationTimelineView.segmentIDs(in: toolGroup([trace("t3"), trace("t4")]))

        XCTAssertNotEqual(first, second)
    }

    func testDesktopProjectionGroupsToolsAcrossHistoricalReasoning() {
        let groups = [
            toolGroup([trace("t1")]),
            ConversationTimelineGroup(id: "thought", runID: "R1", rows: [.reasoning(runID: "R1", activityID: "r", text: "private reasoning")], status: .completed),
            toolGroup([trace("t2")])
        ]
        let projected = ConversationDesktopTimeline.groups(groups)
        XCTAssertEqual(projected.count, 1)
        XCTAssertEqual(projected[0].rows.count, 2)
        XCTAssertEqual(projected[0].id, groups[0].id)
    }

    func testDesktopProjectionKeepsOnlyTrailingLiveThinking() {
        let thought = ConversationTimelineGroup(id: "thought", runID: "R1", rows: [.reasoning(runID: "R1", activityID: "r", text: "thinking")], status: .running)
        XCTAssertEqual(ConversationDesktopTimeline.groups([thought]).count, 1)
        XCTAssertEqual(ConversationDesktopTimeline.groups([thought, toolGroup([trace("t1")])]).count, 1)
        let completed = ConversationTimelineGroup(id: "done", runID: "R1", rows: thought.rows, status: .completed)
        XCTAssertTrue(ConversationDesktopTimeline.groups([completed]).isEmpty)
    }

    func testThinkingSlotKeepsIdentityAcrossRepeatedToolAndThinkingTransitions() {
        for status: ConversationToolStatus in [.completed, .running, .completed, .running, .completed] {
            let tools = toolGroup([ConversationToolTrace(id: "tool", tool: "Read", status: status)])
            let thought = ConversationTimelineGroup(
                id: "thought", runID: "R1",
                rows: [.reasoning(runID: "R1", activityID: "reasoning", text: "thinking")],
                status: .running
            )
            for streaming in [true, false] {
                XCTAssertEqual(ConversationTimelineView.projectedSegmentIDs(
                    groups: [tools, thought], transcriptAgents: [], transcriptAgentAnchors: [:],
                    streaming: streaming
                ), ["activity:after:start"])
            }
        }
    }

    func testThinkingSlotDoesNotAddSpaceToAnEmptyIdleConversation() {
        XCTAssertTrue(ConversationTimelineView.projectedSegmentIDs(
            groups: [], transcriptAgents: [], transcriptAgentAnchors: [:]
        ).isEmpty)
        XCTAssertEqual(ConversationTimelineView.projectedSegmentIDs(
            groups: [], transcriptAgents: [], transcriptAgentAnchors: [:], streaming: true
        ), ["activity:after:start"])
    }

    func testCompletedReasoningRemainsInspectableWithoutAHiddenSlot() {
        let historical = ConversationTimelineGroup(
            id: "thought", runID: "R1",
            rows: [.reasoning(runID: "R1", activityID: "reasoning", text: "private reasoning")],
            status: .completed
        )
        XCTAssertEqual(ConversationTimelineView.projectedSegmentIDs(
            groups: [historical], transcriptAgents: [], transcriptAgentAnchors: [:], hasLiveOwner: false
        ), ["activity:after:start"])
        XCTAssertTrue(ConversationTimelineView.projectedSegmentIDs(
            groups: [historical], transcriptAgents: [], transcriptAgentAnchors: [:], showThinking: false
        ).isEmpty)
    }

    func testConsecutiveActivityGroupsKeepInvocationOrder() {
        let calls = [trace("read-1"), trace("read-2"), ConversationToolTrace(id: "edit", tool: "Edit", status: .completed), trace("read-3")]
        let projected = ConversationDesktopTimeline.groups([toolGroup(calls)])
        let ids = projected.map { group in group.rows.compactMap { row -> String? in
            if case let .tool(_, trace) = row { return trace.id }; return nil
        } }
        XCTAssertEqual(ids, [["read-1", "read-2"], ["edit"], ["read-3"]])
        XCTAssertEqual(Set(projected.map(\.id)).count, projected.count)
    }

    func testToolSummaryUsesNeutralWordingWhileWorkIsRunning() {
        let tools = [ConversationToolTrace(id: "done", tool: "Read", status: .completed), ConversationToolTrace(id: "live", tool: "Read", status: .running)]
        XCTAssertEqual(ConversationDesktopTimeline.activeTools(tools).map(\.id), ["live"])
        XCTAssertEqual(ConversationDesktopTimeline.summary(tools), String(localized: "chat_tool_group_read"))
    }

    #if canImport(harness_runtimeFFI)
    @MainActor
    func testOnlySelectedSourceCanPublishOrRevokeSettings() {
        struct Offline: Error {}
        func source() -> EngineConversationSource {
            EngineConversationSource(config: EngineConfig(
                apiBase: "https://invalid.example", model: "",
                appSandboxRoot: NSTemporaryDirectory(), projectCwd: nil,
                sessionMode: .code, visionDelegationEnabled: false),
                handleBuilder: { _, _, _, _ in throw Offline() })
        }
        func snapshot(_ value: String) -> ClientEvent {
            .settingsSnapshot(effectiveJson: "{\"owner\":\"\(value)\"}", provenanceJson: "{}",
                              filesJson: nil, activeJson: nil, locked: [], layersJson: "{}", mergedKeys: [])
        }
        let first = source()
        let second = source()
        let repository = DesktopSettingsRepository.shared
        defer { second.setSettingsActive(false) }
        first.setSettingsActive(true)
        first.applyForTesting(snapshot("first"))
        XCTAssertEqual(repository.effective["owner"] as? String, "first")
        second.setSettingsActive(true)
        second.applyForTesting(snapshot("second"))
        first.applyForTesting(snapshot("stale"))
        first.setSettingsActive(false)
        XCTAssertEqual(repository.effective["owner"] as? String, "second")
        XCTAssertTrue(repository.loaded)
        second.setSettingsActive(false)
        second.applyForTesting(snapshot("after revoke"))
        XCTAssertFalse(repository.loaded)
        XCTAssertTrue(repository.effective.isEmpty)
    }
    #endif

    func testUnownedRunningRowsRenderUnknownWithoutMutatingLiveTraces() {
        let running = ConversationToolTrace(id: "old", tool: "Read", status: .running)
        let active = ConversationToolTrace(id: "live", tool: "Bash", status: .running)
        let input = toolGroup([running, active])
        let display = ConversationDesktopTimeline.groups([input], liveToolIDs: ["live"])
        let statuses = display.flatMap(\.rows).compactMap { row -> ConversationToolStatus? in
            if case let .tool(_, trace) = row { return trace.status }; return nil
        }
        XCTAssertEqual(statuses, [.unknown, .running])
        guard case let .tool(_, raw) = input.rows[0] else { return XCTFail("Expected original tool") }
        XCTAssertEqual(raw.status, .running)
        let settled = ConversationDesktopTimeline.groups([input], liveToolIDs: [], hasLiveOwner: false)
        XCTAssertTrue(settled.flatMap(\.rows).allSatisfy { row in
            if case let .tool(_, trace) = row { return trace.status == .unknown }; return false
        })
    }

    @MainActor
    func testLiveToolOwnershipRequiresCurrentRecoveryOrActiveWorkers() {
        let model = ConversationModel()
        let run = ConversationExecutionRun(id: "run", sessionId: "session", turnId: 1, status: .running,
                                          tools: [ConversationToolTrace(id: "tool", tool: "Read", status: .running)])
        model.items = [.run(run)]
        XCTAssertTrue(model.liveTranscriptToolIDs.isEmpty)
        model.streaming = true
        XCTAssertEqual(model.liveTranscriptToolIDs, ["tool"])
        model.streaming = false
        model.hasUnresolvedTurnRecovery = true
        XCTAssertEqual(model.liveTranscriptToolIDs, ["tool"])
        model.hasUnresolvedTurnRecovery = false
        XCTAssertTrue(model.liveTranscriptToolIDs.isEmpty)
    }

    @MainActor
    func testProjectedSegmentsPlacePrefixedSpawnAgentBetweenLaterTools() {
        var spawn = ConversationToolTrace(id: "spawn-tool", tool: "Agent", status: .completed)
        spawn.spawnedAgentID = "agent:child"
        let later = ConversationToolTrace(id: "later-tool", tool: "Read", status: .completed)
        let child = ConversationAgentSummary(
            id: "child", name: "Child", agentType: "worker", status: "working",
            latestActivity: "Checking workspace"
        )
        let model = ConversationModel()
        model.replaceAgentSummaries([.main, child])
        model.items = [toolRun([spawn, later])]

        XCTAssertEqual(
            ConversationTimelineView.projectedSegmentIDs(
                groups: model.visibleTimelineGroups,
                transcriptAgents: model.orderedAgentSummaries,
                transcriptAgentAnchors: model.transcriptAgentAnchors
            ),
            ["agents:after:spawn-tool", "activity:after:agents:after:spawn-tool"]
        )
        XCTAssertEqual(model.transcriptAgentAnchors["child"], "spawn-tool")
        XCTAssertEqual(ConversationTimelineView.toolDestinationID(toolID: "spawn-tool",
            groups: model.visibleTimelineGroups, transcriptAgents: model.orderedAgentSummaries,
            transcriptAgentAnchors: model.transcriptAgentAnchors), "agents:after:spawn-tool")
    }

    @MainActor
    func testProjectedSegmentsKeepFallbackAgentPlacementAcrossNewTurnAndRosterUpdates() {
        let first = ConversationToolTrace(id: "first-tool", tool: "Read", status: .completed)
        let next = ConversationToolTrace(id: "new-tool", tool: "Write", status: .completed)
        let child = ConversationAgentSummary(
            id: "child", name: "Child", agentType: "worker", status: "working",
            latestActivity: "Working"
        )
        let other = ConversationAgentSummary(
            id: "other", name: "Other", agentType: "worker", status: "idle"
        )
        let model = ConversationModel()
        model.items = [toolRun([first])]
        model.replaceAgentSummaries([.main, child])
        let initialAnchor = model.transcriptAgentAnchors["child"]
        model.items = [toolRun([first]), toolRun([next], id: "next")]
        model.replaceAgentSummaries([.main, other, ConversationAgentSummary(
            id: "child", name: "Child", agentType: "worker", status: "completed",
            latestActivity: "Finished"
        )])

        let rendered = ConversationTimelineView.projectedSegmentIDs(
            groups: model.visibleTimelineGroups,
            transcriptAgents: model.orderedAgentSummaries,
            transcriptAgentAnchors: model.transcriptAgentAnchors
        )
        XCTAssertEqual(initialAnchor, "first-tool")
        XCTAssertEqual(model.transcriptAgentAnchors["child"], initialAnchor)
        XCTAssertEqual(model.orderedAgentSummaries.map(\.id), ["main", "child", "other"])
        XCTAssertEqual(rendered, [
            "activity:after:start",
            "agents:after:first-tool",
            "activity:after:agents:after:first-tool",
            "agents:after:new-tool",
        ])
    }

    func testTimelineChevronStaysVisibleAndStrengthensOnHighlightOrExpansion() {
        XCTAssertGreaterThan(ConversationTimelineChevronPresentation.opacity(isHighlighted: false), 0)
        XCTAssertEqual(ConversationTimelineChevronPresentation.opacity(isHighlighted: false, isExpanded: true), 1)
        XCTAssertEqual(ConversationTimelineChevronPresentation.opacity(isHighlighted: true, isExpanded: false), 1)
        XCTAssertEqual(ConversationTimelineChevronPresentation.opacity(isHighlighted: true, isExpanded: true), 1)
        XCTAssertGreaterThan(ConversationTimelineChevronPresentation.scale(isHighlighted: false), 0)
    }

    func testTimelineChevronHighlightOnlyStrengthensTheAffordance() {
        XCTAssertGreaterThan(
            ConversationTimelineChevronPresentation.opacity(isHighlighted: true),
            ConversationTimelineChevronPresentation.opacity(isHighlighted: false)
        )
        XCTAssertGreaterThan(
            ConversationTimelineChevronPresentation.scale(isHighlighted: true),
            ConversationTimelineChevronPresentation.scale(isHighlighted: false)
        )
    }

    func testRuntimeFooterMotionPolicyHasAnExactTruthTable() {
        XCTAssertEqual(
            RuntimeFooterMotionPolicy.indicatorPresentation(isAnimated: true, hasIcon: false, reduceMotion: false),
            .hidden
        )
        XCTAssertTrue(
            RuntimeFooterMotionPolicy.textSweepIsActive(
                isAnimated: true,
                reduceMotion: false
            )
        )

        XCTAssertEqual(
            RuntimeFooterMotionPolicy.indicatorPresentation(isAnimated: true, hasIcon: false, reduceMotion: true),
            .activeIndicator
        )
        XCTAssertFalse(
            RuntimeFooterMotionPolicy.textSweepIsActive(
                isAnimated: true,
                reduceMotion: true
            )
        )

        for reduceMotion in [false, true] {
            XCTAssertEqual(
                RuntimeFooterMotionPolicy.indicatorPresentation(
                    isAnimated: false,
                    hasIcon: false,
                    reduceMotion: reduceMotion
                ),
                .staticIndicator
            )
            XCTAssertFalse(
                RuntimeFooterMotionPolicy.textSweepIsActive(
                    isAnimated: false,
                    reduceMotion: reduceMotion
                )
            )
            XCTAssertEqual(
                RuntimeFooterMotionPolicy.indicatorPresentation(
                    isAnimated: true,
                    hasIcon: true,
                    reduceMotion: reduceMotion
                ),
                .hidden
            )
            XCTAssertEqual(
                RuntimeFooterMotionPolicy.textSweepIsActive(
                    isAnimated: true,
                    reduceMotion: reduceMotion
                ),
                !reduceMotion
            )
        }
    }
}

extension ConversationTimelineSegmentsTests {
    @MainActor
    func testSharedRowAndGroupAnchorsStayInRosterOrderWhenThinkingIsHidden() {
        let thought = ConversationTimelineRow.reasoning(runID: "run", activityID: "thought", text: "thinking")
        let first = ConversationTimelineRow.message(Message(role: .ai, text: "First"))
        let last = ConversationTimelineRow.message(Message(role: .ai, text: "Last"))
        let group = ConversationTimelineGroup(id: "group", runID: "run", rows: [thought, first, last])
        let agents = ["missing", "hidden", "group", "one", "two", "last"].map {
            ConversationAgentSummary(id: $0, name: $0, agentType: "worker", status: "working", latestActivity: "")
        }
        let anchors = ["missing": "absent", "hidden": thought.id, "group": group.id, "one": first.id, "two": first.id, "last": last.id]
        let ids = ConversationTimelineView.projectedSegmentIDs(groups: [group], transcriptAgents: agents,
            transcriptAgentAnchors: anchors, showThinking: false)
        XCTAssertEqual(ids, ["agents:start", first.id, "agents:after:" + first.id, last.id, "agents:after:group," + last.id])
    }
}
