import SwiftUI

struct InboxNoticePreviewView: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.dismiss) private var dismiss
    let preview: InboxNotificationPreview
    var loadAssistant: (() async -> [String])?
    let openConversation: () -> Void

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
                    Button("inbox_open_conversation", action: openConversation)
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
            guard let uid, await inbox.authorized(preview.row.ref) != nil else { return }
            let transport = InboxTransport(uid: uid)
            let message = try? await transport.noticeMessage(preview)
            let task = try? await transport.noticeTask(preview)
            guard !Task.isCancelled, inbox.uid == uid, inbox.notificationPreview?.id == preview.id else { return }
            self.message = message
            self.task = task?.0
            if let text = task?.1 { assistantText = [text] }
        }
    }
}
