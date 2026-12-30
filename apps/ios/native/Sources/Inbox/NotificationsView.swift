import SwiftUI

struct NotificationsView: View {
    @Environment(InboxStore.self) private var inbox
    let navigation: AppNavigationModel
    @State private var expanded: Set<String> = []

    var body: some View {
        let notifications = inbox.notifications
        NavigationStack {
            List {
                if notifications.storageFailed {
                    Label("teams_messages_storage_error", systemImage: "exclamationmark.triangle")
                        .font(.subheadline)
                        .listRowSeparator(.hidden)
                }
                if notifications.offline {
                    Label("chat_offline", systemImage: "wifi.slash")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .listRowSeparator(.hidden)
                }
                ForEach(notifications.groups) { group in
                    if group.rows.count == 1, let item = group.rows.first { row(item) }
                    else if let first = group.rows.first {
                        DisclosureGroup(isExpanded: Binding(get: { expanded.contains(group.id) }, set: { open in
                            if open { expanded.insert(group.id) } else { expanded.remove(group.id) }
                        })) {
                            if expanded.contains(group.id) { ForEach(group.rows) { row($0) } }
                        } label: {
                            NotificationListLabel(summary: NotificationSummary(first, group: group))
                        }
                        .accessibilityIdentifier("notifications.group")
                    }
                }
                if notifications.loading {
                    if !notifications.items.isEmpty {
                        loadingIndicator.listRowSeparator(.hidden)
                    }
                } else if notifications.hasMore {
                    Button { notifications.more() } label: {
                        Text("notifications_more")
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .listRowSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .overlay {
                if notifications.items.isEmpty {
                    if notifications.loading {
                        loadingIndicator
                    } else if !notifications.hasMore && !notifications.offline && !notifications.storageFailed {
                        ContentUnavailableView("notifications_empty", systemImage: "bell")
                            .allowsHitTesting(false)
                    }
                }
            }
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

    private var loadingIndicator: some View {
        ProgressView()
            .accessibilityLabel("teams_loading")
            .frame(maxWidth: .infinity, minHeight: 44)
            .allowsHitTesting(false)
    }

    private func row(_ item: NotificationRow) -> some View {
        Button {
            Task { await inbox.openNotification(item.id) }
        } label: {
            NotificationListLabel(summary: NotificationSummary(item))
        }
        .buttonStyle(ConversationRowButtonStyle())
        .accessibilityIdentifier("notifications.entry." + item.id)
    }
}

struct NotificationSummary {
    enum Tone { case accent, pending, positive, negative, neutral }

    let title: String
    let subtitle: String
    let symbol: String
    let tone: Tone
    let unread: Bool
    let lastActivityAt: Int64

    init(_ item: NotificationRow, group: NotificationGroup? = nil) {
        title = JSText.isBlank(item.title) ? String(localized: "inbox_notification_title") : item.title
        lastActivityAt = item.lastActivityAt
        unread = group?.rows.contains { $0.seenAt == nil } ?? (item.seenAt == nil)

        let result: String? = switch item.result {
        case "accepted": String(localized: "notifications_result_accepted")
        case "approved": String(localized: "notifications_result_approved")
        case "declined": String(localized: "notifications_result_declined")
        case "processed": String(localized: "notifications_result_processed")
        case "unavailable": String(localized: "notifications_result_unavailable")
        default: nil
        }

        let kind: String
        switch item.kind {
        case "invite": (symbol, kind) = ("person.badge.plus", String(localized: "notifications_kind_invite"))
        case "mention": (symbol, kind) = ("at", String(localized: "notifications_kind_mention"))
        case "reply": (symbol, kind) = ("arrowshape.turn.up.left", String(localized: "notifications_kind_reply"))
        case "dm": (symbol, kind) = ("bubble.left", String(localized: "notifications_kind_dm"))
        case "approval":
            symbol = "checkmark.shield"
            kind = result == nil ? String(localized: "notifications_kind_approval") : String(localized: "teams_approval_tag")
        case "input":
            symbol = "questionmark.bubble"
            kind = result == nil ? String(localized: "notifications_kind_input") : String(localized: "services_question")
        case "completion": (symbol, kind) = ("checkmark.circle", String(localized: "notifications_kind_completion"))
        case "failure": (symbol, kind) = ("exclamationmark.triangle", String(localized: "notifications_kind_failure"))
        default:
            symbol = group == nil ? "text.bubble" : "bubble.left.and.bubble.right"
            kind = group.map { String(localized: "notifications_messages \($0.rows.count)") }
                ?? String(localized: "notifications_kind_message")
        }
        subtitle = TeamsStreamLogic.joinedLine([item.sourceLabel, kind, result])
        if result != nil {
            tone = item.result == "accepted" || item.result == "approved" ? .positive : .neutral
        } else {
            tone = switch item.kind {
            case "approval", "input": .pending
            case "completion": .positive
            case "failure": .negative
            default: .accent
            }
        }
    }
}

private struct NotificationListLabel: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.messageBodySize) private var bodySize
    @Environment(\.locale) private var locale
    @Environment(\.theme) private var theme
    let summary: NotificationSummary

    private var color: Color {
        switch summary.tone {
        case .accent: theme.accent
        case .pending: theme.statusTesting
        case .positive: theme.ok
        case .negative: theme.danger
        case .neutral: theme.text3
        }
    }

    var body: some View {
        let accessible = typeSize.isAccessibilitySize
        let time = TeamsTimeText.listTime(atMs: summary.lastActivityAt > 0 ? summary.lastActivityAt : nil, locale: locale)
        let columns = accessible ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(spacing: 12))
        let headline = typeSize >= .xxLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        columns {
            Image(systemName: summary.symbol)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(color)
                .frame(width: 36, height: 36)
                .background(color.opacity(0.11), in: Circle())
                .overlay(alignment: .topTrailing) {
                    if summary.unread {
                        Circle().fill(.tint).frame(width: 9, height: 9)
                            .background(Circle().fill(.background).padding(-2))
                    }
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                headline {
                    Text(verbatim: summary.title)
                        .font(.system(size: bodySize, weight: summary.unread ? .semibold : .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(accessible ? nil : 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !time.isEmpty {
                        Text(verbatim: time)
                            .font(.footnote).monospacedDigit().foregroundStyle(theme.text3)
                            .fixedSize(horizontal: !accessible, vertical: true)
                    }
                }
                Text(verbatim: summary.subtitle)
                    .secondaryTypography().foregroundStyle(theme.text3)
                    .lineLimit(accessible ? nil : 2)
                    .truncationMode(.middle)
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue(Text("notifications_unseen"), isEnabled: summary.unread)
    }
}
