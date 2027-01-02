import Combine
import SwiftUI

struct BotHistoryFolder: Identifiable, Equatable {
    let reference: BotChatFolder
    let name: String
    let writable: Bool
    var id: String { reference.id }

    init(_ folder: BotFolder) {
        reference = BotChatFolder(folder)
        name = folder.label ?? folder.name
        writable = folder.writable
    }
}

struct BotHistoryGroup: Identifiable {
    enum ID: Hashable { case home, folder(String), removed }
    let id: ID
    var folder: BotHistoryFolder?
    var chats = [ProjectSessionSummary]()

    /// Read the private grant index only once. Never copy bookmarks into history.
    @MainActor
    static func groups(chats: [ProjectSessionSummary], owner: String, folders: [BotFolder],
                       defaults: UserDefaults = .standard) -> [Self] {
        var result = [Self(id: .home)]
        var indices = [String: Int]()
        for folder in folders where folder.owner == owner && indices[folder.id] == nil {
            indices[folder.id] = result.count
            result.append(Self(id: .folder(folder.id), folder: BotHistoryFolder(folder)))
        }
        var removed = Self(id: .removed)
        for chat in chats {
            guard let key = try? BotChatFolder.key(owner, chat.sessionId),
                  let stored = defaults.object(forKey: key) else {
                result[0].chats.append(chat)
                continue
            }
            guard let ref = stored as? [String], ref.count == 2,
                  let index = indices[ref[0]], let folder = result[index].folder,
                  folder.reference.token.uuidString == ref[1] else {
                removed.chats.append(chat)
                continue
            }
            result[index].chats.append(chat)
        }
        if !removed.chats.isEmpty { result.append(removed) }
        return result
    }
}

/// Filter only the loaded history. Never resolve bookmarks on each keystroke.
struct BotHistoryWindow {
    let groups: [BotHistoryGroup]
    let hidden: Int
    let expandable: Bool

    init(_ all: [BotHistoryGroup], query: String, expanded: Bool) {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var extra = 0
        groups = all.compactMap { group in
            var result = group
            if !term.isEmpty {
                if group.folder?.name.localizedStandardContains(term) != true {
                    result.chats = group.chats.filter { $0.title.localizedStandardContains(term) }
                }
                if result.chats.isEmpty { return nil }
            } else if group.id != .removed && group.chats.count > 5 {
                extra += group.chats.count - 5
                if !expanded { result.chats = Array(group.chats.prefix(5)) }
            }
            return result
        }
        hidden = expanded ? 0 : extra
        expandable = extra > 0
    }
}

struct BotChatHistory<Row: View>: View {
    let record: ProjectRecord
    let chats: [ProjectSessionSummary]
    let newChat: (@MainActor (String, BotChatFolder) -> Void)?
    var directoryQuery = ""
    @ViewBuilder let row: (ProjectSessionSummary) -> Row
    @State private var search = ""
    @State private var expanded = false
    @State private var groups: [BotHistoryGroup] = []
    @State private var loadedOwner: String?
    @State private var failed = false
    @State private var generation = 0
    @Environment(\.scenePhase) private var phase

    private struct Load: Equatable {
        let owner: String
        let sessions: [ProjectSessionSummary]
        let generation: Int
    }

    var body: some View {
        let owner = BotFolder.owner(uid: FirebaseAccount.shared.user?.uid, bot: record.id, createdAt: record.createdAt)
        Group {
            if loadedOwner != owner || groups.isEmpty {
                Section("local_bot_chats") {
                    if failed {
                        Button("common_retry") { generation += 1 }
                    } else { ProgressView() }
                }
            } else {
                let window = BotHistoryWindow(groups, query: search, expanded: expanded)
                if !chats.isEmpty || !search.isEmpty {
                    Section {
                        HStack {
                            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                            TextField("bot_history_search", text: $search)
                                .autocorrectionDisabled().accessibilityIdentifier("bots.history.search")
                            if !search.isEmpty {
                                Button("drawer_clear_search_a11y", systemImage: "xmark.circle.fill") { search = "" }
                                    .labelStyle(.iconOnly).buttonStyle(.borderless)
                            }
                        }
                        if window.groups.isEmpty { Text("local_bot_no_results").foregroundStyle(.secondary) }
                    }
                }
                ForEach(window.groups) { group in
                    Section {
                        if let folder = group.folder, let newChat {
                            Button { newChat(record.id, folder.reference) } label: {
                                Label("bot_scope_chat", systemImage: "square.and.pencil")
                            }
                            .accessibilityIdentifier("bots.folder.new.\(folder.id)")
                        }
                        if group.id == .removed {
                            Text("bot_groups_hint").font(.footnote).foregroundStyle(.secondary)
                        }
                        if group.chats.isEmpty { Text("remote_bot_no_chats").foregroundStyle(.secondary) }
                        ForEach(group.chats) { chat in row(chat).disabled(group.id == .removed) }
                    } header: {
                        if let folder = group.folder {
                            Label(folder.name, systemImage: "folder")
                            Text(folder.writable ? "bot_access_rw" : "bot_access_ro")
                        } else if group.id == .removed {
                            Label("bot_groups_removed", systemImage: "lock")
                        } else if groups.count > 1 { Text("bot_groups_home") }
                        else { Text("local_bot_chats") }
                    }
                }
                if window.expandable {
                    Section {
                        Button { expanded.toggle() } label: {
                            if expanded { Text("chat_tool_show_less") }
                            else { Text("mobile_bots_show_more \(window.hidden)") }
                        }
                        .accessibilityIdentifier("bots.history.expand")
                    }
                }
            }
        }
        .onChange(of: directoryQuery, initial: true) { _, value in
            let term = value.trimmingCharacters(in: .whitespacesAndNewlines)
            search = record.name.localizedStandardContains(term) ||
                record.personalBot?.description.localizedStandardContains(term) == true ? "" : term
        }
        .task(id: Load(owner: owner, sessions: chats, generation: generation)) {
            failed = false
            do {
                let folders = try await BotWorkspace.shared.list(owner)
                try Task.checkCancellation()
                groups = BotHistoryGroup.groups(chats: chats, owner: owner, folders: folders)
                loadedOwner = owner
            } catch where !Task.isCancelled {
                groups = []
                failed = true
            } catch {}
        }
        .onReceive(NotificationCenter.default.publisher(for: BotWorkspace.foldersChanged).receive(on: RunLoop.main)) { _ in
            groups = []
            generation += 1
        }
        .onChange(of: phase) { _, value in if value == .active { generation += 1 } }
    }
}
