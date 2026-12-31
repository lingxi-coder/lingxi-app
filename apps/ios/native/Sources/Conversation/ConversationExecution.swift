import Foundation

enum ConversationRenderItem: Identifiable, Equatable {
    case message(Message)
    /// Structured output produced by a local/display slash command. This is a
    /// transcript artifact, not an assistant message, and is therefore never
    /// fed into text-to-speech.
    case commandOutput(ConversationCommandOutput)
    case run(ConversationExecutionRun)
    /// A standalone transcript notice (e.g. a background task finishing after
    /// its turn already ended, so no run row exists to attach it to).
    case notice(ConversationExecutionNotice)

    var id: String {
        switch self {
        case let .message(message):
            return "message:\(message.id.uuidString)"
        case let .commandOutput(output):
            return "command-output:\(output.id)"
        case let .run(run):
            return "run:\(run.id)"
        case let .notice(notice):
            return "notice:\(notice.id)"
        }
    }
}

/// Splits transient asynchronous agent execution from durable transcript rows.
/// The active run drives retry status. Ordered activity drives the timeline.
enum ConversationRenderLayout {
    private static func hasLiveWork(_ run: ConversationExecutionRun) -> Bool {
        run.status == .running || run.activeWorkers > 0
    }

    static func transcriptItems(_ items: [ConversationRenderItem]) -> [ConversationRenderItem] {
        items.compactMap { item in
            guard case let .run(run) = item else { return item }
            let questions = run.tools.filter {
                $0.status == .completed && ($0.questionAnswers != nil || $0.localApp != nil || !$0.images.isEmpty)
            }
            guard !questions.isEmpty else { return nil }
            // Completed answers, captures and published apps are conversation content.
            // Reuse their stable activity identities without exposing the rest
            // of the run ledger.
            let ids = Set(questions.map(\.id))
            var summary = run
            summary.status = .completed
            summary.tools = questions
            summary.reasoning = ""
            summary.notices = []
            summary.shellCards = []
            summary.activeWorkers = 0
            summary.workers = []
            summary.activities = run.activities.filter { activity in
                if case let .tool(id) = activity { return ids.contains(id) }
                return false
            }
            return .run(summary)
        }
    }

    static func pinnedRun(_ items: [ConversationRenderItem]) -> ConversationExecutionRun? {
        for item in items.reversed() {
            if case let .run(run) = item, hasLiveWork(run) { return run }
        }
        return nil
    }

    /// Only ordered activities establish a timeline row. Tools and notices
    /// supply their payloads, never their order or visibility.
    static func timelineGroups(_ items: [ConversationRenderItem]) -> [ConversationTimelineGroup] {
        var groups: [ConversationTimelineGroup] = []
        var consumedBoundaryMessages: Set<UUID> = []
        let messagesByID: [UUID: Message] = Dictionary(uniqueKeysWithValues: items.compactMap { item in
            guard case let .message(message) = item else { return nil }
            return (message.id, message)
        })
        let boundaryMessageIDs: Set<UUID> = Set(items.flatMap { item -> [UUID] in
            guard case let .run(run) = item else { return [] }
            return run.activities.compactMap { activity in
                guard case let .textBoundary(_, messageID) = activity else { return nil }
                return messageID
            }
        })

        func appendGroup(id: String, runID: String?, status: ConversationExecutionStatus? = nil, rows: [ConversationTimelineRow]) {
            guard !rows.isEmpty else { return }
            groups.append(ConversationTimelineGroup(id: id, runID: runID, rows: rows, status: status))
        }

        for item in items {
            switch item {
            case let .message(message):
                guard !boundaryMessageIDs.contains(message.id),
                      !consumedBoundaryMessages.contains(message.id)
                else { continue }
                appendGroup(id: item.id, runID: nil, rows: [.message(message)])
            case let .commandOutput(output):
                appendGroup(id: item.id, runID: nil, rows: [.commandOutput(output)])
            case let .notice(notice):
                appendGroup(id: item.id, runID: nil, rows: [.notice(runID: nil, notice: notice)])
            case let .run(run):
                var pendingTools: [ConversationToolTrace] = []
                func flushTools() {
                    guard !pendingTools.isEmpty else { return }
                    appendGroup(
                        id: "run:\(run.id):tools:\(pendingTools[0].id)",
                        runID: run.id,
                        status: run.status,
                        rows: pendingTools.map { .tool(runID: run.id, trace: $0) }
                    )
                    pendingTools.removeAll(keepingCapacity: true)
                }
                func appendReasoning(_ id: String, _ text: String) {
                    flushTools()
                    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                    appendGroup(id: id, runID: run.id, status: run.status, rows: [.reasoning(runID: run.id, activityID: id, text: text)])
                }

                // A repeated activity ID still names its first payload.
                let tools = Dictionary(run.tools.indices.lazy.map { (run.tools[$0].id, $0) }, uniquingKeysWith: { first, _ in first })
                let notices = Dictionary(run.notices.indices.lazy.map { (run.notices[$0].id, $0) }, uniquingKeysWith: { first, _ in first })
                for activity in run.activities {
                    switch activity {
                    case let .reasoning(id, text): appendReasoning(id, text)
                    case let .tool(id):
                        if let index = tools[id] { pendingTools.append(run.tools[index]) }
                    case let .notice(id):
                        flushTools()
                        if let index = notices[id] {
                            appendGroup(id: "run:\(run.id):notice:\(id)", runID: run.id, status: run.status, rows: [.notice(runID: run.id, notice: run.notices[index])])
                        }
                    case let .textBoundary(_, messageID):
                        flushTools()
                        if let boundaryMessage = messagesByID[messageID],
                           !consumedBoundaryMessages.contains(messageID) {
                            appendGroup(
                                id: "message:\(boundaryMessage.id.uuidString)",
                                runID: nil,
                                status: run.status,
                                rows: [.message(boundaryMessage)]
                            )
                            consumedBoundaryMessages.insert(boundaryMessage.id)
                        }
                    }
                }
                flushTools()
            }
        }
        return groups
    }

    static func timelineRows(_ items: [ConversationRenderItem]) -> [ConversationTimelineRow] {
        timelineGroups(items).flatMap(\.rows)
    }

    static func sheetQuestion(
        _ questions: [ConversationPendingQuestion]
    ) -> ConversationPendingQuestion? {
        questions.first
    }
}

enum ConversationTimelineRow: Identifiable, Equatable {
    case message(Message)
    case commandOutput(ConversationCommandOutput)
    case reasoning(runID: String, activityID: String, text: String)
    case tool(runID: String?, trace: ConversationToolTrace)
    case notice(runID: String?, notice: ConversationExecutionNotice)

    var id: String {
        switch self {
        case let .message(message): return "message:\(message.id.uuidString)"
        case let .commandOutput(output): return "command-output:\(output.id)"
        case let .reasoning(runID, activityID, _): return "run:\(runID):reasoning:\(activityID)"
        case let .tool(runID, trace): return "\(runID.map { "run:\($0):" } ?? "")tool:\(trace.id)"
        case let .notice(runID, notice): return "\(runID.map { "run:\($0):" } ?? "")notice:\(notice.id)"
        }
    }
}

struct ConversationTimelineGroup: Identifiable, Equatable {
    let id: String
    let runID: String?
    let status: ConversationExecutionStatus?
    let rows: [ConversationTimelineRow]

    init(id: String, runID: String?, rows: [ConversationTimelineRow], status: ConversationExecutionStatus? = nil) {
        self.id = id
        self.runID = runID
        self.status = status
        self.rows = rows
    }

    var isToolGroup: Bool {
        !rows.isEmpty && rows.allSatisfy {
            if case .tool = $0 { return true }
            return false
        }
    }
}

// MARK: - Engine-derived tool presentation
//
// The engine derives — ONCE, in Rust — how every tool call should be presented
// and ships it on additive wire fields (`ToolHeaderDto` / `ToolResultDisplayDto`
// / `PlanTaskDto`). The types below mirror those DTOs WITHOUT importing the
// generated bindings, exactly like `ConversationAskOption` above, so the views
// and previews still compile in a checkout that has not built the xcframework.
// The lowering lives in `EngineConversationSource` behind the FFI guard.
//
// Clients must NOT re-parse `input_json` / `result_json` to rebuild any of this:
// four independent re-derivations drifting apart is the bug this deletes.

/// Stable verb identity for a tool header. Mirrors `ToolVerbDto`; localizing
/// clients key their strings off this instead of the English `label`.
enum ConversationToolVerb: Equatable, Hashable {
    case update, create, read, search, shell, output, kill, fetch, task, todo, skill, generic
}

/// Header icons are derived from the engine's explicit icon or semantic verb.
enum ConversationToolIcon: Equatable, Hashable {
    /// Mirrors the Rust `ToolIconDto` variants one-for-one.
    case read, search, list, edit, terminal, globe, agent, listChecks, sparkles, plug, output, stop, wrench

    static func resolve(verb: ConversationToolVerb) -> Self {
        switch verb {
        case .update, .create: return .edit
        case .read: return .read
        case .search: return .search
        case .shell: return .terminal
        case .output: return .output
        case .kill: return .stop
        case .fetch: return .globe
        case .task: return .agent
        case .skill: return .sparkles
        case .todo: return .listChecks
        case .generic: return .wrench
        }
    }
}

/// A header sub-line with its own glyph, e.g. `("$", "cargo test --all")`.
/// Mirrors `ToolSubLineDto`. `text` is already collapsed to a single line.
struct ConversationToolSubLine: Equatable, Hashable {
    let prefix: String
    let text: String
}

/// The parameterized tool-call header — `Update(src/host.rs)`. Mirrors
/// `ToolHeaderDto`.
struct ConversationToolHeader: Equatable, Hashable {
    let verb: ConversationToolVerb
    /// The wire protocol permits a missing semantic icon.
    let icon: ConversationToolIcon?
    /// English label. Localizing clients compose from `verb` instead — EXCEPT
    /// when the engine set an override the verb cannot express (a subagent
    /// type, `REPL`, `Web Search`, an MCP tool name), which is why the raw
    /// label is retained here.
    let label: String
    let primary: String?
    /// Suffix rendered after the parentheses; carries its own leading space.
    let qualifier: String?
    let count: UInt32?
    let subLine: ConversationToolSubLine?
    /// Pre-composed English `label(primary)qualifier`, for non-localizing surfaces.
    let title: String

    init(
        verb: ConversationToolVerb,
        icon: ConversationToolIcon? = nil,
        label: String,
        primary: String?,
        qualifier: String?,
        count: UInt32?,
        subLine: ConversationToolSubLine?,
        title: String
    ) {
        self.verb = verb
        self.icon = icon
        self.label = label
        self.primary = primary
        self.qualifier = qualifier
        self.count = count
        self.subLine = subLine
        self.title = title
    }

    var resolvedIcon: ConversationToolIcon { icon ?? .resolve(verb: verb) }
}

/// Syntax class of one diff segment. Mirrors `SyntaxClassDto`; `op` is the
/// mirror spelling of the DTO's backticked `` `operator` `` case.
enum ConversationSyntaxClass: Equatable, Hashable {
    case plain, keyword, typeName, function, stringLit, number
    case comment, punctuation, op, variable, constant, attribute
}

/// One PRE-SPLIT run of a diff row's text. Mirrors `CodeSegmentDto`.
///
/// Concatenating a row's `segments[].text` reproduces the line EXACTLY — never
/// index into the string. Rust indexes by UTF-8 byte, Swift by grapheme; that
/// mismatch is precisely why no offsets cross the wire.
struct ConversationCodeSegment: Equatable, Hashable {
    let text: String
    /// The syntax class — the ONLY correct source of foreground color.
    let syntax: ConversationSyntaxClass
    /// Terminal-resolved foreground packed `0x00RRGGBB`, baked against ONE dark
    /// theme. Usable only as a dark-mode fallback for `plain`.
    let rgb: UInt32?
    let bold: Bool
    let italic: Bool
    let underline: Bool
    /// A changed word of a word-diffed pair — gets the stronger intra-line
    /// emphasis background.
    let emph: Bool
}

/// Whether a diff row was added, removed, or is unchanged context.
enum ConversationDiffLineKind: Equatable, Hashable {
    case add, remove, context
}

/// One diff row: gutter metadata plus its content runs. Mirrors `DiffRowDto`.
struct ConversationDiffRow: Equatable, Hashable {
    let kind: ConversationDiffLineKind
    /// New-file line number for add/context; old-file for remove.
    let lineNo: UInt32
    /// 0-based hunk index. A CHANGE between consecutive rows is where the `⋯`
    /// separator belongs — there is no separator row kind on the wire.
    let hunk: UInt32
    let wordDiffed: Bool
    let segments: [ConversationCodeSegment]
}

/// A complete structured diff. Mirrors `StructuredDiffDto`.
struct ConversationStructuredDiff: Equatable, Hashable {
    let filePath: String?
    let language: String?
    /// Width of the right-aligned line-number gutter, across ALL hunks.
    let gutterWidth: UInt32
    let additions: UInt32
    let removals: UInt32
    /// Rows dropped by the wire cap; `0` when complete.
    let truncatedRows: UInt32
    let rows: [ConversationDiffRow]
}

/// What a result headline says, for clients that localize. Mirrors
/// `HeadlineKindDto`; the numeric slots arrive in `headlineArgs`.
enum ConversationResultHeadlineKind: Equatable, Hashable {
    case added, removed, addedRemoved
    case linesRead, linesReadPartial
    case filesFound, filesFoundTruncated, linesFound, matchesFound
    case interrupted, noContent, failed, plain
}

/// The pre-derived `⎿` block for one tool result. Mirrors `ToolResultDisplayDto`.
struct ConversationToolResultDisplay: Equatable, Hashable {
    /// English headline. Absent when there is nothing to say.
    let headline: String?
    let headlineKind: ConversationResultHeadlineKind?
    let headlineArgs: [UInt32]
    let diff: ConversationStructuredDiff?
    /// Plain-text body for the expanded view, already clamped to the wire caps.
    let body: String?
    /// Line count BEFORE clamping — drives "show N more lines" with no measuring.
    let bodyLines: UInt32
    let bodyTruncated: Bool
    /// The body exceeds the inline budget — render it collapsed.
    let collapsed: Bool

    /// A result already shown in the summary needs no second disclosure.
    var hasExpandableContent: Bool {
        if diff != nil || bodyTruncated { return true }
        guard let body, !body.isEmpty else { return false }
        let content = body.trimmingCharacters(in: .whitespacesAndNewlines)
        return bodyLines > 1 || content.contains("\n") || content.contains("\r")
            || content != headline?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Lifecycle state of one plan item. Mirrors `PlanTaskStateDto`.
enum ConversationPlanTaskState: Equatable, Hashable {
    case pending, inProgress, completed

    /// The checklist glyph, matching the terminal exactly.
    var glyph: String {
        switch self {
        case .pending: return "◻"
        case .inProgress: return "◼"
        case .completed: return "✔"
        }
    }

    var label: String {
        switch self {
        case .pending: return String(localized: "chat_plan_state_pending")
        case .inProgress: return String(localized: "chat_plan_state_in_progress")
        case .completed: return String(localized: "chat_plan_state_completed")
        }
    }
}

/// One item of the model-managed working plan. Mirrors `PlanTaskDto`.
///
/// `taskId` is the stable V2 id; TodoWrite V1 items have none, so the render
/// identity falls back to the position-independent subject.
struct ConversationPlanTask: Identifiable, Equatable, Hashable {
    let taskId: String?
    let subject: String
    /// Present-continuous label, for the status line — not the list row.
    let activeForm: String?
    let state: ConversationPlanTaskState

    var id: String { taskId ?? subject }
}

// MARK: - AskUserQuestion (FFI-independent mirror of the wire payload)

/// One selectable answer of an interactive question — mirrors `AskOptionDto`
/// without requiring the generated bindings, so previews/mock builds compile.
struct ConversationAskOption: Equatable, Hashable {
    let label: String
    let description: String
    let preview: String?
    var sourceLabelCodeUnits: [UInt16]? = nil
}

/// One question of an interactive questionnaire — mirrors `AskQuestionDto`.
/// `question` is the complete question text AND the answer-map key.
struct ConversationAskQuestion: Equatable, Hashable {
    let question: String
    let header: String
    let options: [ConversationAskOption]
    let multiSelect: Bool
    var sourceQuestionCodeUnits: [UInt16]? = nil
}

/// Background task state comes from
/// `TaskRow` (TaskList replies, which carry the description) and
/// `TaskStatusChanged` pushes (which may arrive first — the panel shows the
/// bare id until the row backfills). A failed row additionally carries the
/// engine's `error` reason.
struct BackgroundTaskSnapshot: Identifiable, Equatable, Hashable {
    enum Status: Equatable, Hashable {
        case pending
        case running
        case paused
        case completed
        case failed
        case cancelled

        var isTerminal: Bool {
            switch self {
            case .pending, .running, .paused: return false
            case .completed, .failed, .cancelled: return true
            }
        }

        /// Paused tasks do not need an iOS background execution lease.
        var requiresExecutionLease: Bool {
            switch self {
            case .pending, .running: return true
            case .paused, .completed, .failed, .cancelled: return false
            }
        }
    }

    /// 9-char engine task id.
    let id: String
    /// Human-readable description; empty until a `TaskRow` supplies it.
    var descriptionText: String
    var status: Status
    var startedAtMs: UInt64? = nil
    /// Terminal failure reason reported by the engine (`TaskRowDto.error` /
    /// `TaskStatusChanged.error`). Only a `.failed` row carries one; the panel
    /// renders it under the description so a failed task explains itself even
    /// when the transient conversation notice was never shown (a status push
    /// for a task whose origin session is no longer the visible one is dropped
    /// by design — the row list is how the user still learns why).
    var errorText: String? = nil
    var taskType: String? = nil

    var canMessage: Bool { taskType == "local_agent" }
}

/// SDK task mutations can arrive before a list or after the main turn ends.
struct TaskLifecycleReceipt {
    let id: String
    let status: BackgroundTaskSnapshot.Status
    let taskType: String?
    let description: String?

    init?(_ json: String) {
        guard let receipt = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any],
              receipt["type"] as? String == "system",
              let id = receipt["task_id"] as? String, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let subtype = receipt["subtype"] as? String else { return nil }
        self.id = id
        taskType = receipt["task_type"] as? String
        if taskType == "local_fusion" { return nil }
        description = receipt["description"] as? String
        let wire: String?
        switch subtype {
        case "task_started": wire = "running"
        case "task_notification": wire = receipt["status"] as? String
        case "task_updated": wire = (receipt["patch"] as? [String: Any])?["status"] as? String
        default: return nil
        }
        switch wire {
        case "pending": status = .pending
        case "running": status = .running
        case "paused": status = .paused
        case "completed": status = .completed
        case "failed": status = .failed
        case "killed", "cancelled", "stopped": status = .cancelled
        default: return nil
        }
    }
}

struct BackgroundTaskListRefresh {
    let epoch: UInt64
    let requestID = UUID().uuidString
    var listed: [String: BackgroundTaskSnapshot.Status] = [:]
    var changed: Set<String> = []
    var activeCount: UInt64 { UInt64(listed.values.filter { !$0.isTerminal }.count) }
}

/// One pending interactive `AskUserQuestion` request — mirrors
/// `AskUserQuestionRequestDto`. `requestId` is the connection-scoped
/// correlator echoed by the answer/cancel command.
struct ConversationPendingQuestion: Identifiable, Equatable, Hashable {
    let requestId: UInt64
    let questions: [ConversationAskQuestion]
    /// Idle auto-continue window in seconds; `nil` means wait indefinitely.
    let timeoutSecs: UInt64?

    var id: UInt64 { requestId }
}

struct ConversationMessageDetail: Equatable {
    let blocks: [ConversationMessageBlock]
}

enum ConversationToolExpansionKey {
    private static let structuredPrefix = "structured:"

    static func structured(messageID: UUID, toolID: String) -> String {
        "\(structuredPrefix)\(messageID.uuidString):\(toolID)"
    }

    static func structuredToolIDs(in keys: Set<String>, messageID: UUID) -> Set<String> {
        let prefix = "\(structuredPrefix)\(messageID.uuidString):"
        return Set(keys.compactMap { key in
            guard key.hasPrefix(prefix) else { return nil }
            return String(key.dropFirst(prefix.count))
        })
    }
}

enum ConversationLLMActivityState: Equatable {
    case hidden
    case running
    case stopping
    case paused

    static func resolve(
        hasConversation: Bool,
        streaming: Bool,
        isCancelling: Bool
    ) -> Self {
        if isCancelling { return .stopping }
        if streaming { return .running }
        guard hasConversation else { return .hidden }
        return .paused
    }
}

enum ConversationMessageBlock: Equatable {
    case text(String)
    case thinking(text: String, signature: String?)
    case redactedThinking
    case compactBoundary(messagesBefore: Int, messagesAfter: Int, summary: String)
    case toolUse(
        id: String,
        tool: String,
        inputJson: String,
        /// Engine-derived header carried by current MessageBlockDto.ToolUse.
        header: ConversationToolHeader
    )
    case toolResult(
        id: String,
        tool: String,
        isError: Bool,
        resultJson: String,
        /// Engine-derived `⎿` block carried by current MessageBlockDto.ToolResult.
        display: ConversationToolResultDisplay
    )
}

enum ConversationExecutionStatus: String, Equatable {
    case running
    case completed
    case failed
    case cancelled
    case maxTurns
    /// A terminal row rebuilt from SessionResumed history whose exact live
    /// outcome was not persisted by MessageDto.
    case restored

    var label: String {
        switch self {
        case .running: return String(localized: "chat_status_running")
        case .completed: return String(localized: "chat_status_completed")
        case .failed: return String(localized: "chat_status_failed")
        case .cancelled: return String(localized: "chat_status_cancelled")
        case .maxTurns: return String(localized: "chat_status_max_turns")
        case .restored: return String(localized: "chat_status_restored")
        }
    }

    var tone: ConversationExecutionTone {
        switch self {
        case .running: return .running
        case .completed: return .completed
        case .failed: return .failed
        case .cancelled: return .cancelled
        case .maxTurns: return .maxTurns
        case .restored: return .restored
        }
    }
}

/// Semantic visual role for one run status. Keeping this separate from raw
/// colors makes the one-tone-per-status contract unit-testable, including the
/// neutral historical state whose exact outcome was not persisted.
enum ConversationExecutionTone: Hashable {
    case running
    case completed
    case failed
    case cancelled
    case maxTurns
    case restored
}

enum ConversationToolStatus: Equatable {
    case running
    case completed
    case failed
    case cancelled
    /// History did not persist a result; neither success nor failure is known.
    case unknown

    var label: String {
        switch self {
        case .running: return String(localized: "chat_status_running")
        case .completed: return String(localized: "chat_status_completed")
        case .failed: return String(localized: "chat_status_failed")
        case .cancelled: return String(localized: "chat_status_cancelled")
        case .unknown: return String(localized: "chat_status_unknown")
        }
    }
}

struct ConversationToolTrace: Identifiable, Equatable {
    var planDocument: PlanDocument? = nil
    let id: String
    var tool: String
    var status: ConversationToolStatus
    /// Locally known shell command for synthetic rows that have no engine start event.
    var inputSummary: String?
    var elapsedMs: UInt64?
    /// The engine-derived header. Present on a current engine.
    var header: ConversationToolHeader? = nil
    /// The engine-derived `⎿` result block. Present once the tool returns on a
    /// current engine.
    var display: ConversationToolResultDisplay? = nil
    /// Structured identity returned by Agent/Task/Skill spawn results. This is
    /// presentation metadata only; it anchors the transcript agent row to the
    /// originating tool instead of letting it drift to the tail.
    var spawnedAgentID: String? = nil
    var questionAnswers: [ConversationAnsweredQuestion]? = nil
    /// The app a `LocalApp` publish stored; the row is drawn as its card.
    var localApp: PublishedLocalApp? = nil
    var images: [MessageImage] = []
}

/// Consecutive activity only; nil keys keep interactive and deliverable rows separate.
extension ConversationToolTrace {
    static func isTaskProgressTool(_ tool: String) -> Bool {
        tool.range(of: "^(Task_?(Create|Get|Update|List)|Todo_?Write|List_?Checks|update_plan)$", options: [.regularExpression, .caseInsensitive]) != nil
    }

    var isTaskCoordination: Bool {
        func member(_ value: String) -> Bool {
            Self.isTaskProgressTool(value) || ["sendmessage", "send_message"].contains(value.lowercased())
        }
        if member(tool) { return true }
        guard tool == "ToolSearch", let primary = header?.primary, !primary.isEmpty else { return false }
        let targets = primary.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^select:\\s*", with: "", options: [.regularExpression, .caseInsensitive])
            .split(whereSeparator: { $0.isWhitespace || $0 == "," }).map { $0.hasPrefix("+") ? String($0.dropFirst()) : String($0) }
        return !targets.isEmpty && targets.allSatisfy(member)
    }

    var groupingKey: String? {
        let name = tool.lowercased()
        guard images.isEmpty, spawnedAgentID == nil, planDocument == nil, questionAnswers == nil, localApp == nil,
              !["agent", "task", "spawn_agent", "fork_agent", "askuserquestion", "exitplanmode", "enterplanmode", "submitplan"].contains(name),
              !name.contains("permission"), header?.label.lowercased().contains("permission") != true,
              !LocalAppToolFailurePresentation.requiresCode(tool: tool, failed: status == .failed,
                  headline: display?.headline, body: display?.body) else { return nil }
        if name == "skill" || header?.verb == .skill { return "skill" }
        if isTaskCoordination { return "task-coordination" }
        if header?.verb == .task || header?.verb == .todo { return nil }
        if name.hasPrefix("mcp") { return tool }
        if let verb = header?.verb, verb != .generic { return String(describing: verb) }
        return tool.isEmpty ? nil : tool
    }
}

enum ConversationSkillInstructions {
    private static let directoryPreamble = "^Base directory for this skill: [^\\n]*\\nResolve relative references and assets from this directory; use their exact paths instead of searching the application home directory\\. Use read-only file tools for skill assets; keep project writes in the project directory\\.\\n\\n"

    private static func normalizedNewlines(_ text: String) -> String {
        text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    }

    static func displayText(_ text: String) -> String {
        normalizedNewlines(text).replacingOccurrences(of: directoryPreamble, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func name(_ message: Message) -> String? {
        guard message.role == .user, message.images.isEmpty,
              let name = message.skillName, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return name
    }
}

enum ConversationShellStatus: Equatable {
    case running
    case completed
    case failed
    case timedOut
    case cancelled

    var label: String {
        switch self {
        case .running: return String(localized: "chat_status_running")
        case .completed: return String(localized: "chat_status_completed")
        case .failed: return String(localized: "chat_status_failed")
        case .timedOut: return String(localized: "chat_status_timed_out")
        case .cancelled: return String(localized: "chat_status_cancelled")
        }
    }

    var asToolStatus: ConversationToolStatus {
        switch self {
        case .running: return .running
        case .completed: return .completed
        case .failed, .timedOut: return .failed
        case .cancelled: return .cancelled
        }
    }
}

struct ConversationShellCard: Identifiable, Equatable {
    let sessionId: String
    let turnId: UInt64?
    let taskId: String
    var command: String
    var cwd: String?
    var stdout: String = ""
    var stderr: String = ""
    var exitCode: Int? = nil
    var durationMs: UInt64? = nil
    var status: ConversationShellStatus = .running
    var truncated: Bool = false

    var id: String { taskId }
    var requestedCwd: TerminalRouteCwd? { TerminalRouteCwd(cwd) }
}

struct ConversationShellLaunchRequest: Equatable {
    let taskId: String
    let command: String
    let cwd: TerminalRouteCwd?
}

struct ConversationUsageSnapshot: Equatable {
    var inputTokens: UInt64
    var outputTokens: UInt64
    var cacheReadTokens: UInt64
    var cacheCreationTokens: UInt64
}

struct ConversationRetrySnapshot: Equatable {
    var message: String
    var attempt: UInt32
    var maxRetries: UInt32
    var delayMs: UInt64
}

struct ConversationCompactionSnapshot: Identifiable, Equatable {
    let id = UUID()
    var messagesBefore: UInt32
    var messagesAfter: UInt32
    var bytesSaved: UInt64
}

enum ConversationCompactionStatus: Equatable {
    static func isTurnRejection(_ message: String) -> Bool {
        let detail = message.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^(?:force_compact failed:\\s*)?(?:handle action failed:\\s*)?", with: "", options: [.regularExpression, .caseInsensitive])
        return detail == "cannot compact the session while a turn is in flight"
            || detail == "Compact is disabled while a chat is in progress"
    }

    case queued
    case running(phase: String, startedAt: Date, phaseStartedAt: Date, unknownPhase: Bool = false)
    case completed(messagesBefore: UInt32?, messagesAfter: UInt32?, bytesSaved: UInt64?, summary: String? = nil)
    case skipped
    case failed(detail: String)

    var isActive: Bool {
        switch self {
        case .queued, .running: true
        case .completed, .skipped, .failed: false
        }
    }

    static func reducing(
        _ previous: Self?, phase: String, error: String?, now: Date = Date()
    ) -> Self? {
        if let previous, !previous.isActive, phase != "preparing" { return previous }
        switch phase {
        case "preparing", "summarizing", "restoring":
            let phases = ["preparing", "summarizing", "restoring"]
            if case let .running(current, startedAt, phaseStartedAt, _) = previous {
                if (phases.firstIndex(of: phase) ?? -1) <= (phases.firstIndex(of: current) ?? -1) {
                    return .running(phase: current, startedAt: startedAt, phaseStartedAt: phaseStartedAt)
                }
                return .running(phase: phase, startedAt: startedAt, phaseStartedAt: now)
            }
            return .running(phase: phase, startedAt: now, phaseStartedAt: now)
        case "complete":
            return .completed(messagesBefore: nil, messagesAfter: nil, bytesSaved: nil)
        case "skipped":
            return .skipped
        case "error":
            return .failed(detail: error ?? "")
        case "cancelled":
            return nil
        default:
            if case let .running(current, startedAt, phaseStartedAt, _) = previous {
                return .running(phase: current, startedAt: startedAt, phaseStartedAt: phaseStartedAt, unknownPhase: true)
            }
            return previous ?? .running(phase: phase, startedAt: now, phaseStartedAt: now, unknownPhase: true)
        }
    }
}

enum ConversationCompactionProgress {
    /// Phase-bounded estimate; only engine-confirmed completion reaches 100%.
    static func percent(phase: String, elapsed: TimeInterval) -> Int? {
        if phase == "complete" { return 100 }
        let base: Double, span: Double, tau: Double, cap: Int
        switch phase {
        case "preparing": (base, span, tau, cap) = (0, 10, 5, 9)
        case "summarizing": (base, span, tau, cap) = (10, 75, 90, 84)
        case "restoring": (base, span, tau, cap) = (85, 14, 10, 99)
        default: return nil
        }
        return min(cap, Int(base) + Int((span * (1 - exp(-max(0, elapsed) / tau))).rounded()))
    }
}

struct ConversationCoordinatorWorker: Identifiable, Equatable {
    let id: String
    var name: String
    var agentType: String
    var status: String
}

struct ConversationExecutionRun: Identifiable, Equatable {
    let id: String
    let sessionId: String
    let turnId: UInt64?
    var status: ConversationExecutionStatus
    var reasoning: String = ""
    var notices: [ConversationExecutionNotice] = []
    var tools: [ConversationToolTrace] = []
    var shellCards: [ConversationShellCard] = []
    var usage: ConversationUsageSnapshot? = nil
    var retry: ConversationRetrySnapshot? = nil
    var costFormatted: String? = nil
    var compactions: [ConversationCompactionSnapshot] = []
    var coordinatorTeam: String? = nil
    var activeWorkers: UInt32 = 0
    var workers: [ConversationCoordinatorWorker] = []
    /// The ordered stream of reasoning, tool, notice and narrative boundaries.
    var activities: [ConversationExecutionActivity] = []
}

enum ConversationExecutionActivity: Equatable, Identifiable {
    case reasoning(id: String, text: String)
    case tool(id: String)
    case notice(id: String)
    /// A narrative assistant text boundary. It binds the wire-order activity
    /// to its concrete message row so restored turns can interleave multiple
    /// narrative segments and tools without guessing from item adjacency.
    case textBoundary(id: String, messageID: UUID)

    var id: String {
        switch self {
        case let .reasoning(id, _), let .tool(id), let .notice(id), let .textBoundary(id, _): return id
        }
    }
}

struct ConversationExecutionNotice: Identifiable, Equatable {
    enum Kind: Equatable {
        case info
        case warning
        case error
    }

    let id: String
    var kind: Kind
    var text: String
}

enum ConversationExecutionParsing {
    static func spawnedAgentID(tool: String, resultJson: String) -> String? {
        let normalized = tool.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard ["agent", "task", "skill", "spawn_agent", "fork_agent"].contains(normalized),
              let object = jsonObject(from: resultJson) else { return nil }
        return stringValue(object["agentId"] ?? object["agent_id"])
            .flatMap { value in
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }
    }

    static func isShellTool(_ name: String) -> Bool {
        let normalized = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized == "shell" || normalized == "bash" || normalized == "terminal"
    }

    static func isCancellationResult(_ resultJson: String) -> Bool {
        guard let object = jsonObject(from: resultJson),
              let kind = stringValue(object["tool_denial_kind"])?.lowercased()
        else { return false }
        return kind == "interrupted" || kind == "cancelled"
    }

    static func shellStarted(id: String, inputJson: String) -> ConversationShellCard {
        let object = jsonObject(from: inputJson) ?? [:]
        return ConversationShellCard(
            sessionId: "",
            turnId: nil,
            taskId: id,
            command: stringValue(object["command"])?.nilIfBlank
                ?? stringValue(object["cmd"])?.nilIfBlank
                ?? inputJson,
            cwd: stringValue(object["cwd"])?.nilIfBlank
        )
    }

    static func shellFinished(
        id: String,
        resultJson: String,
        isError: Bool
    ) -> ConversationShellCard? {
        guard let object = nestedDataObject(from: resultJson) ?? jsonObject(from: resultJson) else {
            return nil
        }
        let timedOut = boolValue(object["timed_out"]) == true
        let cancelled = boolValue(object["cancelled"]) == true || boolValue(object["interrupted"]) == true
        let reportedError = boolValue(object["is_error"]) == true
        let exitCode = intValue(object["exit_code"]) ?? intValue(object["code"])
        let status: ConversationShellStatus
        if timedOut {
            status = .timedOut
        } else if cancelled {
            status = .cancelled
        } else if isError || reportedError || (exitCode != nil && exitCode != 0) {
            status = .failed
        } else {
            status = .completed
        }
        return ConversationShellCard(
            sessionId: "",
            turnId: nil,
            taskId: id,
            command: "",
            stdout: stringValue(object["stdout"]) ?? "",
            stderr: (stringValue(object["stderr"]) ?? "").ifBlank(
                stringValue((jsonObject(from: resultJson) ?? [:])["error"]) ?? ""
            ),
            exitCode: exitCode,
            durationMs: uint64Value(object["duration_ms"]) ?? uint64Value(object["elapsed_ms"]),
            status: status,
            truncated: boolValue(object["truncated"]) == true
        )
    }

    static func shellStatusLabel(_ status: ConversationShellStatus) -> String {
        switch status {
        case .running: return String(localized: "chat_shell_running")
        case .completed: return String(localized: "chat_shell_completed")
        case .failed: return String(localized: "chat_shell_failed")
        case .timedOut: return String(localized: "chat_shell_timed_out")
        case .cancelled: return String(localized: "chat_shell_cancelled")
        }
    }

    static func formatDuration(_ ms: UInt64?) -> String? {
        guard let ms else { return nil }
        if ms < 1_000 { return "\(ms)ms" }
        let seconds = Double(ms) / 1_000
        if seconds < 60 {
            return String(format: "%.1fs", seconds)
        }
        let minutes = Int(seconds) / 60
        let remain = Int(seconds) % 60
        return "\(minutes)m \(remain)s"
    }

    private static func nestedDataObject(from json: String) -> [String: Any]? {
        guard let root = jsonObject(from: json) else { return nil }
        return root["data"] as? [String: Any]
    }

    private static func jsonObject(from json: String) -> [String: Any]? {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let dict = object as? [String: Any]
        else {
            return nil
        }
        return dict
    }

    private static func stringValue(_ value: Any?) -> String? {
        switch value {
        case let value as String:
            return value
        case let value as NSNumber:
            return value.stringValue
        default:
            return nil
        }
    }

    private static func boolValue(_ value: Any?) -> Bool? {
        switch value {
        case let value as Bool:
            return value
        case let value as NSNumber:
            return value.boolValue
        case let value as String:
            return Bool(value.lowercased())
        default:
            return nil
        }
    }

    private static func intValue(_ value: Any?) -> Int? {
        switch value {
        case let value as Int:
            return value
        case let value as NSNumber:
            return value.intValue
        case let value as String:
            return Int(value)
        default:
            return nil
        }
    }

    private static func uint64Value(_ value: Any?) -> UInt64? {
        switch value {
        case let value as UInt64:
            return value
        case let value as Int:
            return value >= 0 ? UInt64(value) : nil
        case let value as NSNumber:
            return value.int64Value >= 0 ? UInt64(value.int64Value) : nil
        case let value as String:
            return UInt64(value)
        default:
            return nil
        }
    }
}

private extension String {
    var nilIfBlank: String? {
        trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : self
    }

    func ifBlank(_ fallback: String) -> String {
        trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? fallback : self
    }
}

/// Verbatim structured content decoded once at live/history result boundaries.
struct ConversationAnsweredQuestion: Equatable {
    let question: String
    let answer: String?

    static func parse(tool: String, json: String) -> [Self]? {
        guard tool == "AskUserQuestion",
              let data = json.data(using: .utf8),
              let output = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let questions = output["questions"] as? [[String: Any]], !questions.isEmpty,
              let answers = output["answers"] as? [String: String] else { return nil }
        var rows: [Self] = []
        for value in questions {
            guard let question = value["question"] as? String else { return nil }
            let answer = answers[question]
            rows.append(Self(question: question, answer: answer?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? answer : nil))
        }
        return rows
    }
}

/// The app a `LocalApp` publish stored, decoded once at live/history result
/// boundaries. Only a publish has a card: `list` and `read` stay ordinary tool
/// rows. The result is the tool's small structured output
/// (`{action, id, revision, name, warnings}`), never the app.
struct PublishedLocalApp: Equatable {
    let id: String
    let name: String
    let revision: Int
    var summary: String? = nil

    /// One resource per application, in first-publication order. The
    /// transcript itself still shows the exact release for each invocation.
    static func latest(in items: [ConversationRenderItem]) -> [Self] {
        var apps: [Self] = []
        var positions: [String: Int] = [:]
        for item in items {
            guard case let .run(run) = item else { continue }
            for tool in run.tools where tool.status == .completed {
                guard let app = tool.localApp else { continue }
                if let index = positions[app.id] {
                    if app.revision >= apps[index].revision { apps[index] = app }
                } else {
                    positions[app.id] = apps.count
                    apps.append(app)
                }
            }
        }
        return apps
    }

    private struct Publish: Decodable {
        let action: String
        let id: String
        let name: String
        let revision: Int
        let summary: String?
    }

    static func parse(tool: String, json: String) -> Self? {
        guard tool == "LocalApp" else { return nil }
        let decoder = JSONDecoder()
        let data = Data(json.utf8)
        let payload = (try? decoder.decode(String.self, from: data)).map { Data($0.utf8) } ?? data
        guard let output = try? decoder.decode(Publish.self, from: payload),
              output.action == "publish", output.id.utf8.count == 33,
              output.id.range(of: "^a[a-f0-9]{32}$", options: .regularExpression) != nil,
              (1...Int(Int32.max)).contains(output.revision),
              !output.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        let summary = output.summary?.trimmingCharacters(in: .whitespacesAndNewlines)
        return Self(id: output.id, name: output.name, revision: output.revision,
                    summary: summary?.isEmpty == false ? summary : nil)
    }
}

/// Same line offsets and UTF-16 limit as Desktop's mergeTaskOutput.
struct TaskOutputSnapshot: Equatable, Sendable {
    let content: String
    let totalLines: UInt64
    let truncated: Bool
    let nextOffset: UInt64

    init(content: String, totalLines: UInt64, truncated: Bool, previous: Self? = nil) {
        let last = totalLines > 0 ? totalLines - 1 : 0
        var next = truncated ? 0 : min(10_000_000, last)
        var text = content
        var clipped = truncated
        if !truncated && last > 0 {
            let delimiters = content.utf8.reduce(UInt64(0)) { $0 + ($1 == 10 ? 1 : 0) }
            if last > delimiters {
                let start = last - delimiters
                if let previous, previous.nextOffset == start, previous.totalLines == start + 1 {
                    // The previous unterminated line can grow between requests.
                    let bytes = previous.content.utf8
                    if let lf = bytes.lastIndex(of: 10) {
                        text = String(decoding: bytes[...lf], as: UTF8.self) + content
                    }
                    clipped = previous.truncated
                } else {
                    clipped = true
                    next = 0
                }
            }
        }
        let limit = 256 * 1024
        if text.utf16.count > limit {
            var tail = text.utf16.suffix(limit)
            if let unit = tail.first, (0xDC00...0xDFFF).contains(unit) { tail = tail.dropFirst() }
            text = String(decoding: tail, as: UTF16.self)
            clipped = true
        }
        self.content = text
        self.totalLines = totalLines
        self.truncated = clipped
        self.nextOffset = next
    }
}
