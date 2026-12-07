import SwiftUI

struct NotificationsView: View {
    @Environment(InboxStore.self) private var inbox
    let navigation: AppNavigationModel
    @State private var expanded: Set<String> = []

    var body: some View {
        let notifications = inbox.notifications
        NavigationStack {
            List {
                if notifications.loading { ProgressView() }
                if notifications.storageFailed { Label("teams_messages_storage_error", systemImage: "exclamationmark.triangle") }
                if notifications.offline { Label("chat_offline", systemImage: "wifi.slash") }
                if notifications.items.isEmpty && !notifications.loading && !notifications.offline {
                    ContentUnavailableView("notifications_empty", systemImage: "bell")
                }
                ForEach(notifications.groups) { group in
                    if group.rows.count == 1, let item = group.rows.first { row(item) }
                    else if let first = group.rows.first {
                        DisclosureGroup(isExpanded: Binding(get: { expanded.contains(group.id) }, set: { open in
                            if open { expanded.insert(group.id) } else { expanded.remove(group.id) }
                        })) {
                            if expanded.contains(group.id) { ForEach(group.rows) { row($0) } }
                        } label: {
                            VStack(alignment: .leading) {
                                Text(first.title).font(.headline)
                                Text("notifications_messages \(group.rows.count)").font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("notifications.group")
                    }
                }
                if notifications.hasMore {
                    Button("notifications_more") { notifications.more() }.disabled(notifications.loading)
                }
            }
            .listStyle(.plain)
            .navigationTitle(AppTab.notifications.title)
            .mainDrawerToolbar(.notifications)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("settings_title_main", systemImage: "gearshape") {
                        navigation.showSettings(.main, origin: .notifications)
                    }
                    .labelStyle(.iconOnly)
                    .accessibilityIdentifier("settings.gear")
                }
            }
            .refreshable { notifications.changed() }
            .accessibilityIdentifier("notifications.list")
        }
        .onChange(of: navigation.selectedTab, initial: true) { _, tab in notifications.show(tab == .notifications) }
        .onDisappear { notifications.show(false) }
    }

    private func row(_ item: NotificationRow) -> some View {
        Button {
            Task { await inbox.openNotification(item.id) }
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(item.title).font(.headline)
                    HStack(spacing: 5) {
                        if !item.sourceLabel.isEmpty { Text(item.sourceLabel) }
                        Text(kind(item.kind))
                        if let result = result(item.result) { Text(result) }
                    }
                    .font(.subheadline).foregroundStyle(.secondary)
                    Text(Date(timeIntervalSince1970: Double(item.lastActivityAt) / 1_000), style: .relative)
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if item.seenAt == nil {
                    Image(systemName: "circle.fill")
                        .font(.caption2).foregroundStyle(Color.accentColor)
                        .accessibilityLabel("notifications_unseen")
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("notifications.entry." + item.id)
    }

    private func kind(_ kind: String) -> LocalizedStringKey {
        switch kind {
        case "invite": "notifications_kind_invite"
        case "mention": "notifications_kind_mention"
        case "reply": "notifications_kind_reply"
        case "dm": "notifications_kind_dm"
        case "approval": "notifications_kind_approval"
        case "input": "notifications_kind_input"
        case "completion": "notifications_kind_completion"
        case "failure": "notifications_kind_failure"
        default: "notifications_kind_message"
        }
    }

    private func result(_ value: String?) -> LocalizedStringKey? {
        switch value {
        case "accepted": "notifications_result_accepted"
        case "approved": "notifications_result_approved"
        case "declined": "notifications_result_declined"
        case "processed": "notifications_result_processed"
        case "unavailable": "notifications_result_unavailable"
        default: nil
        }
    }
}
