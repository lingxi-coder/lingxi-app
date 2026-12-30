import SwiftUI

struct TasksStatusPanel: View {
    @Environment(\.theme) private var theme
    let tasks: [BackgroundTaskSnapshot]
    struct TaskCounts: Equatable {
        let total: Int
        let queued: Int
        let running: Int
        let succeeded: Int
        let failed: Int
        let paused: Int
        let cancelled: Int
    }

    static func taskCounts(_ tasks: [BackgroundTaskSnapshot]) -> TaskCounts {
        TaskCounts(
            total: tasks.count,
            queued: tasks.filter { $0.status == .pending }.count,
            running: tasks.filter { $0.status == .running }.count,
            succeeded: tasks.filter { $0.status == .completed }.count,
            failed: tasks.filter { $0.status == .failed }.count,
            paused: tasks.filter { $0.status == .paused }.count,
            cancelled: tasks.filter { $0.status == .cancelled }.count
        )
    }

    var body: some View {
        let failures = tasks.filter { $0.status == .failed }
        if !failures.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("chat_execution_tasks")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(theme.text2)
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(failures) { task in
                            Label(task.descriptionText.isEmpty ? task.id : task.descriptionText,
                                  systemImage: "exclamationmark.circle")
                                .font(.caption)
                                .foregroundStyle(theme.danger)
                            if let reason = task.errorText, !reason.isEmpty {
                                Text(reason)
                                    .font(.caption2)
                                    .foregroundStyle(theme.danger)
                                    .lineLimit(3)
                                    .padding(.leading, 22)
                                    .accessibilityIdentifier("chat.tasks-panel.failure-reason")
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 240)
                .scrollBounceBehavior(.basedOnSize)
            }
            .accessibilityIdentifier("chat.tasks-panel")
        }
    }
}
