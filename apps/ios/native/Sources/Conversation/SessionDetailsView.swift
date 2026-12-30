import SwiftUI

/// A focused read-only view of the current session's execution context.
///
/// The conversation model already owns the structured execution trace, so this
/// screen deliberately derives its sections from that one source of truth. It
/// stays useful for an empty session too: the overview still identifies the
/// workspace and model, while the execution sections explain that there is no
/// data yet.
struct SessionDetailsView: View {
    @Environment(\.theme) private var t

    let session: SessionRef
    let workspacePath: String
    let onOpenTerminal: () -> Void

    @State private var selectedTask: SessionTaskRow?
    @ObservedObject private var convo: ConversationModel

    init(
        session: SessionRef,
        source: any ConversationSource,
        workspacePath: String,
        onOpenTerminal: @escaping () -> Void
    ) {
        self.session = session
        self.workspacePath = workspacePath
        self.onOpenTerminal = onOpenTerminal
        self.convo = source.model
    }

    private func collectRuns() -> [ConversationExecutionRun] {
        convo.items.compactMap { item in
            guard case let .run(run) = item else { return nil }
            return run
        }
    }

    private func workers(in runs: [ConversationExecutionRun]) -> [ConversationCoordinatorWorker] {
        var seen = Set<String>()
        return runs.flatMap(\.workers).filter { seen.insert($0.id).inserted }
    }

    private func tasks(in runs: [ConversationExecutionRun]) -> [SessionTaskRow] {
        runs.flatMap { run in
            let toolRows = run.tools.map { tool in
                SessionTaskRow(
                    id: "tool:\(run.id):\(tool.id)",
                    title: tool.tool,
                    detail: [tool.header.map(ToolDisplayText.title), tool.inputSummary,
                             tool.display?.body]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n"),
                    status: tool.status.label,
                    accent: taskColor(tool.status)
                )
            }
            let shellRows = run.shellCards.map { shell in
                SessionTaskRow(
                    id: "shell:\(run.id):\(shell.taskId)",
                    title: shell.command.isEmpty ? "Shell" : shell.command,
                    detail: shell.cwd,
                    status: shell.status.label,
                    accent: shellColor(shell.status)
                )
            }
            return toolRows + shellRows
        }
    }

    private func planEntries(in runs: [ConversationExecutionRun]) -> [PlanDocument] {
        runs.flatMap { $0.tools.compactMap(\.planDocument) } + convo.messages.flatMap { message -> [PlanDocument] in
            guard message.role != .user else { return [] }
            if let detail = convo.messageDetails[message.id], !detail.blocks.isEmpty {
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
        }
    }

    var body: some View {
        let runs = collectRuns()
        let workers = workers(in: runs)
        let tasks = tasks(in: runs)
        let planEntries = planEntries(in: runs)
        return ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                overviewCard(runs: runs, workerCount: workers.count, taskCount: tasks.count)
                executionSection(
                    title: String(localized: "session_details_agents"),
                    subtitle: String(localized: "session_details_agents_subtitle"),
                    icon: "person.2.fill"
                ) {
                    if workers.isEmpty {
                        emptyRow(
                            icon: "person.2",
                            title: String(localized: "session_details_no_agents")
                        )
                    } else {
                        ForEach(workers) { worker in
                            workerRow(worker)
                        }
                    }
                }
                executionSection(
                    title: String(localized: "session_details_tasks"),
                    subtitle: String(localized: "session_details_tasks_subtitle"),
                    icon: "checklist"
                ) {
                    if tasks.isEmpty {
                        emptyRow(
                            icon: "checklist",
                            title: String(localized: "session_details_no_tasks")
                        )
                    } else {
                        ForEach(tasks) { task in
                            Button { selectedTask = task } label: { taskRow(task) }
                                .buttonStyle(.plain)
                                .accessibilityHint("session_details_open_task_hint")
                        }
                    }
                }
                executionSection(
                    title: String(localized: "session_details_plan"),
                    subtitle: String(localized: "session_details_plan_subtitle"),
                    icon: "list.bullet.clipboard"
                ) {
                    if planEntries.isEmpty {
                        emptyRow(
                            icon: "list.bullet.clipboard",
                            title: String(localized: "session_details_no_plan")
                        )
                    } else {
                        ForEach(Array(planEntries.enumerated()), id: \.offset) { index, entry in
                            PlanDocumentCard(document: entry)
                        }
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 16)
            .padding(.bottom, 28)
        }
        .scrollIndicators(.hidden)
        .background {
            t.windowBg.ignoresSafeArea()
        }
        .navigationTitle("session_details_title")
        .sheet(item: $selectedTask) { task in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Label(task.status, systemImage: "circle.fill")
                            .foregroundStyle(task.accent)
                        Text(task.title).font(.headline)
                        if let detail = task.detail { Text(detail).font(.system(.body, design: .monospaced)) }
                    }
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                }
                .background(t.windowBg)
                .navigationTitle("session_details_tasks")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("common_close") { selectedTask = nil }
                    }
                }
            }
            .environment(\.theme, t)
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .accessibilityIdentifier("conversation.task-detail-sheet")
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: onOpenTerminal) {
                    Label("settings_linux_section_terminal", systemImage: "terminal")
                }
                .foregroundStyle(t.accent)
                .accessibilityIdentifier("session-details.open-terminal")
            }
        }
        .accessibilityIdentifier("session-details.root")
    }

    private func overviewCard(runs: [ConversationExecutionRun], workerCount: Int, taskCount: Int) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top, spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(LinearGradient(
                            colors: [t.accent, t.accent2],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ))
                    Image(systemName: "waveform.path.ecg")
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(.white)
                }
                .frame(width: 52, height: 52)

                VStack(alignment: .leading, spacing: 5) {
                    Text(convo.sessionReference(for: session.id, cachedTitle: session.title).title)
                        .font(.system(.title3, design: .rounded).weight(.bold))
                        .foregroundStyle(t.text)
                        .lineLimit(2)
                    Text(session.id)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(t.text4)
                        .lineLimit(1)
                        .textSelection(.enabled)
                }
                Spacer(minLength: 0)
            }

            Divider().overlay(t.border)

            VStack(alignment: .leading, spacing: 10) {
                detailLine(icon: "folder.fill", label: String(localized: "session_details_workspace"), value: workspacePath)
                detailLine(icon: "cpu", label: String(localized: "session_details_model"), value: modelName)
                detailLine(icon: "bubble.left.and.bubble.right.fill", label: String(localized: "session_details_messages"), value: "\(convo.messages.count)")
            }

            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                metric(value: "\(runs.count)", label: String(localized: "session_details_runs"), color: t.accent)
                metric(value: "\(workerCount)", label: String(localized: "session_details_agent_count"), color: t.accent2)
                metric(value: "\(taskCount)", label: String(localized: "session_details_task_count"), color: t.accent3)
                metric(value: statusLabel(runs.last?.status), label: String(localized: "session_details_status"), color: statusColor(runs.last?.status))
            }
        }
        .padding(16)
        .background(t.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(t.borderStrong.opacity(0.7), lineWidth: 1)
        }
    }

    private var modelName: String {
        convo.activeModelSource ?? (convo.activeModelId.isEmpty ? String(localized: "composer_loading_model") : convo.activeModelId)
    }

    private func statusLabel(_ status: ConversationExecutionStatus?) -> String {
        if convo.streaming { return String(localized: "chat_status_running") }
        return status?.label ?? String(localized: "session_details_status_ready")
    }

    private func statusColor(_ status: ConversationExecutionStatus?) -> Color {
        if convo.streaming { return t.accent }
        switch status {
        case .completed: return t.ok
        case .failed: return t.danger
        default: return t.text3
        }
    }

    private func detailLine(icon: String, label: String, value: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(t.text3)
                .frame(width: 18)
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(t.text3)
            Spacer(minLength: 8)
            Text(value)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(t.text2)
                .multilineTextAlignment(.trailing)
                .lineLimit(2)
                .textSelection(.enabled)
        }
    }

    private func metric(value: String, label: String, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(value)
                .font(.system(.body, design: .rounded).weight(.bold))
                .foregroundStyle(color)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(t.text4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(11)
        .background(t.windowBg.opacity(0.72), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
    }

    private func executionSection<Content: View>(
        title: String,
        subtitle: String,
        icon: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(t.accent)
                    .frame(width: 30, height: 30)
                    .background(t.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(.callout, design: .rounded).weight(.bold))
                        .foregroundStyle(t.text)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(t.text4)
                }
            }
            VStack(alignment: .leading, spacing: 8, content: content)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(t.surface.opacity(0.72), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(t.border, lineWidth: 0.7)
                }
        }
    }

    private func workerRow(_ worker: ConversationCoordinatorWorker) -> some View {
        HStack(spacing: 10) {
            AgentAvatar(agentID: worker.id, size: 32)
            VStack(alignment: .leading, spacing: 2) {
                Text(worker.name)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(t.text)
                Text(worker.agentType)
                    .font(.caption)
                    .foregroundStyle(t.text4)
            }
            Spacer()
            Text(worker.status)
                .font(.caption.weight(.medium))
                .foregroundStyle(t.text3)
        }
    }

    private func taskRow(_ task: SessionTaskRow) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Circle()
                .fill(task.accent)
                .frame(width: 8, height: 8)
                .padding(.top, 5)
            VStack(alignment: .leading, spacing: 3) {
                Text(task.title)
                    .font(.system(.footnote, design: .monospaced).weight(.semibold))
                    .foregroundStyle(t.text)
                    .lineLimit(2)
                if let detail = task.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(t.text4)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 4)
            Text(task.status)
                .font(.caption.weight(.medium))
                .foregroundStyle(task.accent)
        }
    }

    private func emptyRow(icon: String, title: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.subheadline)
                .foregroundStyle(t.text4)
            Text(title)
                .font(.footnote)
                .foregroundStyle(t.text4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
    }

    private func taskColor(_ status: ConversationToolStatus) -> Color {
        switch status {
        case .running: return t.accent
        case .completed: return t.ok
        case .failed: return t.danger
        case .cancelled, .unknown: return t.text3
        }
    }

    private func shellColor(_ status: ConversationShellStatus) -> Color {
        switch status {
        case .running: return t.accent
        case .completed: return t.ok
        case .failed, .timedOut: return t.danger
        case .cancelled: return t.text3
        }
    }
}

private struct SessionTaskRow: Identifiable {
    let id: String
    let title: String
    let detail: String?
    let status: String
    let accent: Color
}
