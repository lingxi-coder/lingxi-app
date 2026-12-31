import SwiftUI

struct UnifiedInboxView: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.theme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Requests and invitations waiting on the contacts page.
    let requests: Int
    /// Increase when the section is tapped again at its root.
    let scrollToTop: Int
    let open: (InboxRow) -> Void
    let openContacts: () -> Void
    let addFriend: () -> Void

    @State private var selection: Set<String> = []
    @State private var selecting = false
    @State private var options = false
    @State private var confirmingReadAll = false
    @State private var searching = false
    @FocusState private var searchFocused: Bool

    private var searchOpen: Bool { searching || !inbox.search.isEmpty }
    private var hasQuery: Bool { InboxTitleSearch.prefix(inbox.search) != nil }
    private var filtered: Bool { inbox.showArchived || inbox.filter != .all }
    private var showEmpty: Bool {
        inbox.visible.isEmpty && !inbox.hasMore && !inbox.loading && inbox.issue == nil
            && !inbox.markingAllRead && (inbox.uid == nil || !inbox.offline)
    }

    var body: some View {
        ScrollViewReader { proxy in
            let rows = inbox.visible
            let pinnedCount = hasQuery ? 0 : rows.prefix { $0.pinOrder != nil }.count
            List {
                if !rows.isEmpty || inbox.hasMore {
                    listStatus
                    if selecting { batchMenu }
                }
                if pinnedCount > 0 {
                    heading("inbox_pinned", id: "inbox.pinned")
                    conversations(rows.prefix(pinnedCount))
                    if pinnedCount < rows.count { heading("inbox_recent", id: "inbox.recent") }
                }
                conversations(rows.dropFirst(pinnedCount))
                if inbox.hasMore { pagination }
                if showEmpty { emptyState }
            }
            .listStyle(.plain)
            .environment(\.defaultMinListRowHeight, 24)
            .accessibilityIdentifier("inbox.list")
            .overlay {
                if rows.isEmpty && !inbox.hasMore && !showEmpty { placeholder }
            }
            .onChange(of: scrollToTop) { _, _ in
                if let first = rows.first {
                    withAnimation(.lxMotion(reduceMotion)) {
                        proxy.scrollTo(pinnedCount > 0 ? "inbox.pinned" : first.id, anchor: .top)
                    }
                }
            }
        }
        .navigationTitle(AppTab.messages.title)
        .safeAreaInset(edge: .top, spacing: 0) {
            if searchOpen { searchField }
        }
        .refreshable { inbox.refreshNow() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { optionsMenu }
        }
        .sheet(isPresented: $options) { UnifiedInboxSettings() }
        .confirmationDialog("inbox_mark_all_read_confirm", isPresented: $confirmingReadAll, titleVisibility: .visible) {
            Button("inbox_mark_all_read", action: inbox.markAllRead)
                .disabled(!inbox.canMarkAllRead)
            Button("common_cancel", role: .cancel) {}
        } message: {
            Text("inbox_mark_all_read_message")
        }
        .onChange(of: inbox.uid) { _, _ in
            options = false; confirmingReadAll = false; selecting = false; selection = []; searching = false
        }
    }

    private func heading(_ title: LocalizedStringKey, id: String) -> some View {
        Text(title)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier(id)
            .listRowInsets(EdgeInsets(top: 4, leading: 8, bottom: 2, trailing: 8))
            .listRowSeparator(.hidden)
            .id(id)
    }

    private func conversations(_ rows: ArraySlice<InboxRow>) -> some View {
        ForEach(rows) { row in
            Button { choose(row) } label: {
                InboxConversationRow(row: row, selection: selecting ? selection.contains(row.key) : nil)
            }
            .buttonStyle(ConversationRowButtonStyle())
            .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
            .listRowSeparator(row.key == rows.first?.key ? .hidden : .automatic, edges: .top)
            .listRowSeparator(row.key == rows.last?.key ? .hidden : .automatic, edges: .bottom)
            .accessibilityIdentifier("inbox.row." + row.key)
            .contextMenu { rowActions(row) }
            .swipeActions(edge: .leading, allowsFullSwipe: false) {
                if row.isUnread || row.needsAttention {
                    Button("inbox_mark_read", systemImage: "envelope.open") { inbox.markRead([row]) }.tint(.blue)
                } else {
                    Button("inbox_mark_unread", systemImage: "envelope.badge") { inbox.markUnread([row]) }.tint(.blue)
                }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                Button(row.archived ? "inbox_unarchive" : "inbox_archive", systemImage: "archivebox") {
                    inbox.preferences([row], patch: .init(archived: !row.archived))
                }.tint(.gray)
            }
        }
    }

    private var pagination: some View {
        Button { inbox.loadMore() } label: {
            Group {
                if inbox.loading {
                    ProgressView().accessibilityLabel("inbox_loading")
                } else {
                    Text(hasQuery ? "inbox_search_more" : "inbox_more")
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44)
        }
        .listRowSeparator(.hidden)
        .disabled(inbox.loading)
    }

    private func closeSearch() {
        searchFocused = false
        searching = false
        inbox.search = ""
    }

    private var searchField: some View {
        HStack(spacing: 4) {
            TextField("inbox_search", text: Binding(get: { inbox.search }, set: { inbox.search = InboxTitleSearch.limited($0) }))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($searchFocused)
                .submitLabel(.search)
                .accessibilityIdentifier("inbox.search")
            Button(action: closeSearch) {
                Image(systemName: "xmark")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .accessibilityLabel("inbox_close_search")
            .accessibilityIdentifier("inbox.close-search")
        }
        .padding(.leading, 12)
        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
        .padding(.horizontal, 8)
        .padding(.bottom, 6)
        .onAppear { searchFocused = true }
    }

    private var optionsMenu: some View {
        @Bindable var inbox = inbox
        return Menu {
            Section {
                if !searchOpen {
                    Button("inbox_search", systemImage: "magnifyingglass") {
                        searching = true
                        searchFocused = true
                    }
                    .accessibilityIdentifier("inbox.search-menu")
                }
                Button(action: openContacts) {
                    Label {
                        if requests > 0 {
                            Text(verbatim: String(localized: "friends_contacts") + " (\(requests))")
                        } else {
                            Text("friends_contacts")
                        }
                    } icon: { Image(systemName: "person.text.rectangle") }
                }
                .accessibilityIdentifier("friends.contacts")
                Button("friends_add", systemImage: "person.badge.plus", action: addFriend)
                    .accessibilityIdentifier("inbox.add-friend")
            }
            Section {
                Picker("inbox_filter", selection: $inbox.filter) {
                    Text("inbox_all").tag(InboxFilter.all)
                    Text("inbox_unread").tag(InboxFilter.unread)
                    Text("inbox_attention").tag(InboxFilter.attention)
                }
                .accessibilityIdentifier("inbox.filter")
                Toggle("inbox_archived", isOn: $inbox.showArchived)
                    .accessibilityIdentifier("inbox.archived")
            }
            Section {
                Button(selecting ? "inbox_select_done" : "inbox_select", systemImage: selecting ? "checkmark" : "checkmark.circle") {
                    selecting.toggle()
                    selection = []
                }
                .disabled(!selecting && inbox.visible.isEmpty)
                if inbox.uid != nil {
                    Button("inbox_mark_shown_read", systemImage: "envelope.open") {
                        inbox.markRead(inbox.visible.filter(\.isUnread))
                    }
                    .disabled(!inbox.visible.contains(where: \.isUnread))
                    Button("inbox_mark_all_read", systemImage: "envelope.open") { confirmingReadAll = true }
                        .disabled(!inbox.canMarkAllRead)
                    Button("inbox_settings", systemImage: "gearshape") { options = true }
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .overlay(alignment: .topTrailing) {
                    if requests > 0 {
                        Circle().fill(.red).frame(width: 7, height: 7)
                            .offset(x: 3, y: -6)
                            .accessibilityHidden(true)
                    }
                }
        }
        .menuOrder(.fixed)
        .tint(filtered ? theme.accent : .primary)
        .accessibilityLabel("inbox_options")
        .accessibilityValue(Text(verbatim: menuValue), isEnabled: filtered || requests > 0)
        .accessibilityIdentifier("inbox.options")
    }

    private var menuValue: String {
        var parts: [String] = []
        if requests > 0 {
            parts.append(String(localized: "friends_contacts"))
            parts.append(String(localized: "tabs_badge_unread \(requests)"))
        }
        if inbox.showArchived { parts.append(String(localized: "inbox_archived")) }
        switch inbox.filter {
        case .all: break
        case .unread: parts.append(String(localized: "inbox_unread"))
        case .attention: parts.append(String(localized: "inbox_attention"))
        }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder private var placeholder: some View {
        if let issue = inbox.issue {
            TeamsStateView(systemImage: "exclamationmark.triangle", title: issueTitle(issue)) {
                Button("common_retry", action: retry)
            }
        } else if inbox.markingAllRead {
            readProgress
        } else if inbox.loading {
            ProgressView("inbox_loading")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("inbox.loading")
                .allowsHitTesting(false)
        } else if inbox.uid != nil && inbox.offline {
            TeamsStateView(systemImage: "wifi.slash", title: "chat_offline") {
                Button("common_retry", action: retry)
            }
        }
    }

    private var emptyState: some View {
        let title: LocalizedStringKey = hasQuery || inbox.filter != .all ? "inbox_no_matches"
            : inbox.showArchived ? "inbox_empty_archived" : "inbox_empty"
        return Text(title)
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .listRowInsets(EdgeInsets(top: 32, leading: 12, bottom: 32, trailing: 12))
            .listRowSeparator(.hidden)
            .accessibilityIdentifier("inbox.empty")
            .allowsHitTesting(false)
    }

    @ViewBuilder private var listStatus: some View {
        if let issue = inbox.issue {
            Button(action: retry) {
                Label(issueTitle(issue), systemImage: "exclamationmark.circle")
                    .font(.subheadline)
                    .frame(minHeight: 44)
            }
        } else if inbox.offline && !inbox.visible.isEmpty {
            HStack(spacing: 6) {
                if inbox.loading {
                    ProgressView().controlSize(.small).accessibilityHidden(true)
                    Text("inbox_loading")
                } else {
                    Image(systemName: "wifi.slash").accessibilityHidden(true)
                    Text("inbox_offline_saved")
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("inbox.connection")
            .listRowSeparator(.hidden)
        }
        if inbox.markingAllRead { readProgress }
    }

    private var readProgress: some View {
        ProgressView("inbox_read_batch_running")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .accessibilityIdentifier("inbox.read-batch-progress")
    }

    private func retry() {
        inbox.clearIssue()
        inbox.refreshNow()
    }

    private var batchMenu: some View {
        let selected = inbox.visible.filter { selection.contains($0.key) }
        let archived = selected.filter(\.archived)
        let unarchived = selected.filter { !$0.archived }
        return Menu("inbox_selected_actions \(selected.count)", systemImage: "checkmark.circle") {
            Button("inbox_mark_read") { inbox.markRead(selected); selection = [] }
            Button("inbox_mark_unread") { inbox.markUnread(selected); selection = [] }
            Button("inbox_mute") { inbox.preferences(selected, patch: .init(notificationMode: InboxNotificationMode.none)); selection = [] }
            if !unarchived.isEmpty {
                Button("inbox_archive") {
                    inbox.preferences(unarchived, patch: .init(archived: true))
                    selection = []
                }
            }
            if !archived.isEmpty {
                Button("inbox_unarchive") {
                    inbox.preferences(archived, patch: .init(archived: false))
                    selection = []
                }
            }
        }
        .frame(minHeight: 44)
        .disabled(selected.isEmpty)
    }

    @ViewBuilder
    private func rowActions(_ row: InboxRow) -> some View {
        if row.isUnread || row.needsAttention { Button("inbox_mark_read") { inbox.markRead([row]) } }
        if !row.isUnread { Button("inbox_mark_unread") { inbox.markUnread([row]) } }
        if row.pinOrder == nil {
            Button("inbox_pin") { inbox.preferences([row], patch: .init(pinOrder: InboxPush.now)) }
        } else {
            Button("inbox_unpin") { inbox.preferences([row], patch: .init(clearPin: true)) }
            if !hasQuery {
                Button("inbox_pin_move_up", systemImage: "arrow.up") { inbox.movePin(row, by: -1) }
                    .disabled(!inbox.canMovePin(row, by: -1))
                Button("inbox_pin_move_down", systemImage: "arrow.down") { inbox.movePin(row, by: 1) }
                    .disabled(!inbox.canMovePin(row, by: 1))
            }
        }
        InboxChannelNotificationMenu(row: row)
        Button(row.archived ? "inbox_unarchive" : "inbox_archive") {
            inbox.preferences([row], patch: .init(archived: !row.archived))
        }
        if let sharing = inbox.localAssistantSharing(row) {
            Button(sharing ? "inbox_summary_keep_local" : "inbox_summary_allow_sync", systemImage: sharing ? "iphone" : "icloud") {
                inbox.setLocalAssistantSharing(!sharing, row: row)
            }
        }
    }

    private func choose(_ row: InboxRow) {
        if selecting {
            if selection.remove(row.key) == nil { selection.insert(row.key) }
        } else { open(row) }
    }

    private func issueTitle(_ issue: InboxStore.Issue) -> LocalizedStringKey {
        switch issue {
        case .storage: "inbox_storage_unavailable"
        case .backpressure: "inbox_outbox_full"
        case .sync: "inbox_sync_waiting"
        case .unavailable: "inbox_conversation_unavailable"
        case .readBatchUnavailable: "inbox_read_batch_failed"
        case .preferenceConflict: "inbox_preference_changed"
        }
    }
}

/// Mirrors the status and preview precedence in packages/inbox/InboxList.tsx.
struct InboxConversationSummary {
    let title: String
    let preview: ConversationPreview
    let attention: Bool
    let context: String

    init(_ row: InboxRow, draft: String?) {
        let category = switch row.category {
        case .assistant: String(localized: "inbox_assistant")
        case .friend: String(localized: "friends_title")
        case .team: String(localized: "teams_title")
        case .service: String(localized: "inbox_service")
        }
        let title = row.title.isEmpty ? category : row.title
        self.title = title
        let source = JSText.trim(row.sourceLabel ?? "")
        let issue: String
        if row.state == "waiting_for_approval" || row.attentionKind == "approval" {
            issue = String(localized: "inbox_approval")
        } else if row.state == "waiting_for_input" || row.attentionKind == "input" {
            issue = String(localized: "inbox_input")
        } else if row.state == "failed" || row.attentionKind == "failure" {
            issue = String(localized: "inbox_failure")
        } else if row.offline {
            issue = String(localized: "remote_offline")
        } else {
            issue = ""
        }
        attention = !issue.isEmpty
        let status = issue.isEmpty && row.state == "running" ? String(localized: "chat_agent_group_running") : issue

        let message: String
        if let draft, !draft.isEmpty { message = String(localized: "inbox_draft \(draft)") }
        else if row.previewRecalled == true { message = String(localized: "teams_message_recalled") }
        else { message = row.preview }
        let excerpt = [status, message].filter { !$0.isEmpty }.joined(separator: " · ")
        let byline = !source.isEmpty && source != JSText.trim(title)
            && !excerpt.isEmpty ? source : nil
        let text = excerpt.isEmpty ? (source.isEmpty ? category : source) : excerpt
        preview = ConversationPreview(text: text, byline: byline)
        context = [
            source.isEmpty ? category : source,
            row.notificationMode == .none ? String(localized: "inbox_muted") : ""
        ].filter { !$0.isEmpty && $0 != byline && $0 != title && $0 != text }.joined(separator: " · ")
    }
}

private struct InboxConversationRow: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.theme) private var theme
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.isWideLayout) private var wide
    let row: InboxRow
    let selection: Bool?

    var body: some View {
        let summary = InboxConversationSummary(row, draft: inbox.draftPreview(row))
        let active = wide && selection == nil && inbox.activeRow?.ref == row.ref
        HStack(spacing: 8) {
            if let selection {
                Image(systemName: selection ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selection ? theme.accent : Color.secondary)
                    .accessibilityHidden(true)
            }
            ConversationListRow(title: summary.title, preview: summary.preview,
                                time: TeamsTimeText.listTime(atMs: row.lastActivityAt > 0 ? row.lastActivityAt : nil, locale: locale),
                                unread: row.isUnread, compact: true, attention: summary.attention) {
                PersonAvatar(id: row.peerUid ?? row.ref.conversationId, name: summary.title, size: 36)
            } badges: { badges }
        }
        .background(active ? theme.accent.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 10))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue(Text(verbatim: summary.context), isEnabled: !summary.context.isEmpty)
        .accessibilityAddTraits(active || selection == true ? .isSelected : [])
    }

    private var badges: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 4))
        return layout {
            if let mentions = TeamsText.badge(row.mentionCount) {
                chip("@" + mentions).accessibilityLabel(Text("inbox_mentions \(row.mentionCount)"))
            }
            if let pending = TeamsText.badge(row.pendingActionCount) {
                chip("!" + pending).accessibilityLabel(Text("inbox_pending \(row.pendingActionCount)"))
            }
            if row.isUnread {
                TeamsUnreadBadge(count: row.unreadCount, manual: row.manualUnread)
            }
        }
    }

    private func chip(_ text: String) -> some View {
        Text(verbatim: text)
            .font(.caption2)
            .monospacedDigit()
            .padding(.horizontal, 3)
            .padding(.vertical, 1)
            .background(Color.primary.opacity(0.09), in: RoundedRectangle(cornerRadius: 4))
    }
}

private struct UnifiedInboxSettings: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle("inbox_sync_assistant", isOn: Binding(get: { inbox.assistantSync }, set: inbox.setAssistantSync))
                } footer: {
                    Text("inbox_sync_assistant_footer")
                }
                Section {
                    Toggle("inbox_receipts", isOn: Binding(get: { inbox.dmReceipts }, set: inbox.setDMReceipts))
                        .disabled(!inbox.dmReceiptsReady)
                    if !inbox.dmReceiptsReady {
                        if inbox.dmReceiptsLoading {
                            ProgressView().accessibilityLabel("inbox_loading")
                        } else {
                            Button("common_retry", action: inbox.refreshAccountPreferences)
                        }
                    }
                } footer: {
                    Text("inbox_receipts_footer")
                }
            }
            .navigationTitle("inbox_settings")
            .task { inbox.refreshAccountPreferences() }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("common_done") { dismiss() } }
            }
        }
    }
}


struct InboxChannelNotificationMenu: View {
    @Environment(InboxStore.self) private var inbox
    let row: InboxRow

    var body: some View {
        Menu("notifications_title", systemImage: row.notificationMode == .none ? "bell.slash" : "bell") {
            Picker("notifications_title", selection: Binding(get: { row.notificationMode }, set: { mode in
                inbox.preferences([row], patch: .init(notificationMode: mode))
            })) {
                Text("inbox_notifications_all").tag(InboxNotificationMode.all)
                Text("inbox_notifications_mentions").tag(InboxNotificationMode.mentions)
                Text("inbox_muted").tag(InboxNotificationMode.none)
            }
            if row.notificationMode == .none {
                Button("inbox_unmute") {
                    inbox.preferences([row], patch: .init(notificationMode: row.unmutedNotificationMode))
                }
            }
        }
    }
}
