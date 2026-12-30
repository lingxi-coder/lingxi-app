import SwiftUI
import UIKit

/// Confirmed edits only. Group by first appearance within a turn while
/// retaining every patch in dispatch order, including repeated file edits.
struct ConversationTurnFileChange: Identifiable {
    let path: String
    var diffs: [ConversationStructuredDiff]
    var id: String { path }
    var additions: UInt64 { diffs.reduce(0) { $0 + UInt64($1.additions) } }
    var removals: UInt64 { diffs.reduce(0) { $0 + UInt64($1.removals) } }

    static func collect(_ traces: [ConversationToolTrace]) -> [Self] {
        var result: [Self] = []
        var positions: [String: Int] = [:]
        for trace in traces {
            guard trace.status == .completed, let diff = trace.display?.diff,
                  let path = diff.filePath?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !path.isEmpty, diff.additions > 0 || diff.removals > 0 else { continue }
            if let index = positions[path] {
                result[index].diffs.append(diff)
            } else {
                positions[path] = result.count
                result.append(Self(path: path, diffs: [diff]))
            }
        }
        return result
    }

    static func turns(in items: [ConversationRenderItem]) -> [[Self]] {
        var result: [[Self]] = []
        var tools: [ConversationToolTrace] = []
        func flush() {
            let files = collect(tools)
            if !files.isEmpty { result.append(files) }
            tools.removeAll(keepingCapacity: true)
        }
        for item in items {
            switch item {
            case let .message(message) where message.startsFileChangeTurn:
                flush()
            case let .run(run):
                tools.append(contentsOf: run.tools)
            default:
                break
            }
        }
        flush()
        return result
    }
}

extension Message {
    var startsFileChangeTurn: Bool {
        loopWakeupStreak != nil || (role == .user && (skillName == nil || !images.isEmpty))
    }
}

struct ConversationFileChangeReview: View {
    @Environment(\.theme) private var t
    let change: ConversationTurnFileChange

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 7) {
                FileTypeIcon(path: change.path)
                Text(change.path)
                    .font(.callout.monospaced().weight(.medium))
                    .foregroundStyle(t.text)
                    .lineLimit(2)
                Spacer(minLength: 0)
                Text("+\(change.additions)  −\(change.removals)")
                    .font(.footnote.monospaced())
                    .foregroundStyle(t.text3)
            }
            ForEach(change.diffs.indices, id: \.self) { index in
                DiffView(diff: change.diffs[index])
            }
        }
        .padding(12)
        .background(t.surface, in: .rect(cornerRadius: 12))
    }
}

/// The native iOS counterpart to Desktop's Runtime Center. Each case is a
/// real projection of data already published by ConversationModel; ChatView
/// exposes these categories in its menu.
enum ConversationSummaryCategory: String, Identifiable {
    case changes
    case tools
    case agents
    case resources
    case plan

    var id: String { rawValue }

    var title: String {
        switch self {
        case .tools: return String(localized: "chat_summary_tools")
        case .changes: return String(localized: "chat_summary_changes")
        case .agents: return String(localized: "chat_summary_agents")
        case .resources: return String(localized: "chat_summary_resources")
        case .plan: return String(localized: "chat_summary_plan")
        }
    }

    var systemImage: String {
        switch self {
        case .tools: return "wrench.and.screwdriver"
        case .changes: return "doc.text"
        case .agents: return "person.2"
        case .resources: return "paperclip"
        case .plan: return "checklist"
        }
    }
}

/// The visible files come from the journal. The confirmation returns only
/// the token and explicit action, never a renderer-supplied filesystem path.
struct ConversationTurnRecovery: Identifiable {
    let id: String
    let files: [String]
    let action: String
    let session: String
    let epoch: UInt64

    func direction(session: String, epoch: UInt64) -> Bool? {
        guard !id.isEmpty, !files.isEmpty, self.session == session, self.epoch == epoch else { return nil }
        switch action {
        case "undo": return true
        case "redo": return false
        default: return nil
        }
    }

    var label: String {
        action == "undo" ? String(localized: "chat_turn_files_undo") : String(localized: "chat_turn_files_redo")
    }
}

#if canImport(harness_runtimeFFI)
private struct ConversationTurnRecoveryList: View {
    @Environment(\.theme) private var theme
    let engine: EngineConversationSource
    let session: String
    let hasDiffs: Bool
    @State private var entries: [ConversationTurnRecovery] = []
    @State private var selected: ConversationTurnRecovery?
    @State private var busy = true
    @State private var failure: String?
    @State private var refresh = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !entries.isEmpty || failure != nil {
                Text("chat_turn_files_title").font(.headline)
            }
            if let failure {
                Text(failure).font(.footnote).foregroundStyle(theme.danger)
                Button("common_retry") { self.failure = nil; refresh += 1 }.disabled(busy)
            }
            ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                HStack {
                    Text("#\(entries.count - index)  " + entry.files.joined(separator: ", "))
                        .font(.subheadline).lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if entry.direction(session: session, epoch: entry.epoch) != nil {
                        Button(entry.label) { selected = entry }
                            .disabled(busy)
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("conversation.turn-files." + entry.action)
                    } else {
                        Text("chat_turn_files_partial").font(.footnote).foregroundStyle(theme.danger)
                    }
                }
            }
            if busy { ProgressView() }
            if !hasDiffs && entries.isEmpty && !busy && failure == nil {
                Label("chat_summary_changes_empty", systemImage: "doc.text.magnifyingglass")
                    .foregroundStyle(theme.text4)
            }
        }
        .task(id: refresh) {
            busy = true
            let snapshot = await engine.turnFileSnapshots(sessionID: session)
            guard !Task.isCancelled else { return }
            entries = snapshot
            busy = false
        }
        .sheet(item: $selected) { entry in
            NavigationStack {
                List(entry.files.indices, id: \.self) { index in
                    Text(verbatim: entry.files[index])
                }
                .navigationTitle(entry.label)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("common_cancel") { selected = nil }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(entry.label) {
                            guard !busy else { return }
                            busy = true
                            selected = nil
                            Task { @MainActor in
                                switch await engine.applyTurnFileAction(entry) {
                                case "undo", "redo": failure = nil
                                case "conflict": failure = String(localized: "chat_turn_files_conflict")
                                case "partial": failure = String(localized: "chat_turn_files_partial")
                                default: failure = String(localized: "chat_turn_files_unavailable")
                                }
                                refresh += 1
                            }
                        }
                        .disabled(busy)
                    }
                }
            }
        }
    }
}
#endif

/// A medium/large bottom sheet with one detail route per Runtime Center
/// category. Agent selection dismisses this overview before the parent
/// presents the child transcript sheet.
struct ConversationSummarySheet: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openLocalApp) private var openLocalApp
    @Environment(\.theme) private var t
    @State private var selectedResource: Resource?
    @State private var expandedTask: String?
    private let source: any ConversationSource

    let category: ConversationSummaryCategory
    let session: SessionRef
    let selectedAgentID: String
    let onSelectAgent: (String) -> Void
    @ObservedObject private var convo: ConversationModel

    init(
        category: ConversationSummaryCategory,
        session: SessionRef,
        source: any ConversationSource,
        selectedAgentID: String,
        onSelectAgent: @escaping (String) -> Void
    ) {
        self.category = category
        self.session = session
        self.selectedAgentID = selectedAgentID
        self.onSelectAgent = onSelectAgent
        self.source = source
        self.convo = source.model
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    contextHeader
                    categoryContent
                }
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .padding(.bottom, 28)
            }
            .scrollIndicators(.hidden)
            .background(t.windowBg.ignoresSafeArea())
            .navigationTitle(category.title)
            .environment(\.openLocalApp, openLocalApp.map { open in
                { id in
                    dismiss()
                    open(id)
                }
            })
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_close") { dismiss() }
                }
            }
        }
        .accessibilityIdentifier("conversation.summary-sheet.\(category.rawValue)")
        .tint(t.accent)
        .environment(\.openPlanDocument, nil)
        .sheet(item: $selectedResource) { resource in
            NavigationStack {
                AttachmentPreview(resource: resource)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("common_close") { selectedResource = nil }
                                .accessibilityIdentifier("conversation.resource-detail.close")
                        }
                    }
            }
            .environment(\.theme, t)
            .tint(t.accent)
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .accessibilityIdentifier("conversation.resource-detail-sheet")
        }
    }

    private var contextHeader: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(session.title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(t.text)
                .lineLimit(2)
            Text(session.id)
                .font(.footnote.monospaced())
                .foregroundStyle(t.text4)
                .lineLimit(1)
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.bottom, 2)
    }

    @ViewBuilder
    private var categoryContent: some View {
        switch category {
        case .tools:
            toolsContent
        case .changes:
            changesContent
        case .agents:
            agentsContent
        case .resources:
            resourcesContent
        case .plan:
            planContent
        }
    }

    private var toolsContent: some View {
        let groups = convo.visibleTimelineGroups.filter(\.isToolGroup)
        return VStack(alignment: .leading, spacing: 12) {
            if groups.isEmpty {
                emptyRow(String(localized: "chat_summary_tools_empty"), systemImage: "wrench.and.screwdriver")
            } else {
                ConversationTimelineView(
                    groups: groups,
                    liveToolIDs: convo.liveTranscriptToolIDs,
                    hasLiveOwner: convo.hasLiveTranscriptOwner,
                    messageDetails: [:],
                    expandedToolCalls: convo.expandedToolCalls,
                    onToggleToolCall: { convo.toggleTranscriptDisclosure($0) },
                    showThinking: false,
                    showFileChanges: false
                )
            }
        }
    }

    @ViewBuilder private var changesContent: some View {
        let turns = ConversationTurnFileChange.turns(in: convo.selectedAgentItems)
        #if canImport(harness_runtimeFFI)
        let id = canonicalSessionID(convo.activeSessionId)
        if let engine = source as? EngineConversationSource, !engine.isSideChat,
           !id.isEmpty, (session.id == "new" || canonicalSessionID(session.id) == id),
           convo.selectedAgentID == ConversationModel.mainAgentID, !convo.streaming,
           !convo.sessionTransitionPending, !convo.isCancelling, !convo.slashCommandPending {
            ConversationTurnRecoveryList(engine: engine, session: id, hasDiffs: !turns.isEmpty)
                .id(id)
        } else if turns.isEmpty {
            emptyRow(String(localized: "chat_summary_changes_empty"), systemImage: "doc.text.magnifyingglass")
        }
        #else
        if turns.isEmpty {
            emptyRow(String(localized: "chat_summary_changes_empty"), systemImage: "doc.text.magnifyingglass")
        }
        #endif
        ForEach(turns.indices, id: \.self) { index in
            ForEach(turns[index]) { change in ConversationFileChangeReview(change: change) }
        }
    }

    private var agentsContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            let agents = convo.agentSummaries
            ForEach(agents) { agent in
                Button {
                    onSelectAgent(agent.id)
                    dismiss()
                } label: {
                    HStack(spacing: 10) {
                        AgentAvatar(agentID: agent.id, size: 30)
                            .overlay(alignment: .bottomTrailing) {
                                Circle()
                                    .fill(AgentStatusPresentation(rawValue: agent.status).color(using: t))
                                    .frame(width: 8, height: 8)
                                    .overlay(Circle().stroke(t.windowBg, lineWidth: 1.5))
                            }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(agent.name)
                                .font(.callout.weight(.medium))
                                .foregroundStyle(t.text)
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                            Text(AgentStatusPresentation(rawValue: agent.status).label)
                                .font(.footnote)
                                .foregroundStyle(AgentStatusPresentation(rawValue: agent.status).color(using: t))
                            if let activity = agent.latestActivity?.nilIfBlank {
                                Text(activity)
                                    .font(.footnote)
                                    .foregroundStyle(t.text3)
                                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                            }
                        }
                        Spacer(minLength: 4)
                        if selectedAgentID == agent.id {
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(t.accent)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(InsetRowButtonStyle(selected: selectedAgentID == agent.id))
                .accessibilityAddTraits(selectedAgentID == agent.id ? .isSelected : [])
                .accessibilityIdentifier("conversation.summary.agent.\(agent.id)")
            }

            if !convo.backgroundTasks.isEmpty {
                Divider().overlay(t.border)
                ForEach(convo.backgroundTasks) { task in
                    backgroundTaskRow(task)
                }
            }
        }
    }

    private func backgroundTaskRow(_ task: BackgroundTaskSnapshot) -> some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        return layout {
            Image(systemName: task.status.isTerminal ? "checkmark.circle" : "clock.arrow.circlepath")
                .foregroundStyle(taskColor(task.status))
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                Text(task.descriptionText.nilIfBlank ?? task.id)
                    .font(.callout.weight(.medium))
                    .foregroundStyle(t.text)
                    .lineLimit(2)
                Text(statusLabel(task.status))
                    .font(.footnote)
                    .foregroundStyle(taskColor(task.status))
                if let error = task.errorText?.nilIfBlank {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(t.danger)
                        .lineLimit(3)
                }
                #if canImport(harness_runtimeFFI)
                if let engine = source as? EngineConversationSource, !engine.isSideChat {
                    Button {
                        expandedTask = expandedTask == task.id ? nil : task.id
                    } label: {
                        Label("chat_tool_verb_output", systemImage: expandedTask == task.id ? "chevron.up" : "chevron.down")
                    }
                    .buttonStyle(.plain)
                    .font(.subheadline)
                    .foregroundStyle(t.accent)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("conversation.summary.output.\(task.id)")
                    if expandedTask == task.id && !convo.sessionTransitionPending {
                        TaskOutputDetail(source: engine, task: task)
                            .id(convo.activeSessionId + ":" + task.id)
                    }
                }
                #endif
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .background(t.surface, in: .rect(cornerRadius: 12))
    }

    private var resourcesContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            let resources = Self.resources(in: convo)
            let apps = PublishedLocalApp.latest(in: convo.selectedAgentItems)
            let widgets = convo.selectedAgentMessages.filter { $0.visualization != nil }
            let paths = convo.selectedAgentID == ConversationModel.mainAgentID ? convo.workspaceAttachments : []
            if resources.isEmpty && apps.isEmpty && widgets.isEmpty && paths.isEmpty {
                emptyRow(String(localized: "chat_summary_resources_empty"), systemImage: "shippingbox")
            } else {
                ForEach(paths, id: \.self) { path in
                    // Display-only metadata, never a URL or a file-opening capability.
                    HStack(spacing: 8) {
                        FileTypeIcon(path: path)
                        Text(verbatim: path).font(.callout.monospaced()).foregroundStyle(t.text)
                    }
                }
                ForEach(apps, id: \.id) { app in LocalAppCard(app: app) }
                ForEach(widgets) { message in
                    if let visualization = message.visualization {
                        VisualizationCardView(sessionId: convo.activeSessionId, visualization: visualization) { followup in
                            dismiss()
                            convo.visualizationFollowup = followup
                        }
                    }
                }
                ForEach(resources) { resource in
                    Button {
                        selectedResource = resource
                    } label: {
                        resourceRow(resource)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("conversation.summary.resource.\(resource.id)")
                }
            }
        }
    }

    private func resourceRow(_ resource: Resource) -> some View {
        HStack(spacing: 10) {
            Image(systemName: resource.icon)
                .foregroundStyle(t.accent)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(resource.title).font(.callout.weight(.medium)).foregroundStyle(t.text)
                Text(resource.detail).font(.footnote).foregroundStyle(t.text3)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.forward")
                .font(.footnote.weight(.semibold))
                .accessibilityHidden(true)
                .foregroundStyle(t.text4)
        }
        .padding(12)
        .background(t.surface, in: .rect(cornerRadius: 12))
    }

    private var planContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            let documents = Self.planDocuments(in: convo)
            if documents.isEmpty {
                emptyRow(String(localized: "chat_summary_plan_empty"), systemImage: "list.bullet.clipboard")
            } else {
                ForEach(Array(documents.enumerated()), id: \.offset) { _, document in
                    PlanDocumentCard(document: document)
                }
            }
        }
    }

    private func emptyRow(_ title: String, systemImage: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: systemImage)
                .foregroundStyle(t.text3)
            Text(title)
                .font(.callout)
                .foregroundStyle(t.text3)
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(t.surface, in: .rect(cornerRadius: 12))
    }

    private func taskColor(_ status: BackgroundTaskSnapshot.Status) -> Color {
        switch status {
        case .running, .pending: return t.accent
        case .completed: return t.ok
        case .failed: return t.danger
        case .paused: return t.text3
        case .cancelled: return t.text4
        }
    }

    fileprivate struct Resource: Identifiable, Hashable {
        let id: String
        let icon: String
        let title: String
        let detail: String
        let url: String
    }

    static func hasChanges(_ convo: ConversationModel) -> Bool {
        !ConversationTurnFileChange.turns(in: convo.selectedAgentItems).isEmpty
    }

    static func hasAgents(_ convo: ConversationModel) -> Bool {
        convo.agentSummaries.contains { $0.id != ConversationModel.mainAgentID } || !convo.backgroundTasks.isEmpty
    }

    static func hasResources(_ convo: ConversationModel) -> Bool {
        (convo.selectedAgentID == ConversationModel.mainAgentID && !convo.workspaceAttachments.isEmpty) ||
            !resources(in: convo).isEmpty || !PublishedLocalApp.latest(in: convo.selectedAgentItems).isEmpty ||
            convo.selectedAgentMessages.contains { $0.visualization != nil }
    }

    private static func resources(in convo: ConversationModel) -> [Resource] {
        convo.selectedAgentMessages.enumerated().flatMap { messageIndex, message in
            message.images.enumerated().map { imageIndex, image in
                Resource(
                    id: "message:\(message.id.uuidString):image:\(imageIndex)",
                    icon: image.mediaType.hasPrefix("image/") ? "photo" : "paperclip",
                    title: image.mediaType.hasPrefix("image/") ? "Image attachment" : "File attachment",
                    detail: "\(image.mediaType) · message \(messageIndex + 1)",
                    url: image.url
                )
            }
        }
    }

    static func planDocuments(in convo: ConversationModel) -> [PlanDocument] {
        var documents = convo.selectedAgentItems.compactMap { item -> [PlanDocument]? in
            guard case let .run(run) = item else { return nil }
            return run.tools.compactMap(\.planDocument)
        }.flatMap { $0 }
        let details = convo.selectedAgentID == ConversationModel.mainAgentID
            ? convo.messageDetails
            : convo.selectedAgentMessageDetails
        documents.append(contentsOf: convo.selectedAgentMessages.flatMap { message -> [PlanDocument] in
            guard message.role != .user else { return [] }
            if let detail = details[message.id], !detail.blocks.isEmpty {
                return detail.blocks.flatMap { block -> [PlanDocument] in
                    switch block {
                    case let .text(text):
                        return PlanDocument.segments(text).compactMap { if case let .plan(plan) = $0 { return plan }; return nil }
                    case let .toolUse(_, tool, input, _):
                        return PlanDocument.tool(tool, json: input).map { [$0] } ?? []
                    default: return []
                    }
                }
            }
            return PlanDocument.segments(message.text).compactMap { if case let .plan(plan) = $0 { return plan }; return nil }
        })
        return documents
    }

    private func statusLabel(_ status: BackgroundTaskSnapshot.Status) -> String {
        switch status {
        case .pending: return String(localized: "chat_plan_state_pending")
        case .running: return String(localized: "chat_status_running")
        case .paused: return String(localized: "settings_status_paused")
        case .completed: return String(localized: "chat_status_completed")
        case .failed: return String(localized: "chat_status_failed")
        case .cancelled: return String(localized: "chat_status_cancelled")
        }
    }
}

private struct AttachmentPreview: View {
    @Environment(\.theme) private var t
    let resource: ConversationSummarySheet.Resource

    var body: some View {
        Group {
            if resource.icon == "photo" {
                NativeImagePreview(source: resource.url)
            } else {
                ScrollView {
                    Text(resource.url)
                        .font(.callout.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(t.windowBg.ignoresSafeArea())
        .navigationTitle(resource.title)
        .navigationBarTitleDisplayMode(.inline)
    }

}

private extension String {
    var nilIfBlank: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

#if canImport(harness_runtimeFFI)
struct TaskOutputDetail: View {
    let source: EngineConversationSource
    let task: BackgroundTaskSnapshot
    @Environment(\.scenePhase) private var scenePhase
    @State private var output: TaskOutputSnapshot?
    @State private var failed = false
    @State private var confirming = false
    @State private var stopping = false
    @State private var stopFailed = false
    @State private var message = ""
    @State private var sending = false
    @State private var accepted: Bool?
    @State private var refresh = 0

    private struct LoadID: Equatable {
        let active: Bool
        let status: BackgroundTaskSnapshot.Status
        let startedAt: UInt64?
        let refresh: Int
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Button("settings_linux_refresh_button") { refresh += 1 }
                if task.status.requiresExecutionLease {
                    Button("settings_linux_stop_task_short", role: .destructive) { confirming = true }
                        .disabled(stopping)
                        .confirmationDialog("teams_speech_confirm_stop", isPresented: $confirming, titleVisibility: .visible) {
                            Button("composer_stop", role: .destructive) {
                                stopping = true
                                stopFailed = false
                                Task {
                                    defer { stopping = false }
                                    do { try await source.stopBackgroundTask(task.id) }
                                    catch is CancellationError {}
                                    catch { stopFailed = true }
                                }
                            }
                        } message: { Text(task.descriptionText.isEmpty ? task.id : task.descriptionText) }
                }
            }.font(.subheadline)
            if stopFailed { Text("chat_task_stop_failed").foregroundStyle(.red) }
            if task.canMessage && source.canMessageTask(task.id) {
                HStack {
                    TextField("chat_task_message", text: $message, axis: .vertical)
                        .lineLimit(1...5)
                        .disabled(sending)
                        .onChange(of: message) { _, text in if !text.isEmpty { accepted = nil } }
                    Button("composer_send") {
                        guard !sending else { return }
                        sending = true
                        accepted = nil
                        let draft = message
                        Task { @MainActor in
                            defer { sending = false }
                            do {
                                try await source.sendTaskMessage(task.id, message: draft)
                                if message == draft { message = "" }
                                accepted = true
                            } catch is CancellationError {}
                            catch { accepted = false }
                        }
                    }
                    .disabled(sending || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                if accepted == true { Text("chat_task_message_sent").font(.caption).foregroundStyle(.secondary) }
                if accepted == false { Text("chat_task_message_failed").font(.caption).foregroundStyle(.red) }
            }
            if failed { Text("chat_task_output_failed").foregroundStyle(.red) }
            if let output {
                if output.truncated { Text("chat_output_truncated").foregroundStyle(.secondary) }
                Text(verbatim: output.content.isEmpty ? String(localized: "cron_no_output") : output.content)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
            } else if !failed { ProgressView() }
        }
        .task(id: LoadID(active: scenePhase == .active, status: task.status, startedAt: task.startedAtMs, refresh: refresh)) {
            guard scenePhase == .active else { return }
            failed = false
            var previous: TaskOutputSnapshot?
            while !Task.isCancelled {
                let reply = await source.readTaskOutput(task.id, previous: previous)
                guard !Task.isCancelled else { return }
                guard let reply else { failed = true; return }
                output = reply
                guard task.status.requiresExecutionLease else { return }
                previous = reply.nextOffset == 0 ? nil : reply
                try? await Task.sleep(for: .milliseconds(1500))
            }
        }
    }
}
#endif
