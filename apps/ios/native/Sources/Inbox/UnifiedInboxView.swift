import SwiftUI

struct UnifiedInboxView: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(TeamsWorkspace.self) private var teams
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

    var body: some View {
        @Bindable var inbox = inbox
        ScrollViewReader { proxy in
        List {
            if !inbox.visible.isEmpty || inbox.hasMore {
                listStatus
                if selecting { batchMenu }
            }
            ForEach(inbox.visible) { row in
                Button { choose(row) } label: {
                    InboxConversationRow(row: row, teamName: row.category == .team
                        ? teams.teams.first(where: { $0.id == row.ref.sourceId })?.name : nil,
                        selection: selecting ? selection.contains(row.key) : nil)
                }
                .buttonStyle(ConversationRowButtonStyle())
                .listRowInsets(.vertical, 6)
                .listRowSeparator(row.key == inbox.visible.first?.key ? .hidden : .automatic, edges: .top)
                .listRowSeparator(row.key == inbox.visible.last?.key ? .hidden : .automatic, edges: .bottom)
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
            if inbox.hasMore {
                Button { inbox.loadMore() } label: {
                    Group {
                        if inbox.loading {
                            ProgressView().accessibilityLabel("inbox_loading")
                        } else {
                            Text("inbox_more")
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
                .listRowSeparator(.hidden)
                .disabled(inbox.loading)
            }
        }
        .listStyle(.plain)
        .accessibilityIdentifier("inbox.list")
        .overlay {
            if inbox.visible.isEmpty && !inbox.hasMore { placeholder }
        }
        .onChange(of: scrollToTop) { _, _ in
            if let first = inbox.visible.first { withAnimation(.lxMotion(reduceMotion)) { proxy.scrollTo(first.id, anchor: .top) } }
        }
        }
        .navigationTitle(AppTab.messages.title)
        .navigationSubtitle(viewSubtitle)
        .safeAreaInset(edge: .top, spacing: 0) {
            if searching || !inbox.search.isEmpty {
                HStack {
                    TextField("inbox_search", text: $inbox.search)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($searchFocused)
                        .submitLabel(.search)
                        .accessibilityIdentifier("inbox.search")
                    Button {
                        searchFocused = false
                        searching = false
                        inbox.search = ""
                    } label: {
                        Image(systemName: "xmark").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("common_close")
                    .accessibilityIdentifier("inbox.close-search")
                }
                .padding(.leading, 12)
                .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
                .onAppear { searchFocused = true }
            }
        }
        .refreshable { inbox.refreshNow() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: openContacts) {
                    Image(systemName: "person.text.rectangle")
                        .overlay(alignment: .topTrailing) {
                            if requests > 0 { Circle().fill(.red).frame(width: 8, height: 8).offset(x: 4, y: -4) }
                        }
                }
                .accessibilityLabel(Text("friends_contacts"))
                .accessibilityValue(Text("tabs_badge_unread \(requests)"), isEnabled: requests > 0)
                .accessibilityIdentifier("friends.contacts")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu("inbox_options", systemImage: "ellipsis") {
                    Picker("inbox_filter", selection: $inbox.filter) {
                        Text("inbox_all").tag(InboxFilter.all)
                        Text("inbox_unread").tag(InboxFilter.unread)
                        Text("inbox_attention").tag(InboxFilter.attention)
                    }
                    .accessibilityIdentifier("inbox.filter")
                    Button("inbox_search", systemImage: "magnifyingglass") {
                        searching = true
                        searchFocused = true
                    }
                    .accessibilityIdentifier("inbox.search-menu")
                    Button("friends_add", systemImage: "person.badge.plus", action: addFriend)
                        .accessibilityIdentifier("inbox.add-friend")
                    Button(selecting ? "inbox_select_done" : "inbox_select", systemImage: selecting ? "checkmark" : "checkmark.circle") {
                        selecting.toggle()
                        selection = []
                    }
                    .disabled(!selecting && inbox.visible.isEmpty)
                    Button(inbox.showArchived ? "inbox_show_inbox" : "inbox_show_archived", systemImage: "archivebox") {
                        inbox.showArchived.toggle()
                    }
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
                .tint(.primary)
                .accessibilityIdentifier("inbox.options")
            }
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

    private var viewSubtitle: String {
        var parts: [String] = []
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
        } else {
            ContentUnavailableView("inbox_empty", systemImage: inbox.showArchived ? "archivebox" : AppTab.messages.symbol)
                .accessibilityIdentifier("inbox.empty")
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder private var listStatus: some View {
        if let issue = inbox.issue {
            Button(action: retry) {
                Label(issueTitle(issue), systemImage: "exclamationmark.circle")
                    .font(.subheadline)
            }
        } else if !inbox.visible.isEmpty {
            // One status for the inbox connection. It says nothing about a friend's presence.
            HStack(spacing: 6) {
                if inbox.offline && inbox.loading {
                    ProgressView().controlSize(.small).accessibilityHidden(true)
                    Text("inbox_loading")
                } else if inbox.offline {
                    Image(systemName: "wifi.slash").accessibilityHidden(true)
                    Text("inbox_offline_saved")
                } else {
                    Image(systemName: "circle.fill").font(.caption2).imageScale(.small)
                        .foregroundStyle(.green).accessibilityHidden(true)
                    Text("remote_online")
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
            Button("inbox_pin_move_up", systemImage: "arrow.up") { inbox.movePin(row, by: -1) }
                .disabled(!inbox.canMovePin(row, by: -1))
            Button("inbox_pin_move_down", systemImage: "arrow.down") { inbox.movePin(row, by: 1) }
                .disabled(!inbox.canMovePin(row, by: 1))
        }
        if row.category == .team { InboxChannelNotificationMenu(row: row) }
        else {
            Button(row.notificationMode == .none ? "inbox_unmute" : "inbox_mute") {
                inbox.preferences([row], patch: .init(notificationMode: row.notificationMode == .none ? row.unmutedNotificationMode : InboxNotificationMode.none))
            }
        }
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

private struct InboxConversationRow: View {
    @Environment(\.theme) private var theme
    @Environment(\.locale) private var locale
    let row: InboxRow
    let teamName: String?
    let selection: Bool?

    var body: some View {
        let title = row.title.isEmpty ? String(localized: "inbox_untitled") : row.title
        let source = [row.context, teamName, row.sourceLabel].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty && $0 != title }
        let message = row.previewRecalled == true ? String(localized: "teams_message_recalled")
            : row.preview.trimmingCharacters(in: .whitespacesAndNewlines)
        HStack(spacing: 8) {
            if let selection {
                Image(systemName: selection ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selection ? theme.accent : Color.secondary)
                    .accessibilityHidden(true)
            }
            ConversationListRow(title: title, preview: ConversationPreview(text: message.isEmpty ? source ?? category : message,
                                                                           byline: message.isEmpty ? nil : source),
                                time: TeamsTimeText.listTime(atMs: row.lastActivityAt > 0 ? row.lastActivityAt : nil, locale: locale),
                                unread: row.isUnread, reservesPreviewSpace: false) {
                PersonAvatar(id: row.peerUid ?? row.ref.sourceId, name: title, size: 56)
            } badges: { status }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selection == true ? .isSelected : [])
    }

    private var category: String {
        switch row.category {
        case .assistant: String(localized: "inbox_assistant")
        case .friend: String(localized: row.sourceCursor > 0 ? "teams_label_direct" : "teams_preview_none")
        case .team: String(localized: "teams_title")
        case .service: String(localized: "inbox_service")
        }
    }

    private var status: some View {
        HStack(spacing: 4) {
            if row.pinOrder != nil { Image(systemName: "pin").accessibilityLabel("inbox_pinned") }
            if row.notificationMode == .none { Image(systemName: "bell.slash").accessibilityLabel("inbox_muted") }
            if row.offline { Image(systemName: "wifi.slash").accessibilityLabel("remote_offline") }
            if row.needsAttention {
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange).accessibilityLabel("inbox_attention")
            }
            if row.isUnread {
                TeamsUnreadBadge(count: row.unreadCount, manual: row.manualUnread)
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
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
