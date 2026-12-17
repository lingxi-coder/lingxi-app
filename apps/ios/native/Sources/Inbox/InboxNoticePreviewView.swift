import Observation
import SwiftUI

struct InboxNoticePreviewView: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.dismiss) private var dismiss
    let preview: InboxNotificationPreview
    var loadAssistant: (() async -> [String])?
    let openConversation: (String?) -> Void

    @State private var message: TeamMessage?
    @State private var task: TeamTask?
    @State private var assistantText: [String] = []
    @State private var loading = true

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if loading {
                        ProgressView("inbox_notice_loading")
                    } else {
                        if let task, task.state == "awaiting_approval" || task.wait?.kind == "tool_approval" {
                            Label("notifications_kind_approval", systemImage: "checkmark.shield")
                        }
                        if let message {
                            if let name = message.author.displayName, !name.isEmpty {
                                Text(verbatim: name).font(.headline)
                            }
                            if !message.text.isEmpty { Text(verbatim: message.text).textSelection(.enabled) }
                            if message.text.isEmpty && !message.files.isEmpty {
                                Label("inbox_notice_attachment", systemImage: "paperclip")
                            }
                        } else if !assistantText.isEmpty {
                            ForEach(Array(assistantText.enumerated()), id: \.offset) { _, text in
                                Text(verbatim: text).textSelection(.enabled)
                            }
                        } else if task == nil {
                            Label("inbox_notice_unavailable", systemImage: "text.bubble")
                        }
                    }
                    Button("inbox_open_conversation") { openConversation(message?.id ?? preview.target.messageId) }
                        .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
            .navigationTitle(preview.row.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_close") { dismiss() }
                }
            }
        }
        .task(id: preview.id) { await load() }
    }

    private func load() async {
        defer { loading = false }
        let uid = inbox.uid
        if preview.row.ref.kind == .assistant {
            let text = await loadAssistant?() ?? []
            guard !Task.isCancelled, inbox.uid == uid, inbox.notificationPreview?.id == preview.id else { return }
            assistantText = text
        } else {
            guard let uid, await inbox.authorized(preview.row.ref) != nil,
                  !Task.isCancelled, inbox.uid == uid, inbox.notificationPreview?.id == preview.id else { return }
            let transport = InboxTransport(uid: uid)
            let target = preview
            async let messageRequest = try? transport.noticeMessage(target)
            async let taskRequest = try? transport.noticeTask(target)
            let (message, task) = await (messageRequest, taskRequest)
            guard !Task.isCancelled, inbox.uid == uid, inbox.notificationPreview?.id == preview.id else { return }
            self.message = message
            self.task = task?.0
            if let text = task?.1 { assistantText = [text] }
        }
    }
}

@MainActor
@Observable
final class InboxSourceCoverage {
    private var covers: Set<UUID> = []
    var isCovered: Bool { !covers.isEmpty }

    func setCovered(_ covered: Bool, token: UUID) {
        if covered { covers.insert(token) }
        else { covers.remove(token) }
    }
}

extension EnvironmentValues {
    @Entry var inboxSourceCoverage: InboxSourceCoverage?
}

private struct InboxReadCover: ViewModifier {
    @Environment(\.inboxSourceCoverage) private var coverage
    @State private var token = UUID()
    let covered: Bool

    func body(content: Content) -> some View {
        content
            .onChange(of: covered, initial: true) { _, value in coverage?.setCovered(value, token: token) }
            .onDisappear { coverage?.setCovered(false, token: token) }
    }
}

extension View {
    func inboxReadCovered(_ covered: Bool) -> some View {
        modifier(InboxReadCover(covered: covered))
    }

    func onInboxExposure(_ action: @escaping (Bool) -> Void) -> some View {
        onGeometryChange(for: Bool.self) { proxy in
            let frame = proxy.frame(in: .scrollView(axis: .vertical))
            let viewport = proxy.bounds(of: .scrollView(axis: .vertical))?.height ?? 0
            return InboxReadVisibility.isExposed(top: frame.minY, bottom: frame.maxY, viewport: viewport)
        } action: { action($0) }
    }
}
