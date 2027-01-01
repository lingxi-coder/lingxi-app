import Foundation
import SwiftUI
import UniformTypeIdentifiers

/// Native bindings are synchronous. All filesystem work runs outside the main actor.
struct PersonalBotLibrary: Sendable {
    let projectID: String
    let revision: Int64
    let owner: String

    init(_ record: ProjectRecord?, owner: String = "") {
        projectID = record?.id ?? ""
        revision = Int64(record?.personalBot?.revision ?? 0)
        self.owner = owner
    }

    var scope: BotLibraryScope {
        BotLibraryScope(configHome: MobileUserStorage.directories().configHome, projectId: projectID,
                        revision: revision, owner: owner)
    }

    func entries(_ area: BotLibraryArea) async throws -> [BotLibraryEntry] {
        try await Task.detached(priority: .userInitiated) { try personalBotEntries(scope: scope, area: area) }.value
    }

    func read(_ area: BotLibraryArea, _ name: String) async throws -> String {
        try await Task.detached(priority: .userInitiated) { try personalBotContent(scope: scope, area: area, name: name) }.value
    }

    func save(_ area: BotLibraryArea, _ name: String, expected: String?, text: String?) async throws {
        try await Task.detached(priority: .userInitiated) {
            try editPersonalBotContent(scope: scope, area: area, name: name, expected: expected, text: text)
        }.value
    }

    static func validMemory(_ name: String, _ text: String) -> Bool {
        name.wholeMatch(of: #/[\p{L}\p{N}][\p{L}\p{N} _.-]{0,120}\.md/#) != nil &&
            !name.contains("..") && text.utf8.count <= 128 * 1024 && !text.utf8.contains(0)
    }

    static func document(_ url: URL) throws -> BotPrivateSkill {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard url.isFileURL, try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
            throw ProjectRepositoryError.invalidProjectData
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var data = Data()
        let limit = 128 * 1024
        while let chunk = try handle.read(upToCount: limit + 1 - data.count), !chunk.isEmpty {
            data.append(chunk)
            guard data.count <= limit else { throw ProjectRepositoryError.invalidProjectData }
        }
        guard let text = String(data: data, encoding: .utf8) else { throw ProjectRepositoryError.invalidProjectData }
        let name = text.split(whereSeparator: \.isNewline).prefix(32).first { $0.hasPrefix("name:") }
        return BotPrivateSkill(name: name.map { String($0.dropFirst(5)).trimmingCharacters(in: CharacterSet(charactersIn: " \t'\"")) } ?? "",
                               text: text)
    }
}

struct BotContentList: View {
    let record: ProjectRecord?
    var skills: Binding<PersonalBotProfile>? = nil
    @State private var entries: [BotLibraryEntry] = []
    @State private var importing = false
    @State private var search = ""
    @State private var selectingFile = false
    @State private var selectingFolder = false
    @State private var editor: Editor?
    @State private var busy = false
    @State private var failed = false

    private struct Editor: Identifiable {
        let id = UUID()
        let initial: BotPrivateSkill
        let existing: Bool
        var files: [BotPayloadFile] = []
    }

    private var memory: Bool { skills == nil }
    private var library: PersonalBotLibrary { PersonalBotLibrary(record) }
    private var area: BotLibraryArea { memory ? .memory : .importSkill }

    var body: some View {
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let stored = memory || importing
        let local = skills?.wrappedValue.privateSkills ?? []
        let notes = term.isEmpty ? entries : entries.filter {
            $0.name.localizedStandardContains(term) || $0.detail.localizedStandardContains(term)
        }
        let matches = term.isEmpty ? local : local.filter {
            $0.command.localizedStandardContains(term) || $0.text.localizedStandardContains(term)
        }
        List {
            if !search.isEmpty || (stored ? entries.count : local.count) > 1 {
                TextField("chat_tool_verb_search", text: $search).autocorrectionDisabled()
                    .accessibilityIdentifier("bots.library.search")
            }
            if !term.isEmpty && (stored ? notes.isEmpty : matches.isEmpty) {
                Text("drawer_no_match").foregroundStyle(.secondary)
            }
            if busy { ProgressView() }
            if failed {
                Text("local_bot_library_error").foregroundStyle(.red)
                if memory || importing { Button("common_retry") { load() } }
            }
            if !importing {
                Section {
                    Button("common_create", systemImage: "plus") {
                        editor = Editor(initial: .init(name: "", text: ""), existing: false)
                    }
                    .accessibilityIdentifier("bots.library.new")
                    if !memory {
                        Button("local_bot_import_skill", systemImage: "square.and.arrow.down") { importing = true; load() }
                        if record != nil {
                            Button("bot_skill_folder", systemImage: "folder") { selectingFolder = true }
                        } else { Text("bot_skill_save_first").font(.footnote) }
                        Button("local_bot_import_file", systemImage: "doc") { selectingFile = true }
                    }
                } footer: {
                    if memory { Text("local_bot_memory_hint") } else { Text("local_bot_private_hint") }
                }
            }
            if importing || memory {
                if importing { Button("remote_back") { importing = false; failed = false } }
                if entries.isEmpty && !busy && !failed {
                    if memory { Text("local_bot_memory_empty") } else { Text("skills_empty_state") }
                }
                ForEach(notes, id: \.name) { entry in
                    Button {
                        perform {
                            if !memory && record != nil {
                                let files = try await library.skillDirectory(entry.name)
                                editor = Editor(initial: try BotFiles.skill(files, fallback: entry.name), existing: false, files: files)
                            } else {
                                let text = try await library.read(area, entry.name)
                                editor = Editor(initial: .init(name: entry.name, text: text), existing: memory)
                            }
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: entry.name)
                            if !entry.detail.isEmpty { Text(verbatim: entry.detail).lineLimit(2).font(.subheadline) }
                            HStack {
                                Text(Date(timeIntervalSince1970: Double(entry.modifiedMs) / 1000), format: .dateTime)
                                Text(ByteCountFormatter.string(fromByteCount: entry.size, countStyle: .file))
                            }.font(.caption).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            } else {
                ForEach(matches) { item in
                    Button {
                        editor = Editor(initial: item, existing: true)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(verbatim: "/" + item.command)
                            Text(verbatim: item.text).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityIdentifier("bots.library." + item.name)
                }
            }
        }
        .disabled(busy)
        .navigationTitle(memory ? LocalizedStringKey("local_bot_memories") : LocalizedStringKey("local_bot_private_skills"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if memory { load() } }
        .onChange(of: importing) { _, _ in search = "" }
        .fileImporter(isPresented: $selectingFile, allowedContentTypes: [.text, .plainText, UTType(filenameExtension: "md") ?? .text]) { result in
            guard case .success(let url) = result else { return }
            perform {
                let item = try await Task.detached { try PersonalBotLibrary.document(url) }.value
                editor = Editor(initial: item, existing: false)
            }
        }
        .fileImporter(isPresented: $selectingFolder, allowedContentTypes: [.folder]) { result in
            guard case .success(let url) = result else { return }
            perform {
                let files = try await Task.detached { try BotFiles.folder(url) }.value
                editor = Editor(initial: try BotFiles.skill(files, fallback: url.lastPathComponent), existing: false, files: files)
            }
        }
        .sheet(item: $editor) { item in
            BotContentEditor(initial: item.initial, existing: item.existing, profile: skills?.wrappedValue, files: item.files) { value in
                if let skills {
                    var value = value
                    if let text = value?.text, !item.files.isEmpty {
                        let hash = try await library.installSkill(item.files, text: text)
                        value?.bundle = hash
                    } else if let hash = item.initial.bundle, let text = value?.text, text != item.initial.text {
                        let scope = library.scope
                        let revised = try await Task.detached {
                            try revisePersonalBotSkill(scope: scope, bundle: hash, text: text)
                        }.value
                        value?.bundle = revised
                    }
                    var profile = skills.wrappedValue
                    try profile.changePrivateSkill(item.existing ? item.initial : nil, to: value)
                    skills.wrappedValue = profile
                    if item.initial.name != value?.name { search = "" }
                    importing = false
                } else {
                    try await library.save(.memory, value?.name ?? item.initial.name,
                                           expected: item.existing ? item.initial.text : nil, text: value?.text)
                    load()
                }
            }
        }
    }

    private func load() {
        entries = []
        perform { entries = try await library.entries(area) }
    }

    private func perform(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        failed = false
        Task { @MainActor in
            defer { busy = false }
            do { try await work() } catch { failed = true }
        }
    }
}

private struct BotContentEditor: View {
    let initial: BotPrivateSkill
    let existing: Bool
    let profile: PersonalBotProfile?
    let files: [BotPayloadFile]
    let commit: (BotPrivateSkill?) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var value: BotPrivateSkill
    @State private var saving = false
    @State private var failed = false
    @State private var deleting = false
    @State private var discarding = false
    @State private var editingNote = false
    private var preview: Bool { profile == nil && existing && !editingNote }

    init(initial: BotPrivateSkill, existing: Bool, profile: PersonalBotProfile?, files: [BotPayloadFile],
         commit: @escaping (BotPrivateSkill?) async throws -> Void) {
        self.initial = initial
        self.existing = existing
        self.profile = profile
        self.files = files
        self.commit = commit
        _value = State(initialValue: initial)
    }

    private var valid: Bool {
        if var profile {
            return (try? profile.changePrivateSkill(existing ? initial : nil, to: value)) != nil
        }
        return PersonalBotLibrary.validMemory(value.name, value.text)
    }

    var body: some View {
        NavigationStack {
            Form {
                if failed { Text("local_bot_library_error").foregroundStyle(.red) }
                Section {
                    if existing && profile == nil { Text(verbatim: value.name) }
                    else if profile == nil { TextField("local_bot_memory_file", text: $value.name) }
                    else { TextField("local_bot_skill_name", text: $value.name) }
                }
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityIdentifier("bots.library.name")
                Section {
                    if preview {
                        Text(verbatim: value.text).font(.body.monospaced()).textSelection(.enabled)
                            .accessibilityIdentifier("bots.library.preview")
                    } else {
                        TextEditor(text: $value.text).font(.body.monospaced()).frame(minHeight: 220)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("bots.library.text")
                    }
                } header: { Text(verbatim: profile == nil ? "Markdown" : "SKILL.md") }
                footer: {
                    if profile == nil { Text("local_bot_memory_rules") } else {
                        Text("local_bot_skill_rules")
                        if existing && value.name != initial.name { Text("bot_catalog_rename_hint") }
                    }
                }
                if !files.isEmpty {
                    Section {
                        ForEach(files, id: \.path) { file in
                            LabeledContent { Text(ByteCountFormatter.string(fromByteCount: Int64(file.bytes.count), countStyle: .file)) }
                                label: { Text(verbatim: file.path) }
                        }
                    } header: { Text("bot_skill_folder_hint") }
                }
                if existing {
                    Button("common_delete", role: .destructive) { deleting = true }
                        .accessibilityIdentifier("bots.library.delete")
                }
            }
            .disabled(saving)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("common_cancel") { if value == initial { dismiss() } else { discarding = true } }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if preview {
                        Button("bot_note_edit") { editingNote = true }.accessibilityIdentifier("bots.library.editMemory")
                    } else {
                        Button { apply(value) } label: {
                            if saving { ProgressView() } else if profile == nil { Text("common_save") } else { Text("common_done") }
                        }.disabled(saving || !valid).accessibilityIdentifier("bots.library.save")
                    }
                }
            }
            .confirmationDialog("common_delete", isPresented: $deleting, titleVisibility: .visible) {
                Button("common_delete", role: .destructive) { apply(nil) }
            } message: { Text(verbatim: initial.name) }
            .confirmationDialog("local_bot_discard_body", isPresented: $discarding, titleVisibility: .visible) {
                Button("connect_discard_action", role: .destructive) { dismiss() }
            }
            .interactiveDismissDisabled(saving || value != initial)
        }
    }

    private func apply(_ next: BotPrivateSkill?) {
        guard !saving else { return }
        saving = true
        Task { @MainActor in
            defer { saving = false }
            do { try await commit(next); dismiss() } catch { failed = true }
        }
    }
}

struct BotSourcePicker: View {
    @Binding var selection: [String]?
    let records: [ProjectRecord]

    var body: some View {
        List {
            Section {
                Toggle("local_bot_sources_all", isOn: Binding(get: { selection == nil }, set: { selection = $0 ? nil : [] }))
            } footer: { Text("local_bot_sources_hint") }
            if let allowed = selection {
                let ids = Set(records.map(\.id))
                ForEach(records.map(\.id) + allowed.filter { !ids.contains($0) }, id: \.self) { id in
                    Toggle(isOn: Binding(get: { selection?.contains(id) == true }, set: { enabled in
                        if enabled { selection?.append(id) } else { selection?.removeAll { $0 == id } }
                    })) {
                        Text(verbatim: records.first { $0.id == id }?.name ?? id)
                    }.disabled(!allowed.contains(id) && allowed.count >= 128)
                }
            }
        }.navigationTitle("local_bot_sources")
    }
}
