import SwiftUI
import UniformTypeIdentifiers

struct BotWorkspaceView: View {
    @Environment(ProjectStore.self) private var store
    @Environment(\.personalBotActions) private var actions
    @Environment(\.dismiss) private var dismiss
    @State private var uid = FirebaseAccount.shared.user?.uid
    @State private var folders: [BotFolder] = []
    @State private var selected: BotFolder?
    @State private var renaming: BotFolder?
    @State private var label = ""
    @State private var search = ""
    @State private var references = [BotWorkspaceText.Reference]()
    @State private var choosingReference = false
    @State private var filter = ""
    @State private var history = [BotWorkspaceText.Exchange]()
    @State private var files: [String] = []
    @State private var path: String?
    @State private var contents = ""
    @State private var task = ""
    @State private var output: String?
    @State private var edit = false
    @State private var choosing = false
    @State private var writable = false
    @State private var failed = false
    @State private var saved = false
    @State private var confirm = false
    @State private var operation: Task<Void, Never>?
    let record: ProjectRecord
    private var owner: String { BotFolder.owner(uid: uid, bot: record.id, createdAt: record.createdAt) }
    private let service = BotWorkspace.shared

    private func check() throws {
        try Task.checkCancellation()
        guard uid == FirebaseAccount.shared.user?.uid,
              let current = try store.projectsForOwnerAdmission().first(where: { $0.record.id == record.id })?.record,
              current.createdAt == record.createdAt, current.personalBot == record.personalBot else { throw BotWorkspace.Failure.invalid }
    }

    private func run(_ block: @escaping @MainActor () async throws -> Void) {
        guard operation == nil else { return }
        failed = false
        operation = Task { @MainActor in
            defer { operation = nil }
            do { try check(); try await block() }
            catch { if !Task.isCancelled { failed = true } }
        }
    }

    var body: some View {
        List {
            if operation != nil { ProgressView() }
            if failed { Text("bot_access_error").foregroundStyle(.red) }
            if let selected {
                Button("remote_back") {
                    if choosingReference { choosingReference = false }
                    else if path != nil {
                        path = nil; task = ""; contents = ""; output = nil; saved = false
                        history = []; references = []
                    } else { self.selected = nil; files = []; search = "" }
                    failed = false
                }
                if let path, choosingReference { referencePicker(selected, path: path) }
                else if let path { document(selected, path: path) }
                else {
                    if let openChat = actions?.workspaceChat {
                        Button("bot_scope_chat") {
                            do {
                                try check()
                                openChat(record.id, BotChatFolder(selected))
                            } catch { failed = true }
                        }
                        .accessibilityIdentifier("bots.workspace.chat")
                    }
                    TextField("bot_access_find", text: $search).autocorrectionDisabled()
                    let matches = files.filter { search.isEmpty || $0.localizedCaseInsensitiveContains(search) }
                    if matches.isEmpty { Text("bot_transfer_empty") }
                    ForEach(matches, id: \.self) { file in
                        Button {
                            run {
                                contents = try await service.read(selected, owner: owner, path: file)
                                try check()
                                path = file
                            }
                        } label: { Text(verbatim: file) }
                    }
                }
            } else { directory }
        }
        .disabled(operation != nil)
        .navigationTitle("bot_access_title")
        .alert("bot_access_label", isPresented: Binding(get: { renaming != nil },
            set: { if !$0 { renaming = nil } }), presenting: renaming) { folder in
            TextField(folder.name, text: $label)
            Button("common_save") {
                let input = label
                run {
                    try await service.rename(folder, owner: owner, value: input)
                    folders = try await service.list(owner)
                }
            }.disabled((try? folder.labeled(label)) == nil)
            Button("common_cancel", role: .cancel) {}
        } message: { _ in Text("bot_access_label_hint") }
        .onAppear { run { folders = try await service.list(owner) } }
        .onDisappear { operation?.cancel() }
        .onChange(of: FirebaseAccount.shared.user?.uid) { _, _ in operation?.cancel(); dismiss() }
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.folder]) { result in
            guard case .success(let url) = result else { return }
            run {
                try await service.attach(url, owner: owner, writable: writable)
                folders = try await service.list(owner)
            }
        }
    }

    @ViewBuilder private var directory: some View {
        Section {
            Button("bot_access_read", systemImage: "folder") { writable = false; choosing = true }
            Button("bot_access_write", systemImage: "folder.badge.plus") { writable = true; choosing = true }
        } footer: { Text("bot_access_hint") }
        ForEach(folders) { folder in
            HStack {
                Button {
                    run {
                        files = try await service.files(folder, owner: owner)
                        try check()
                        selected = folder
                    }
                } label: {
                    VStack(alignment: .leading) {
                        Text(verbatim: folder.label ?? folder.name)
                        if folder.label != nil { Text(verbatim: folder.name).font(.caption) }
                        if folder.writable { Text("bot_access_rw").font(.caption) }
                        else { Text("bot_access_ro").font(.caption) }
                    }
                }
                Spacer()
                Menu {
                    Button("bot_access_label") { label = folder.label ?? ""; renaming = folder }
                    if folder.writable {
                        Button("bot_access_downgrade") {
                            run {
                                try await service.makeReadOnly(folder, owner: owner)
                                folders = try await service.list(owner)
                            }
                        }
                    }
                    Button("bot_access_revoke", role: .destructive) {
                        run {
                            try await service.revoke(folder, owner: owner)
                            folders = try await service.list(owner)
                        }
                    }
                } label: { Image(systemName: "ellipsis.circle").accessibilityLabel(Text("bot_access_title")) }
            }.buttonStyle(.borderless)
        }
    }

    @ViewBuilder private func referencePicker(_ folder: BotFolder, path: String) -> some View {
        Text("bot_access_references_hint").font(.footnote).foregroundStyle(.secondary)
        TextField("bot_access_find", text: $filter).autocorrectionDisabled()
        let matches = files.filter { file in
            file != path && !references.contains { $0.file == file } &&
                (filter.isEmpty || file.localizedCaseInsensitiveContains(filter))
        }
        if matches.isEmpty { Text("bot_transfer_empty") }
        ForEach(matches, id: \.self) { file in
            Button {
                run {
                    let text = try await service.read(folder, owner: owner, path: file)
                    try check()
                    let next = references + [.init(file: file, contents: text)]
                    try BotWorkspaceText.validate(path: path, input: contents, references: next)
                    references = next
                    choosingReference = false
                    output = nil
                    saved = false
                }
            } label: { Text(verbatim: file) }
        }
    }

    @ViewBuilder private var referenceList: some View {
        Section {
            ForEach(references, id: \.file) { ref in
                DisclosureGroup {
                    Text(verbatim: ref.contents).textSelection(.enabled)
                    if history.isEmpty {
                        Button("bot_access_unlink") {
                            references.removeAll { $0.file == ref.file }
                            output = nil; saved = false; failed = false
                        }
                    }
                } label: { Text(verbatim: ref.file) }
            }
            if history.isEmpty && references.count < BotWorkspaceText.maxReferences {
                Button("bot_access_reference", systemImage: "doc.badge.plus") {
                    filter = ""; choosingReference = true
                }.accessibilityIdentifier("bots.workspace.reference")
            }
        } footer: { Text("bot_access_references_hint") }
    }

    @ViewBuilder private func document(_ folder: BotFolder, path: String) -> some View {
        Section {
            Text(verbatim: contents).textSelection(.enabled)
        } header: { Text(verbatim: path) }
        if files.count > 1 { referenceList }
        if !history.isEmpty {
            Section {
                DisclosureGroup("local_bot_delegate_history") {
                    ForEach(history.indices, id: \.self) { index in
                        Text(verbatim: history[index].task).font(.headline)
                        Text(verbatim: history[index].reply).textSelection(.enabled)
                    }
                }
                Button("bot_access_clear") { history = []; output = nil }
            } footer: { Text("bot_access_history") }
        }
        if let bot = try? PersonalBotDelegation.Participant(record), let turn = actions?.localBotTurn {
            Section {
                Text(verbatim: bot.model).font(.caption)
                TextField("bot_access_task", text: $task, axis: .vertical)
                    .onChange(of: task) { _, _ in output = nil; saved = false }
                ForEach(folder.writable ? [false, true] : [false], id: \.self) { update in
                    Button {
                        run {
                            output = nil
                            try await service.verify(folder, owner: owner, path: path, original: contents, references: references)
                            try check()
                            let prompt = try BotWorkspaceText.prompt(task: task, path: path, input: contents, edit: update,
                                                                     history: history, references: references)
                            let answer = try await turn(bot.model, bot.role, prompt)
                            try check()
                            try await service.verify(folder, owner: owner, path: path, original: contents, references: references)
                            try check()
                            guard !answer.isEmpty else { throw BotWorkspace.Failure.invalid }
                            edit = update
                            output = try BotWorkspaceText.text(Data(answer.utf8))
                            saved = false
                        }
                    } label: {
                        if update { Text("bot_access_edit") } else { Text("bot_access_ask") }
                    }.disabled(task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        } else { Text("local_bot_invalid_model") }
        if let output {
            Section {
                Text(verbatim: output).textSelection(.enabled)
                if history.count < 8 {
                    Button("bot_access_continue") {
                        let turns = history + [.init(task: task, reply: output)]
                        guard (try? BotWorkspaceText.prompt(task: "?", path: path, input: contents, edit: false,
                                                            history: turns, references: references)) != nil else { failed = true; return }
                        history = turns
                        task = ""
                        self.output = nil
                        saved = false
                        failed = false
                    }
                } else { Text("local_bot_delegate_context_limit") }
                if edit && folder.writable {
                    if saved { Text("bot_access_saved") }
                    else {
                        Button("bot_access_apply") { confirm = true }
                            .confirmationDialog("bot_access_apply", isPresented: $confirm, titleVisibility: .visible) {
                                Button("common_save") {
                                    run {
                                        try await service.write(folder, owner: owner, path: path, original: contents,
                                                                output: output, references: references)
                                        saved = true
                                        contents = output
                                    }
                                }
                            } message: { Text(verbatim: path) }
                    }
                }
            }
        }
    }
}
