import SwiftUI
import Nuke

/// Desktop-style compact transcript. Disclosure state is owned by the session
/// model so recycled rows retain the user's choices. Historical reasoning stays
/// in the execution ledger; only its current Thinking status enters this view.
struct ConversationTimelineView: View {
    @Environment(\.theme) private var t
    @Environment(\.sessionImageLoader) private var imageLoader
    @ScaledMetric(relativeTo: .body) private var spacingScale: CGFloat = 1
    @State private var imagePrefetcher = SessionThumbnailPrefetcher()
    @State private var responses = AssistantResponseStore()

    let groups: [ConversationTimelineGroup]
    var liveToolIDs: Set<String>? = nil
    var hasLiveOwner: Bool = true
    let messageDetails: [UUID: ConversationMessageDetail]
    let expandedToolCalls: Set<String>
    let onToggleToolCall: (String) -> Void
    var transcriptAgents: [ConversationAgentSummary] = []
    var transcriptAgentAnchors: [String: String] = [:]
    var activeAgentID: String = ConversationModel.mainAgentID
    var onSelectAgent: (String) -> Void = { _ in }
    var streaming = false
    var showThinking = true
    var showFileChanges = true
    /// Session whose store owns the inline widgets of this transcript.
    var visualizationSessionId: String = ""
    var highlightedRowID: String? = nil
    var onVisualizationFollowup: (VisualizationFollowup) -> Void = { _ in }
    var onResultVisibility: ((String, UUID, Bool) -> Void)?

    var body: some View {
        @Bindable var actions = responses
        let segments = timelineSegments
        let replies = Self.finalReplyIDs(groups, streaming: streaming)
        let thumbnails = Self.thumbnailLayout(segments)
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(segments.enumerated()), id: \.element.id) { index, segment in
                visibleSegment(segment, finalReply: replies.contains(segment.id), streamingTail: streaming && hasLiveOwner && index == segments.count - 1)
                    .background(t.accent.opacity(highlightedRowID == segment.id ? 0.12 : 0), in: .rect(cornerRadius: 10))
                    .padding(.top, index == 0 ? 0 : Self.spacing(before: segments[index - 1], current: segment) * spacingScale)
            }
        }
        .scrollTargetLayout()
        .environment(responses)
        .onChange(of: visualizationSessionId) { _, _ in
            responses.stopReading()
            responses = AssistantResponseStore()
        }
        .alert("chat_response_read_failed", isPresented: $actions.readFailed) {
            Button("common_close", role: .cancel) {}
        }
        .onChange(of: thumbnails, initial: true) { _, layout in
            updateThumbnails(layout)
        }
        .onChange(of: imageLoader?.cacheKey) { _, _ in
            imagePrefetcher.stopRequests()
            updateThumbnails(thumbnails)
        }
        .onDisappear {
            imagePrefetcher.reset()
            responses.stopReading()
        }
    }

    /// Keep related rows close on iPhone without depending on activity visibility.
    private static func spacing(before: Segment, current: Segment) -> CGFloat {
        if before.isUser || current.isUser { return 16 }
        if before.isActivity || current.isActivity { return 8 }
        return 12
    }

    static func projectedSegmentSpacings(
        groups: [ConversationTimelineGroup],
        transcriptAgents: [ConversationAgentSummary] = [],
        transcriptAgentAnchors: [String: String] = [:],
        streaming: Bool = false,
        showThinking: Bool = true
    ) -> [CGFloat] {
        let segments = projectedSegments(
            groups: groups, transcriptAgents: transcriptAgents, transcriptAgentAnchors: transcriptAgentAnchors,
            liveToolIDs: nil, hasLiveOwner: true, streaming: streaming, showThinking: showThinking
        )
        return segments.enumerated().map { index, segment in
            index == 0 ? 0 : spacing(before: segments[index - 1], current: segment)
        }
    }

    private var timelineSegments: [Segment] {
        Self.projectedSegments(
            groups: groups,
            transcriptAgents: transcriptAgents,
            transcriptAgentAnchors: transcriptAgentAnchors,
            liveToolIDs: liveToolIDs,
            hasLiveOwner: hasLiveOwner,
            streaming: streaming,
            showThinking: showThinking,
            showFileChanges: showFileChanges
        )
    }

    // Use the full ledger: completed reasoning is hidden by the visual projection.
    static func finalReplyIDs(_ groups: [ConversationTimelineGroup], streaming: Bool) -> Set<String> {
        var replies = Set<String>()
        var candidate: String?
        func finish() {
            if let candidate { replies.insert(candidate) }
            candidate = nil
        }
        for group in groups {
            for row in group.rows {
                switch row {
                case let .message(message):
                    if message.startsFileChangeTurn { finish() }
                    else if message.skillName != nil { candidate = nil }
                    else if message.hasResponseActions() { candidate = row.id }
                case .tool, .reasoning: candidate = nil
                default: break
                }
            }
            if group.status == .cancelled || group.status == .failed || group.status == .maxTurns { candidate = nil }
        }
        if !streaming { finish() }
        return replies
    }

    private func visibleSegment(_ segment: Segment, finalReply: Bool, streamingTail: Bool) -> some View {
        func visibilityChanged(_ visible: Bool) {
            if let onResultVisibility, case let .message(_, message) = segment, message.role == .ai,
               let uuid = message.transcriptUUID {
                onResultVisibility(segment.id, uuid, visible)
            }
            imagePrefetcher.setVisible(segment.id, visible)
        }
        return segmentView(segment, finalReply: finalReply, streamingTail: streamingTail)
            .onScrollVisibilityChange(threshold: 0.01, visibilityChanged)
            .onDisappear { visibilityChanged(false) }
    }

    private static func thumbnailLayout(_ segments: [Segment]) -> SessionThumbnailLayout? {
        var images: [Int: SessionThumbnailLayout.ImageRow] = [:]
        for (index, segment) in segments.enumerated() {
            if let message = segment.attachmentMessage {
                images[index] = .init(key: message.transcriptUUID ?? message.id, images: message.images)
            }
        }
        guard !images.isEmpty else { return nil }
        let indexes = Dictionary(segments.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
        return SessionThumbnailLayout(indexesByID: indexes, imagesByIndex: images)
    }

    private func updateThumbnails(_ layout: SessionThumbnailLayout?) {
        let loader = imageLoader
        imagePrefetcher.updateLookup(layout.map { layout in
            { visible in Self.nearbyThumbnails(layout.rows(near: visible), loader: loader) }
        })
    }

    private static func nearbyThumbnails(_ rows: [SessionThumbnailLayout.ImageRow], loader: SessionImageLoader?) -> [Nuke.ImageRequest] {
        var requests: [Nuke.ImageRequest] = []
        for row in rows {
            for (imageIndex, image) in row.images.enumerated() {
                guard let request = SessionThumbnailRequests.request(
                    for: image, rowKey: row.key, index: imageIndex, loader: loader
                ), !requests.contains(where: { $0.imageId == request.imageId }) else { continue }
                requests.append(request)
                if requests.count == 2 { return requests }
            }
        }
        return requests
    }

    @ViewBuilder
    private func segmentView(_ segment: Segment, finalReply: Bool, streamingTail: Bool) -> some View {
        switch segment {
        case let .fileChanges(id, files):
            ConversationTurnFileSummary(files: files, isExpanded: expandedToolCalls.contains(id),
                onToggle: { onToggleToolCall(id) })
                .id(id)
        case let .skillInstructions(rowID, message, name):
            ConversationSkillInstructionsRow(name: name, text: message.text,
                isExpanded: expandedToolCalls.contains("skill:\(rowID)"),
                onToggle: { onToggleToolCall("skill:\(rowID)") })
                .id(rowID)
        case let .message(rowID, message) where message.visualization != nil:
            VisualizationCardView(
                sessionId: visualizationSessionId,
                visualization: message.visualization!,
                onFollowup: onVisualizationFollowup
            )
            .id(rowID)
        case let .message(rowID, message):
            MessageBubble(
                message: message,
                isStreamingTail: streamingTail,
                finalReply: finalReply,
                detail: messageDetails[message.id],
                expandedToolBlocks: ConversationToolExpansionKey.structuredToolIDs(
                    in: expandedToolCalls,
                    messageID: message.id
                ),
                onToggleToolBlock: { toolID in
                    onToggleToolCall(
                        ConversationToolExpansionKey.structured(
                            messageID: message.id,
                            toolID: toolID
                        )
                    )
                },
                isUserExpanded: expandedToolCalls.contains("user:\(rowID)"),
                onToggleUserExpanded: { onToggleToolCall("user:\(rowID)") },
                isAssistantExpanded: message.streamed
                    ? !expandedToolCalls.contains("collapsed-assistant:\(rowID)")
                    : expandedToolCalls.contains("assistant:\(rowID)"),
                onToggleAssistantExpanded: {
                    onToggleToolCall(message.streamed ? "collapsed-assistant:\(rowID)" : "assistant:\(rowID)")
                }
            )
            .id(rowID)
        case let .commandOutput(rowID, output):
            SlashCommandOutputCard(output: output)
                .id(rowID)
        case .reasoning:
            EmptyView() // Intermediate ledger segment, folded into an activity before rendering.
        case let .activity(id, tools, reasoning, isRunning):
            ConversationToolBatchRow(id: id, tools: tools, expandedToolCalls: expandedToolCalls,
                isExpanded: expandedToolCalls.contains(id), onToggleBatch: { onToggleToolCall(id) },
                onToggleTool: onToggleToolCall, reasoning: reasoning, active: isRunning, unified: true)
                .id(id)
        case let .toolBatch(id, tools):
            ConversationToolBatchRow(
                id: id,
                tools: tools,
                expandedToolCalls: expandedToolCalls,
                isExpanded: expandedToolCalls.contains(id),
                onToggleBatch: { onToggleToolCall(id) },
                onToggleTool: onToggleToolCall
            )
            .id(id)
        case let .notice(id, notice):
            ConversationTimelineNoticeRow(notice: notice)
                .id(id)
        case let .agents(id, agents):
            ConversationTranscriptAgents(
                groupExpanded: expandedToolCalls.contains(id),
                onToggleGroup: { onToggleToolCall(id) },
                agents: agents,
                activeAgentID: activeAgentID,
                onSelect: onSelectAgent
            )
            .id(id)
        }
    }

    /// The `ForEach` id a tool group projects to, whatever its tool count.
    static func toolSegmentID(firstToolID: String) -> String {
        "timeline-tools:\(firstToolID)"
    }

    /// The row ids a group projects to. `Segment` is private, so this is the
    /// testable projection of it; it calls the same `segments(in:)` the view
    /// renders from, so the two cannot drift.
    static func segmentIDs(in group: ConversationTimelineGroup) -> [String] {
        segments(in: group).map(\.id)
    }

    /// Test seam for the exact projection rendered by this view. The returned
    /// ids include agent rows at their concrete placement, so callers can
    /// verify ordering and exactly-once attachment without instantiating a
    /// SwiftUI hierarchy.
    static func projectedSegmentIDs(
        groups: [ConversationTimelineGroup],
        transcriptAgents: [ConversationAgentSummary],
        transcriptAgentAnchors: [String: String],
        liveToolIDs: Set<String>? = nil,
        hasLiveOwner: Bool = true,
        streaming: Bool = false,
        showThinking: Bool = true
    ) -> [String] {
        projectedSegments(
            groups: groups,
            transcriptAgents: transcriptAgents,
            transcriptAgentAnchors: transcriptAgentAnchors,
            liveToolIDs: liveToolIDs,
            hasLiveOwner: hasLiveOwner,
            streaming: streaming,
            showThinking: showThinking
        ).map(\.id)
    }

    private static func projectedSegments(
        groups: [ConversationTimelineGroup],
        transcriptAgents: [ConversationAgentSummary],
        transcriptAgentAnchors: [String: String],
        liveToolIDs: Set<String>?,
        hasLiveOwner: Bool,
        streaming: Bool,
        showThinking: Bool,
        showFileChanges: Bool = true
    ) -> [Segment] {
        let projectedGroups = ConversationDesktopTimeline.groups(
            groups,
            liveToolIDs: liveToolIDs,
            hasLiveOwner: hasLiveOwner, includeReasoning: true
        )
        let visibleGroups = showThinking
            ? projectedGroups
            : projectedGroups.compactMap { group in
                let rows = group.rows.filter { row in
                    if case .reasoning = row { return false }
                    return true
                }
                guard !rows.isEmpty else { return nil }
                return ConversationTimelineGroup(id: group.id, runID: group.runID, rows: rows, status: group.status)
            }
        let children = transcriptAgents.filter { $0.id != ConversationModel.mainAgentID }
        var result: [Segment] = []

        func anchorID(for row: ConversationTimelineRow) -> String {
            if case let .tool(_, trace) = row { return trace.id }
            return row.id
        }

        // Identify each placement by its final visible row. A tool anchor can
        // recur across runs, and a group id can coincide with its last row id.
        var positions: [String: [Int]] = [:]
        var offset = 0
        let anchors = Set(children.compactMap { transcriptAgentAnchors[$0.id] })
        if !anchors.isEmpty {
            for group in visibleGroups where !group.rows.isEmpty {
                for row in group.rows {
                    let anchor = anchorID(for: row)
                    if anchors.contains(anchor) { positions[anchor, default: []].append(offset) }
                    offset += 1
                }
                if anchors.contains(group.id), positions[group.id]?.last != offset - 1 {
                    positions[group.id, default: []].append(offset - 1)
                }
            }
        }
        var top: [ConversationAgentSummary] = []
        var attached: [Int: [ConversationAgentSummary]] = [:]
        var represented: [String: Set<String>] = [:]
        for child in children {
            guard let anchor = transcriptAgentAnchors[child.id], !anchor.isEmpty, let targets = positions[anchor] else {
                top.append(child)
                continue
            }
            for target in targets { attached[target, default: []].append(child) }
            represented[anchor, default: []].insert(child.id.replacingOccurrences(of: "agent:", with: ""))
        }
        // An adjacent launch without an intervening visible row joins the
        // previous card and retains its original identity.
        var pending = top
        var pendingID = "agents:start"
        func flushAgents() {
            guard !pending.isEmpty else { return }
            result.append(.agents(id: pendingID, agents: pending))
            pending = []
        }

        offset = 0
        for group in visibleGroups {
            var rows: [ConversationTimelineRow] = []
            var chunkIndex = 0
            for (index, row) in group.rows.enumerated() {
                let target = offset
                offset += 1
                let replaced: Bool
                if case let .tool(_, trace) = row, trace.status == .completed,
                   let spawned = trace.spawnedAgentID, let agents = represented[trace.id] {
                    replaced = agents.contains(spawned.replacingOccurrences(of: "agent:", with: ""))
                } else { replaced = false }
                if !replaced { rows.append(row) }
                guard index == group.rows.count - 1 || attached[target] != nil else { continue }

                let chunk = ConversationTimelineGroup(id: "\(group.id):chunk:\(chunkIndex)",
                    runID: group.runID, rows: rows, status: group.status)
                let visible = Self.segments(in: chunk)
                if !visible.isEmpty {
                    flushAgents()
                    result.append(contentsOf: visible)
                }
                chunkIndex += 1
                rows = []
                if let agents = attached[target] {
                    if pending.isEmpty {
                        var seen = Set<String>()
                        let ids = agents.compactMap { transcriptAgentAnchors[$0.id] }.filter { seen.insert($0).inserted }
                        pendingID = "agents:after:\(ids.joined(separator: ","))"
                    }
                    pending.append(contentsOf: agents)
                }
            }
        }
        flushAgents()
        for index in result.indices {
            if case let .message(id, message) = result[index],
               let name = ConversationSkillInstructions.name(message) {
                result[index] = .skillInstructions(id: id, message: message, name: name)
            }
        }
        // Reasoning and ordinary calls are states of one activity, keyed by
        // the preceding visible boundary rather than the first tool's arrival.
        var activities: [Segment] = []
        var calls: [ConversationToolTrace] = []
        var reasoning: [String] = []
        var active = false
        var edited: [ConversationToolTrace] = []
        var turnAnchor = "start"
        func flushChanges() {
            guard !edited.isEmpty else { return }
            let files = ConversationTurnFileChange.collect(edited)
            edited.removeAll(keepingCapacity: true)
            if !files.isEmpty { activities.append(.fileChanges(id: "changes:\(turnAnchor)", files: files)) }
        }
        func flushActivity() {
            guard !calls.isEmpty || !reasoning.isEmpty || active else { return }
            let id = "activity:after:\(activities.last?.id ?? "start")"
            activities.append(.activity(id: id, tools: calls, reasoning: reasoning.joined(separator: "\n\n"), isRunning: active))
            calls = []; reasoning = []; active = false
        }
        for segment in result {
            if showFileChanges {
                if case let .message(id, message) = segment, message.startsFileChangeTurn {
                    flushActivity()
                    flushChanges()
                    turnAnchor = id
                } else if case let .toolBatch(_, tools) = segment {
                    edited.append(contentsOf: tools.lazy.filter { $0.display?.diff != nil })
                }
            }
            switch segment {
            case let .reasoning(_, text, isRunning):
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { reasoning.append(text) }
                active = active || (showThinking && hasLiveOwner && isRunning)
            case let .toolBatch(_, tools) where tools.allSatisfy({ $0.groupingKey != nil && $0.planDocument == nil && $0.localApp == nil && $0.questionAnswers == nil }):
                calls.append(contentsOf: tools)
                active = active || (hasLiveOwner && tools.contains { $0.status == .running })
            default:
                flushActivity()
                activities.append(segment)
            }
        }
        if streaming && hasLiveOwner && showThinking {
            if !calls.isEmpty || !reasoning.isEmpty || activities.last?.isUser == true || activities.isEmpty { active = true }
        }
        flushActivity()
        if !streaming { flushChanges() }
        result = activities
        return result
    }

    private enum Segment: Identifiable {
        case message(id: String, message: Message)
        case fileChanges(id: String, files: [ConversationTurnFileChange])
        case skillInstructions(id: String, message: Message, name: String)
        case commandOutput(id: String, output: ConversationCommandOutput)
        case reasoning(id: String, text: String, isRunning: Bool)
        case activity(id: String, tools: [ConversationToolTrace], reasoning: String, isRunning: Bool)
        case toolBatch(id: String, tools: [ConversationToolTrace])
        case notice(id: String, notice: ConversationExecutionNotice)
        case agents(id: String, agents: [ConversationAgentSummary])

        var attachmentMessage: Message? {
            guard case let .message(_, message) = self, message.visualization == nil, !message.images.isEmpty else { return nil }
            return message
        }

        var isUser: Bool {
            if case let .message(_, message) = self { return message.role == .user }
            return false
        }

        var isActivity: Bool {
            switch self {
            case .toolBatch, .skillInstructions, .reasoning, .activity, .agents, .fileChanges: return true
            default: return false
            }
        }

        var id: String {
            switch self {
            case let .message(id, _), let .fileChanges(id, _), let .skillInstructions(id, _, _), let .commandOutput(id, _), let .reasoning(id, _, _),
                 let .toolBatch(id, _), let .activity(id, _, _, _), let .notice(id, _), let .agents(id, _):
                return id
            }
        }
    }

    /// Resolve links through the same projection that renders tools and merged agents.
    static func toolDestinationID(toolID: String, groups: [ConversationTimelineGroup],
                                  transcriptAgents: [ConversationAgentSummary], transcriptAgentAnchors: [String: String]) -> String? {
        let segments = projectedSegments(groups: groups, transcriptAgents: transcriptAgents,
            transcriptAgentAnchors: transcriptAgentAnchors, liveToolIDs: nil, hasLiveOwner: true,
            streaming: false, showThinking: true)
        return segments.first { segment in
            switch segment {
            case let .toolBatch(_, tools), let .activity(_, tools, _, _): return tools.contains { $0.id == toolID }
            case let .agents(_, agents): return agents.contains { transcriptAgentAnchors[$0.id] == toolID }
            default: return false
            }
        }?.id
    }

    private static func segments(in group: ConversationTimelineGroup) -> [Segment] {
        var result: [Segment] = []
        var pendingTools: [ConversationToolTrace] = []

        func flushTools() {
            guard !pendingTools.isEmpty else { return }
            // ONE id for both shapes. A live group grows from one tool to two
            // mid-turn; if the single-tool id and the batch id differ, that
            // growth reads to SwiftUI as "remove a row, insert a different
            // row" and the subtree is rebuilt under the reader. The group id
            // is keyed on the group's FIRST tool, so it is stable as more
            // tools are appended.
            let id = Self.toolSegmentID(firstToolID: pendingTools[0].id)
            result.append(.toolBatch(id: id, tools: pendingTools))
            pendingTools.removeAll(keepingCapacity: true)
        }

        for row in group.rows {
            switch row {
            case let .tool(_, trace):
                if let last = pendingTools.last,
                   last.groupingKey == nil || last.groupingKey != trace.groupingKey { flushTools() }
                pendingTools.append(trace)
            case let .message(message):
                flushTools()
                result.append(.message(id: "message:\(message.id.uuidString)", message: message))
            case let .commandOutput(output):
                flushTools()
                result.append(.commandOutput(id: "command-output:\(output.id)", output: output))
            case let .reasoning(_, activityID, text):
                flushTools()
                let id = "thought:\(group.id):\(activityID)"
                result.append(.reasoning(
                    id: id,
                    text: text,
                    isRunning: group.status == .running
                ))
            case let .notice(runID, notice):
                flushTools()
                result.append(.notice(id: "notice:\(group.id):\(runID ?? "none"):\(notice.id)", notice: notice))
            }
        }
        flushTools()
        return result
    }

}

private struct ConversationTurnFileSummary: View {
    @Environment(\.theme) private var t
    let files: [ConversationTurnFileChange]
    let isExpanded: Bool
    let onToggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button(action: onToggle) {
                HStack(spacing: 8) {
                    Image(systemName: "pencil")
                    Text("chat_tool_group_update_done")
                    Text("· \(files.count)")
                    Spacer(minLength: 0)
                    Text("+\(files.reduce(UInt64(0)) { $0 + $1.additions })  −\(files.reduce(UInt64(0)) { $0 + $1.removals })")
                        .monospacedDigit()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                }
                .font(.footnote)
                .foregroundStyle(t.text2)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(isExpanded ? String(localized: "chat_run_collapse") : String(localized: "chat_run_expand"))
            if isExpanded {
                ForEach(files) { file in ConversationFileChangeReview(change: file) }
            }
        }
    }
}

struct ConversationSkillInstructionsRow: View {
    @Environment(\.theme) private var t
    @ScaledMetric(relativeTo: .footnote) private var expandedPanelHeight: CGFloat = 280
    let name: String
    let text: String
    let isExpanded: Bool
    let onToggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button(action: onToggle) {
                HStack(spacing: 8) {
                    LXIcon(name: .sparkles, size: 16, color: t.text3, stroke: 1.6).frame(width: 20)
                    Text(name).font(.footnote.weight(.medium)).foregroundStyle(t.text2)
                        .lineLimit(1).truncationMode(.middle)
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.forward")
                        .font(.caption.weight(.semibold)).foregroundStyle(t.text3)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(isExpanded ? String(localized: "chat_agent_details_collapse") : String(localized: "chat_agent_details_expand"))
            .accessibilityIdentifier("conversation.skill-instructions.toggle")
            if isExpanded {
                ToolDetailPanel(title: name) {
                    AIText(markdown: ConversationSkillInstructions.displayText(text), compact: true)
                }
                .frame(maxHeight: expandedPanelHeight, alignment: .topLeading)
                .accessibilityIdentifier("conversation.skill-instructions.body")
            }
        }
    }
}

private struct ConversationToolBatchRow: View {
    @Environment(\.theme) private var t
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var isFocused: Bool
    @State private var isHovering = false

    let id: String
    let tools: [ConversationToolTrace]
    let expandedToolCalls: Set<String>
    let isExpanded: Bool
    let onToggleBatch: () -> Void
    let onToggleTool: (String) -> Void
    var reasoning: String = ""
    var active = false
    var unified = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if tools.contains(where: { $0.questionAnswers != nil || $0.localApp != nil }) {
                ForEach(ordinaryTools) { trace in
                    ToolCallView(trace: trace, isExpanded: expandedToolCalls.contains(trace.id), compact: true,
                                 onToggle: { onToggleTool(trace.id) })
                }
            } else if ordinaryTools.count == 1, reasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let trace = ordinaryTools.first {
                ToolCallView(trace: trace, isExpanded: expandedToolCalls.contains(trace.id), compact: true,
                             onToggle: { onToggleTool(trace.id) })
            } else if unified || !ordinaryTools.isEmpty {
                Button(action: onToggleBatch) {
                    HStack(spacing: 8) {
                        LXIcon(name: batchIcon, size: 18, color: t.text3, stroke: 1.6).frame(width: 20)
                        Text(summary)
                            .font(.footnote)
                            .foregroundStyle(isExpanded || isFocused || isHovering ? t.text : t.text3)
                            .lineLimit(1)
                            .runtimeTextSweep(isActive: active || containsRunningTool, highlightColor: t.text)
                        if let status {
                            Text(status).font(.caption).foregroundStyle(t.text3).lineLimit(1).layoutPriority(1)
                        }
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(t.text4)
                            .timelineChevron(
                                isHighlighted: isFocused || isHovering,
                                isExpanded: isExpanded,
                                reduceMotion: reduceMotion
                            )
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .focused($isFocused)
                .onHover { isHovering = $0 }
                .accessibilityLabel([summary, status].compactMap { $0 }.joined(separator: ", "))
                .accessibilityValue(isExpanded
                    ? String(localized: "chat_agent_details_collapse")
                    : String(localized: "chat_agent_details_expand"))
                .accessibilityIdentifier("conversation.timeline.tool-batch.\(id)")

                if isExpanded {
                    ForEach(ordinaryTools) { trace in
                        ToolCallView(
                            trace: trace,
                            isExpanded: expandedToolCalls.contains(trace.id),
                            compact: true,
                            onToggle: { onToggleTool(trace.id) }
                        )
                        .id("\(id):\(trace.id)")
                    }
                }
            }
            if isExpanded && !reasoning.isEmpty { AIText(markdown: reasoning).padding(.leading, 24) }
            ForEach(tools.filter { $0.planDocument != nil }) { trace in
                if let document = trace.planDocument { PlanDocumentCard(document: document) }
            }
        }
    }

    private var ordinaryTools: [ConversationToolTrace] { tools.filter { $0.planDocument == nil } }

    private var summary: String {
        ordinaryTools.isEmpty ? String(localized: "chat_thinking") : ConversationDesktopTimeline.summary(ordinaryTools)
    }

    private var status: String? {
        if containsRunningTool { return String(localized: "chat_status_running") }
        if active && !ordinaryTools.isEmpty { return String(localized: "chat_thinking") }
        if !ordinaryTools.isEmpty && ordinaryTools.allSatisfy({ $0.status == .failed }) {
            return String(localized: "chat_status_failed")
        }
        return nil
    }

    private var containsRunningTool: Bool {
        tools.contains(where: { $0.status == .running })
    }

    private var batchIcon: LXIconName {
        guard let first = tools.first else { return .sparkles }
        if tools.allSatisfy({ $0.isTaskCoordination }) { return .listChecks }
        return ToolDisplayText.icon(header: first.header, tool: first.tool)
    }
}

/// Keep disclosure marks visible and strengthen them on focus or expansion.
enum ConversationTimelineChevronPresentation {
    static let restingOpacity = 0.6
    static let highlightedOpacity = 1.0
    static let restingScale: CGFloat = 0.92
    static let highlightedScale: CGFloat = 1.0

    static func opacity(isHighlighted: Bool, isExpanded: Bool = false) -> Double {
        isHighlighted || isExpanded ? highlightedOpacity : restingOpacity
    }

    static func scale(isHighlighted: Bool) -> CGFloat {
        isHighlighted ? highlightedScale : restingScale
    }
}

extension View {
    func timelineChevron(isHighlighted: Bool, isExpanded: Bool, reduceMotion: Bool) -> some View {
        opacity(ConversationTimelineChevronPresentation.opacity(isHighlighted: isHighlighted, isExpanded: isExpanded))
            .scaleEffect(ConversationTimelineChevronPresentation.scale(isHighlighted: isHighlighted || isExpanded))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: isHighlighted || isExpanded)
            .accessibilityHidden(true)
    }
}

private struct ConversationTimelineNoticeRow: View {
    @Environment(\.theme) private var t
    let notice: ConversationExecutionNotice

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(notice.text)
                .font(.caption)
                .foregroundStyle(t.text3)
                .lineLimit(2)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("conversation.timeline.notice.\(notice.id)")
    }

    private var color: Color {
        switch notice.kind {
        case .info: return t.accent
        case .warning: return t.text3
        case .error: return t.danger
        }
    }
}

/// Desktop display projection keeps the durable activity ledger intact.
enum ConversationDesktopTimeline {
    static func groups(_ sourceGroups: [ConversationTimelineGroup], liveToolIDs: Set<String>? = nil,
                       hasLiveOwner: Bool = true, includeReasoning: Bool = false) -> [ConversationTimelineGroup] {
        let groups = sourceGroups.map { group in
            ConversationTimelineGroup(id: group.id, runID: group.runID, rows: group.rows.map { row in
                guard case let .tool(runID, trace) = row, trace.status == .running,
                      let liveToolIDs, !liveToolIDs.contains(trace.id) else { return row }
                var settled = trace
                settled.status = .unknown
                return .tool(runID: runID, trace: settled)
            }, status: group.status)
        }
        var result: [ConversationTimelineGroup] = []
        let hasActiveTools = groups.contains { group in
            group.rows.contains { row in
                if case let .tool(_, trace) = row { return trace.status == .running }
                return false
            }
        }
        var typedGroups: [ConversationTimelineGroup] = []
        for group in groups {
            var chunk: [ConversationTimelineRow] = []
            var chunkIndex = 0
            func flushChunk() {
                guard !chunk.isEmpty else { return }
                let suffix = chunkIndex == 0 ? "" : ":\(chunk[0].id)"
                typedGroups.append(ConversationTimelineGroup(id: group.id + suffix, runID: group.runID, rows: chunk, status: group.status))
                chunkIndex += 1
                chunk.removeAll(keepingCapacity: true)
            }
            for row in group.rows {
                if case let .tool(_, trace) = row, let last = chunk.last, case let .tool(_, previous) = last,
                   previous.groupingKey == nil || previous.groupingKey != trace.groupingKey { flushChunk() }
                chunk.append(row)
            }
            flushChunk()
        }
        for (index, group) in typedGroups.enumerated() {
            let rows = group.rows.filter { row in
                if case .reasoning = row {
                    return includeReasoning || (index == typedGroups.count - 1 && group.status == .running && hasLiveOwner && !hasActiveTools)
                }
                return true
            }
            guard !rows.isEmpty else { continue }
            let visible = ConversationTimelineGroup(id: group.id, runID: group.runID, rows: rows, status: group.status)
            if visible.isToolGroup, let previous = result.last, previous.isToolGroup,
               previous.runID == visible.runID,
               case let .tool(_, previousTool)? = previous.rows.last,
               case let .tool(_, nextTool)? = visible.rows.first,
               let key = previousTool.groupingKey, key == nextTool.groupingKey {
                result[result.count - 1] = ConversationTimelineGroup(
                    id: previous.id, runID: previous.runID,
                    rows: previous.rows + visible.rows, status: visible.status)
            } else {
                result.append(visible)
            }
        }
        return result
    }

    static func activeTools(_ tools: [ConversationToolTrace]) -> [ConversationToolTrace] {
        tools.filter { $0.status == .running }
    }

    static func summary(_ tools: [ConversationToolTrace]) -> String {
        guard let first = tools.first else { return "" }
        if tools.count == 1 {
            if first.tool == "LocalApp" {
                let argument = first.header?.primary ?? (first.status == .failed ? nil : first.display.flatMap { ToolDisplayText.headline($0, trace: first) })
                return [String(localized: "chat_local_app_kind"), argument].compactMap { $0 }.joined(separator: " ")
            }
            return first.header.map(ToolDisplayText.title) ?? first.tool
        }
        var order: [String] = []
        var actions: [String: [ConversationToolTrace]] = [:]
        for trace in tools {
            let action = summaryAction(trace)
            if actions[action] == nil { order.append(action) }
            actions[action, default: []].append(trace)
        }
        var seen = Set<String>()
        return order.compactMap { action -> String? in
            guard let calls = actions[action], let call = calls.first else { return nil }
            let done = calls.allSatisfy { $0.status == .completed }
            let label: String
            switch action {
            case "task-coordination":
                label = String(localized: calls.allSatisfy { ConversationToolTrace.isTaskProgressTool($0.tool) }
                    ? "chat_tool_group_tasks" : "chat_tool_group_coordination")
            case "read", "update", "create", "search", "fetch", "shell", "image":
                let key = "chat_tool_group_\(action)\(done ? "_done" : "")"
                label = String(localized: String.LocalizationValue(key))
            default:
                label = call.header.map(ToolDisplayText.verbLabel) ?? call.tool
            }
            return seen.insert(label).inserted ? label : nil
        }.joined(separator: ", ")
    }

    static func isImageInspectionTool(_ name: String) -> Bool {
        name.range(of: "(?:^|[_./:])(?:view_?image|read_?image)(?:$|[_./:])",
                   options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func summaryAction(_ trace: ConversationToolTrace) -> String {
        if trace.isTaskCoordination { return "task-coordination" }
        let tool = trace.tool.lowercased()
        if isImageInspectionTool(trace.tool) { return "image" }
        switch trace.header?.verb {
        case .read: return "read"
        case .update: return "update"
        case .create: return "create"
        case .shell: return "shell"
        case .search: return "search"
        case .fetch: return "fetch"
        case nil, .generic:
            switch tool {
            case "read": return "read"
            case "edit", "multiedit": return "update"
            case "write": return "create"
            case "bash", "shell", "powershell": return "shell"
            case "grep", "glob": return "search"
            case "webfetch": return "fetch"
            default: return trace.tool
            }
        default: return trace.tool
        }
    }
}
