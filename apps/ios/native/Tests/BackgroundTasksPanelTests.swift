// BackgroundTasksPanelTests.swift — the pinned tasks panel's data feed.
//
// Drives synthetic `ClientEvent.taskRow` / `.taskStatusChanged` through
// `EngineConversationSource.apply` (the `applyForTesting` seam) and asserts
// the upsert semantics the panel renders from: out-of-turn delivery, row
// backfill of a push-first id, and status transitions in place. Hermetic —
// no engine handle is ever built.

import XCTest

@testable import LingxiCode

#if canImport(harness_runtimeFFI)
    import harness_runtimeFFI
#endif

#if canImport(harness_runtimeFFI)

    @MainActor
    final class BackgroundTasksPanelTests: XCTestCase {
        private func makeSource() -> EngineConversationSource {
            let config = EngineConfig(
                apiBase: "https://api.anthropic.com",
                model: "",
                appSandboxRoot: NSTemporaryDirectory(),
                                sessionMode: .code,
visionDelegationEnabled: true
            )
            return EngineConversationSource(config: config)
        }

        private func row(
            id: String,
            status: TaskStatusDto,
            taskType: String = "local_bash",
            description: String = "build project",
            error: String? = nil
        ) -> TaskRowDto {
            TaskRowDto(
                taskId: id,
                taskType: taskType,
                status: status,
                description: description.clientTextDto,
                startedAtMs: nil,
                error: error,
                stage: nil
            )
        }

        func testTaskOutputMergesPartialLinesAndResetsAfterGaps() {
            let first = TaskOutputSnapshot(content: "one\ntw", totalLines: 2, truncated: false)
            XCTAssertEqual(first.nextOffset, 1)
            let next = TaskOutputSnapshot(content: "two\nthree", totalLines: 3, truncated: false, previous: first)
            XCTAssertEqual(next.content, "one\ntwo\nthree")
            XCTAssertEqual(TaskOutputSnapshot(content: "three", totalLines: 3, truncated: false, previous: next), next)
            let missing = TaskOutputSnapshot(content: "unknown", totalLines: 9, truncated: false, previous: next)
            XCTAssertTrue(missing.truncated)
            XCTAssertEqual(missing.nextOffset, 0)
            XCTAssertEqual(missing.content, "unknown")
            let suffix = String(repeating: "a", count: 256 * 1024 - 1)
            let bounded = TaskOutputSnapshot(content: "🙂" + suffix, totalLines: 1, truncated: false)
            XCTAssertTrue(bounded.truncated)
            XCTAssertEqual(bounded.content, suffix)
        }

        func testReopeningInspectorDrainsCancelledReadBeforeStartingNewOffset() async {
            let source = makeSource()
            source.applyForTesting(.taskRow(task: row(id: "a", status: .running)))
            var offsets: [UInt64] = []
            source.setCommandSubmitterForTesting { command in
                if case .taskOutput(_, let offset) = command { offsets.append(offset) }
            }
            let prior = TaskOutputSnapshot(content: "one\ntw", totalLines: 2, truncated: false)
            let closed = Task { await source.readTaskOutput("a", previous: prior) }
            for _ in 0..<100 where offsets.isEmpty { await Task.yield() }
            closed.cancel()
            _ = await closed.value
            let reopened = Task { await source.readTaskOutput("a", previous: nil) }
            await Task.yield()
            XCTAssertEqual(offsets, [1])
            source.applyForTesting(.taskOutputChunk(taskId: "a", content: "stale", totalLines: 2, truncated: false))
            for _ in 0..<100 where offsets.count < 2 { await Task.yield() }
            XCTAssertEqual(offsets, [1, 0])
            source.applyForTesting(.taskOutputChunk(taskId: "a", content: "fresh", totalLines: 1, truncated: false))
            let page = await reopened.value
            XCTAssertEqual(page?.content, "fresh")
        }

        func testInspectorAcceptsOnlyRequestedTaskAndStopsOnlyLiveWork() async throws {
            let source = makeSource()
            source.applyForTesting(.taskRow(task: row(id: "a", status: .running)))
            var stops = 0
            source.setCommandSubmitterForTesting { [weak source] command in
                switch command {
                case .taskOutput(let id, let offset):
                    XCTAssertEqual(id, "a")
                    XCTAssertEqual(offset, 1)
                    source?.applyForTesting(.taskOutputChunk(taskId: "b", content: "unrelated", totalLines: 2, truncated: false))
                    source?.applyForTesting(.taskOutputChunk(taskId: "a", content: "two", totalLines: 2, truncated: false))
                case .taskStop(let id):
                    XCTAssertEqual(id, "a")
                    stops += 1
                case .taskList: break
                default: XCTFail("Unexpected command")
                }
            }
            let first = TaskOutputSnapshot(content: "one\ntw", totalLines: 2, truncated: false)
            let output = await source.readTaskOutput("a", previous: first)
            XCTAssertEqual(output?.content, "one\ntwo")
            try await source.stopBackgroundTask("a")
            source.applyForTesting(.taskRow(task: row(id: "a", status: .completed)))
            do {
                try await source.stopBackgroundTask("a")
                XCTFail("Must not stop completed work")
            } catch is CancellationError {}
            XCTAssertEqual(stops, 1)
        }

        func testOnlyCorrelatedCompleteListsRetireMissingTasksAndRetainLivePatches() async throws {
            let source = makeSource()
            var requestID: String?
            let firstRequest = expectation(description: "first task list")
            let secondRequest = expectation(description: "second task list")
            source.setCommandSubmitterForTesting { command in
                if case let .taskList(_, id) = command {
                    let received = requestID == nil ? firstRequest : secondRequest
                    requestID = id
                    received.fulfill()
                }
            }
            source.applyForTesting(.taskRow(task: row(id: "old", status: .running)))
            source.refreshBackgroundTasks()
            await fulfillment(of: [firstRequest], timeout: 2)
            let failed = try XCTUnwrap(requestID)
            source.applyForTesting(.taskListComplete(requestId: "stale", activeCount: 0, error: nil))
            source.applyForTesting(.taskListComplete(requestId: failed, activeCount: 0, error: "unavailable"))
            XCTAssertEqual(source.model.backgroundTasks.map(\.id), ["old"])
            source.refreshBackgroundTasks()
            await fulfillment(of: [secondRequest], timeout: 2)
            let current = try XCTUnwrap(requestID)
            XCTAssertNotEqual(failed, current)
            source.applyForTesting(.taskLifecycle(eventJson: #"{"type":"system","subtype":"task_started","task_id":"new","task_type":"local_agent","description":"check"}"#))
            source.applyForTesting(.taskListComplete(requestId: current, activeCount: 0, error: nil))
            XCTAssertEqual(source.model.backgroundTasks.map(\.id), ["new"])
            source.applyForTesting(.taskLifecycle(eventJson: #"{"type":"system","subtype":"task_updated","task_id":"new","patch":{"status":"completed"}}"#))
            source.applyForTesting(.taskLifecycle(eventJson: "invalid"))
            XCTAssertEqual(source.model.backgroundTasks.first?.status, .completed)
            XCTAssertEqual(source.model.backgroundTasks.first?.descriptionText, "check")
        }

        func testOnlyLocalAgentAcceptsHumanTaskMessageAndPreservesInput() async throws {
            let source = makeSource()
            var sent: [String] = []
            source.setCommandSubmitterForTesting { command in
                switch command {
                case let .taskMessage(id, message):
                    XCTAssertEqual(id, "a")
                    sent.append(message)
                case .taskList: break
                default: XCTFail("Unexpected command")
                }
            }
            source.applyForTesting(.taskRow(task: row(id: "a", status: .running, taskType: "local_agent")))
            source.applyForTesting(.taskRow(task: row(id: "b", status: .running)))
            XCTAssertFalse(source.canMessageTask("b"))
            XCTAssertFalse(source.canMessageTask("missing"))
            do {
                try await source.sendTaskMessage("a", message: " \n")
                XCTFail("Blank messages must be rejected")
            } catch is CancellationError {}
            try await source.sendTaskMessage("a", message: "  continue\nnext line")
            XCTAssertEqual(sent, ["  continue\nnext line"])
        }

        func testTaskRowOutsideATurnSeedsThePanel() {
            let source = makeSource()
            XCTAssertFalse(source.model.streaming, "precondition: no turn is in flight")

            source.applyForTesting(.taskRow(task: row(id: "wmo6xnbac", status: .running)))

            XCTAssertEqual(source.model.backgroundTasks.map(\.id), ["wmo6xnbac"])
            XCTAssertEqual(source.model.backgroundTasks.first?.status, .running)
            XCTAssertEqual(
                source.model.backgroundTasks.first?.descriptionText,
                "build project"
            )
        }

        func testPausedTaskIsNotTerminal() {
            let source = makeSource()

            source.applyForTesting(.taskRow(task: row(id: "wmo6xnbac", status: .paused)))

            XCTAssertEqual(source.model.backgroundTasks.map(\.id), ["wmo6xnbac"])
            XCTAssertEqual(source.model.backgroundTasks.first?.status, .paused)
            XCTAssertFalse(source.model.backgroundTasks.first?.status.isTerminal ?? true)
        }

        func testOnlyFailedBackgroundTasksNeedAttention() throws {
            let source = makeSource()
            source.applyForTesting(.taskRow(task: row(id: "build", status: .running)))
            let running = try XCTUnwrap(source.model.backgroundTasks.first)
            XCTAssertTrue(ExecutionStatusPanel.visibleGroups(agents: [.main], tasks: [running], todos: []).isEmpty)

            source.applyForTesting(.taskRow(task: row(
                id: "build", status: .failed, error: "invalid design JSON"
            )))
            let failed = try XCTUnwrap(source.model.backgroundTasks.first)
            XCTAssertEqual(failed.errorText, "invalid design JSON")
            XCTAssertEqual(ExecutionStatusPanel.visibleGroups(agents: [.main], tasks: [failed], todos: []), [.failedTasks])
        }

        /// A status push for an id the panel has never seen inserts a
        /// placeholder row (bare id) instead of being dropped; the later
        /// `TaskRow` backfills the description WITHOUT resetting the newer
        /// status.
        func testPushFirstIdGetsAPlaceholderThenBackfills() {
            let source = makeSource()

            source.applyForTesting(.taskStatusChanged(
                taskId: "wmo6xnbac", status: .running, originSessionId: nil, error: nil
            ))
            XCTAssertEqual(source.model.backgroundTasks.map(\.id), ["wmo6xnbac"])
            XCTAssertEqual(source.model.backgroundTasks.first?.descriptionText, "")

            source.applyForTesting(.taskRow(task: row(id: "wmo6xnbac", status: .running)))
            XCTAssertEqual(source.model.backgroundTasks.count, 1, "row upserts, never duplicates")
            XCTAssertEqual(
                source.model.backgroundTasks.first?.descriptionText,
                "build project"
            )
        }

        func testTaskStatusPushRejectsAnotherSessionTask() {
            let source = makeSource()
            source.model.activeSessionId = "session-b"

            source.applyForTesting(.taskStatusChanged(
                taskId: "job-a",
                status: .running,
                originSessionId: "session-a", error: nil
            ))
            XCTAssertTrue(source.model.backgroundTasks.isEmpty)

            source.applyForTesting(.taskStatusChanged(
                taskId: "job-b",
                status: .running,
                originSessionId: "session-b", error: nil
            ))
            XCTAssertEqual(source.model.backgroundTasks.map(\.id), ["job-b"])
        }

        /// r3-failure-paths-07 — a failed task must reach the user as
        /// "<what it was> failed: <why>", never as a bare 9-char id.
        func testFailedTaskNoticeNamesTheAppAndTheReason() {
            let source = makeSource()
            source.applyForTesting(.taskRow(task: row(
                id: "wmo6xnbac",
                status: .running,
                description: "Create app \u{201C}Recipe Box\u{201D}"
            )))

            source.applyForTesting(.taskStatusChanged(
                taskId: "wmo6xnbac",
                status: .failed,
                originSessionId: nil,
                error: "step 2 `build` exited 1"
            ))

            let notices: [ConversationExecutionNotice] = source.model.items.compactMap {
                if case let .notice(notice) = $0 { return notice }
                return nil
            }
            // Vacuity guard: without a notice the two assertions below would
            // pass over an empty collection.
            XCTAssertEqual(notices.count, 1, "the failure must produce exactly one notice")
            XCTAssertTrue(
                notices[0].text.contains("Create app \u{201C}Recipe Box\u{201D}"),
                "the notice names the task, not the id: \(notices[0].text)"
            )
            XCTAssertTrue(
                notices[0].text.contains("step 2 `build` exited 1"),
                "the notice names the reason: \(notices[0].text)"
            )
            XCTAssertFalse(
                notices[0].text.contains("wmo6xnbac"),
                "the bare id is the fallback, not the label: \(notices[0].text)"
            )
            XCTAssertEqual(
                source.model.backgroundTasks.first?.errorText,
                "step 2 `build` exited 1",
                "the panel row keeps the reason for a user who left the session"
            )
        }

        /// The other half of r3-failure-paths-07: a `TaskRow` refresh — the
        /// only surface reached when the push was dropped for a non-active
        /// origin session — still carries the reason onto the panel.
        func testTaskRowBackfillsTheFailureReasonWithoutAPush() {
            let source = makeSource()
            source.applyForTesting(.taskRow(task: row(
                id: "wmo6xnbac",
                status: .failed,
                description: "Create app \u{201C}Recipe Box\u{201D}",
                error: "step 2 `build` exited 1"
            )))
            XCTAssertEqual(
                source.model.backgroundTasks.first?.errorText,
                "step 2 `build` exited 1"
            )
        }

        /// Status transitions update the row in place, and the terminal
        /// transition still appends the completion notice the transcript
        /// shows today.
        func testStatusTransitionUpdatesInPlaceAndKeepsTheTerminalNotice() {
            let source = makeSource()
            source.applyForTesting(.taskRow(task: row(id: "wmo6xnbac", status: .pending)))

            source.applyForTesting(.taskStatusChanged(
                taskId: "wmo6xnbac", status: .running, originSessionId: nil, error: nil
            ))
            XCTAssertEqual(source.model.backgroundTasks.first?.status, .running)

            source.applyForTesting(.taskStatusChanged(
                taskId: "wmo6xnbac", status: .completed, originSessionId: nil, error: nil
            ))
            XCTAssertEqual(source.model.backgroundTasks.first?.status, .completed)
            XCTAssertEqual(source.model.backgroundTasks.count, 1)
            XCTAssertTrue(
                source.model.items.contains { item in
                    // The notice now names the task by its human description
                    // (the `TaskRow` above supplied one), not by the bare id.
                    if case let .notice(notice) = item {
                        return notice.text.contains("build project")
                    }
                    return false
                },
                "the terminal status keeps appending the transcript notice"
            )
        }

        /// Once a task reaches a terminal state, stale non-terminal updates
        /// may still backfill the description but must not downgrade status.
        func testTerminalStatusStaysMonotonicWhileStaleUpdatesBackfillDescription() {
            let terminalCases: [(TaskStatusDto, BackgroundTaskSnapshot.Status)] = [
                (.completed, .completed),
                (.failed, .failed),
                (.cancelled, .cancelled),
            ]

            for (terminalWireStatus, terminalSnapshotStatus) in terminalCases {
                let source = makeSource()
                let taskID = "wmo6xnbac-\(terminalSnapshotStatus)"
                let description = "task \(terminalSnapshotStatus)"

                source.applyForTesting(.taskStatusChanged(
                    taskId: taskID, status: terminalWireStatus, originSessionId: nil, error: nil
                ))
                XCTAssertEqual(source.model.backgroundTasks.first?.status, terminalSnapshotStatus)
                XCTAssertEqual(
                    source.model.backgroundTasks.first?.descriptionText,
                    "",
                    "push-first placeholder should stay empty until a row arrives"
                )

                source.applyForTesting(.taskRow(task: row(
                    id: taskID,
                    status: .running,
                    description: description
                )))
                XCTAssertEqual(source.model.backgroundTasks.first?.status, terminalSnapshotStatus)
                XCTAssertEqual(
                    source.model.backgroundTasks.first?.descriptionText,
                    description,
                    "stale task rows should still backfill human-readable descriptions"
                )

                source.applyForTesting(.taskStatusChanged(
                    taskId: taskID, status: .running, originSessionId: nil, error: nil
                ))
                XCTAssertEqual(
                    source.model.backgroundTasks.first?.status,
                    terminalSnapshotStatus,
                    "stale running pushes must not reopen terminal tasks"
                )
                XCTAssertEqual(source.model.backgroundTasks.first?.descriptionText, description)
            }
        }

        func testTaskCountsSeparatePausedAndTerminalOutcomes() {
            let statuses: [BackgroundTaskSnapshot.Status] = [
                .pending, .running, .paused, .completed, .failed, .cancelled,
            ]
            let tasks = statuses.enumerated().map { index, status in
                BackgroundTaskSnapshot(
                    id: "task-\(index)",
                    descriptionText: "",
                    status: status
                )
            }

            XCTAssertEqual(
                TasksStatusPanel.taskCounts(tasks),
                TasksStatusPanel.TaskCounts(
                    total: 6,
                    queued: 1,
                    running: 1,
                    succeeded: 1,
                    failed: 1,
                    paused: 1,
                    cancelled: 1
                )
            )
        }

        func testSuccessfulGroupsAreHiddenTogether() {
            let completed = BackgroundTaskSnapshot(id: "build", descriptionText: "Done", status: .completed)
            let agents = [
                ConversationAgentSummary.main,
                ConversationAgentSummary(
                    id: "child-1", name: "Child", agentType: "worker", status: "completed"
                ),
            ]
            let todos = [ConversationPlanTask(
                taskId: "todo-1", subject: "Ship", activeForm: nil, state: .completed
            )]

            XCTAssertTrue(
                ExecutionStatusPanel.visibleGroups(
                    agents: agents,
                    tasks: [completed],
                    todos: todos,
                    selectedAgentID: ConversationModel.mainAgentID
                ).isEmpty
            )
        }

        func testAttentionGroupsRemainVisibleAndSelectedChildKeepsAgentList() {
            let failed = BackgroundTaskSnapshot(id: "build", descriptionText: "Failed", status: .failed)
            let failedAgent = ConversationAgentSummary(
                id: "child-1", name: "Child", agentType: "worker", status: "failed"
            )
            let todos = [ConversationPlanTask(
                taskId: "todo-1", subject: "Fix", activeForm: nil, state: .inProgress
            )]

            XCTAssertEqual(
                Set(ExecutionStatusPanel.visibleGroups(
                    agents: [ConversationAgentSummary.main, failedAgent],
                    tasks: [failed],
                    todos: todos,
                    selectedAgentID: ConversationModel.mainAgentID
                )),
                Set([.agents, .failedTasks, .todos])
            )

            let completedChild = ConversationAgentSummary(
                id: "child-1", name: "Child", agentType: "worker", status: "completed"
            )
            XCTAssertEqual(
                ExecutionStatusPanel.visibleGroups(
                    agents: [ConversationAgentSummary.main, completedChild],
                    tasks: [],
                    todos: [],
                    selectedAgentID: "child-1"
                ),
                [.agents]
            )
            XCTAssertEqual(
                ExecutionStatusPanel.visibleGroups(
                    agents: [ConversationAgentSummary.main, completedChild],
                    tasks: [],
                    todos: [],
                    selectedAgentID: ConversationModel.mainAgentID
                ),
                []
            )
        }

        func testRunningBackgroundTasksDoNotCreateAGroupAndActiveTodosDo() {
            let backgroundTask = BackgroundTaskSnapshot(
                id: "background-1", descriptionText: "Background job", status: .running
            )

            XCTAssertTrue(
                ExecutionStatusPanel.visibleGroups(
                    agents: [], tasks: [backgroundTask], todos: []
                ).isEmpty
            )

            let activeTodo = ConversationPlanTask(
                taskId: "todo-1", subject: "Ship", activeForm: nil, state: .inProgress
            )
            XCTAssertEqual(
                ExecutionStatusPanel.visibleGroups(
                    agents: [], tasks: [], todos: [activeTodo]
                ),
                [.todos]
            )
        }
    }

#endif
