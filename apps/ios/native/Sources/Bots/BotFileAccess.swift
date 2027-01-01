import Foundation
import SwiftUI
import UniformTypeIdentifiers

enum BotFiles {
    static let mib = 1024 * 1024

    static func checked(_ files: [BotPayloadFile], skill: Bool) throws -> [BotPayloadFile] {
        var names = Set<String>()
        var budget = (skill ? 16 : 64) * mib
        guard (1...(skill ? 512 : 16)).contains(files.count) else { throw ProjectRepositoryError.invalidProjectData }
        for file in files {
            let parts = file.path.split(separator: "/", omittingEmptySubsequences: false)
            guard file.path.utf8.count <= 1024, parts.count <= 9, names.insert(file.path.lowercased()).inserted,
                  parts.allSatisfy({ part in
                      !part.isEmpty && part != "." && part != ".." && part.utf16.count <= 200 &&
                      part.trimmingCharacters(in: .whitespacesAndNewlines) == part &&
                      part.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: ":\\"))) == nil
                  }), file.bytes.count <= 32 * mib, file.bytes.count <= budget else {
                throw ProjectRepositoryError.invalidProjectData
            }
            budget -= file.bytes.count
        }
        if skill && !files.contains(where: { $0.path == "SKILL.md" }) { throw ProjectRepositoryError.invalidProjectData }
        return files
    }

    private static func read(_ url: URL, limit: Int) throws -> Data {
        let keys = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard keys.isRegularFile == true, keys.isSymbolicLink != true, (keys.fileSize ?? 0) <= limit else {
            throw ProjectRepositoryError.invalidProjectData
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var data = Data()
        while let portion = try handle.read(upToCount: min(65536, limit - data.count + 1)), !portion.isEmpty {
            try Task.checkCancellation()
            data.append(portion)
            guard data.count <= limit else { throw ProjectRepositoryError.invalidProjectData }
        }
        return data
    }

    static func teamText(_ url: URL) throws -> String {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let data = try read(url, limit: TeamBotDocument.limit)
        guard let text = String(data: data, encoding: .utf8), !text.utf8.contains(0), !JSText.isBlank(text)
        else { throw ProjectRepositoryError.invalidProjectData }
        return text
    }

    static func folder(_ url: URL, skill: Bool = true, addingTo selected: [BotPayloadFile] = []) throws -> [BotPayloadFile] {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        var entries = selected
        var nodes = 0, budget = (skill ? 16 : 64) * mib - selected.reduce(0) { $0 + $1.bytes.count }
        func collect(_ directory: URL, prefix: String, depth: Int) throws {
            let status = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            guard depth <= 8, status.isDirectory == true, status.isSymbolicLink != true else {
                throw ProjectRepositoryError.invalidProjectData
            }
            for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) {
                try Task.checkCancellation()
                nodes += 1
                if !skill && file.lastPathComponent.hasPrefix(".") { continue }
                let info = try file.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                guard nodes <= 1024, info.isSymbolicLink != true else { throw ProjectRepositoryError.invalidProjectData }
                let path = prefix + file.lastPathComponent
                if info.isDirectory == true {
                    try collect(file, prefix: path + "/", depth: depth + 1)
                } else {
                    guard entries.count < (skill ? 512 : 16) else { throw ProjectRepositoryError.invalidProjectData }
                    let data = try read(file, limit: min(budget, 32 * mib))
                    budget -= data.count
                    entries.append(.init(path: path, bytes: data))
                }
            }
        }
        try collect(url, prefix: "", depth: 0)
        guard entries.count > selected.count else { throw ProjectRepositoryError.invalidProjectData }
        return try checked(entries, skill: skill)
    }

    static func documents(_ urls: [URL], addingTo selected: [BotPayloadFile]) throws -> [BotPayloadFile] {
        var files = selected
        var remaining = 64 * mib - selected.reduce(0) { $0 + $1.bytes.count }
        guard files.count + urls.count <= 16 else { throw ProjectRepositoryError.invalidProjectData }
        for url in urls {
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            let data = try read(url, limit: min(remaining, 32 * mib))
            remaining -= data.count
            files.append(.init(path: url.lastPathComponent, bytes: data))
        }
        return try checked(files, skill: false)
    }

    static func skill(_ files: [BotPayloadFile], fallback: String) throws -> BotPrivateSkill {
        guard let root = files.first(where: { $0.path == "SKILL.md" }), root.bytes.count <= 128 * 1024,
              let text = String(data: root.bytes, encoding: .utf8) else { throw ProjectRepositoryError.invalidProjectData }
        let line = text.split(whereSeparator: \.isNewline).prefix(32).first { $0.hasPrefix("name:") }
        return BotPrivateSkill(name: line.map { String($0.dropFirst(5)).trimmingCharacters(in: CharacterSet(charactersIn: " \t'\"")) } ?? fallback,
                               text: text)
    }
}

extension PersonalBotLibrary {
    func skillDirectory(_ name: String) async throws -> [BotPayloadFile] {
        try await Task.detached { try personalBotSkillFiles(scope: scope, name: name) }.value
    }
    func installSkill(_ files: [BotPayloadFile], text: String) async throws -> String {
        try await Task.detached {
            try installPersonalBotSkill(scope: scope, files: files.map {
                $0.path == "SKILL.md" ? .init(path: $0.path, bytes: Data(text.utf8)) : $0
            })
        }.value
    }
    func deliver(_ files: [BotPayloadFile], to destination: PersonalBotLibrary, question: String) async throws -> String {
        try await Task.detached {
            try deliverBotAttachments(scope: destination.scope, source: scope, files: files,
                                      taskId: UUID().uuidString.lowercased(), question: question)
        }.value
    }
}

struct BotAttachmentPicker: View {
    let library: PersonalBotLibrary
    @Binding var files: [BotPayloadFile]
    @Binding var busy: Bool
    var returning = false
    private var workspaceTitle: LocalizedStringKey { returning ? "bot_return_choose" : "bot_transfer_workspace" }
    @State private var importing = false
    @State private var importingFolder = false
    @State private var workspace: [BotLibraryEntry]?
    @State private var failed = false

    var body: some View {
        Section {
            ForEach(files, id: \.path) { file in
                HStack {
                    Text(verbatim: file.path)
                    Spacer()
                    Text(ByteCountFormatter.string(fromByteCount: Int64(file.bytes.count), countStyle: .file))
                    Button("common_delete", systemImage: "minus.circle", role: .destructive) {
                        files.removeAll { $0.path == file.path }
                    }.labelStyle(.iconOnly)
                }
            }
            if busy { ProgressView() }
            if failed { Text("bot_transfer_error").foregroundStyle(.red) }
            if !returning {
                Button("bot_transfer_add", systemImage: "paperclip") { importing = true }
                Button("bot_transfer_folder", systemImage: "folder.badge.plus") { importingFolder = true }
            }
            Button(workspaceTitle, systemImage: "folder") {
                perform { workspace = try await Task.detached { [library] in try personalBotWorkspaceFiles(scope: library.scope) }.value }
            }.accessibilityIdentifier("bots.files.workspace")
        } footer: {
            if returning { Text("bot_return_hint") } else { Text("bot_transfer_hint") }
        }
        .disabled(busy)
        .fileImporter(isPresented: $importingFolder, allowedContentTypes: [.folder]) { result in
            guard case .success(let url) = result else { return }
            perform {
                let selected = files
                files = try await Task.detached { try BotFiles.folder(url, skill: false, addingTo: selected) }.value
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            perform {
                let selected = files
                files = try await Task.detached { try BotFiles.documents(urls, addingTo: selected) }.value
            }
        }
        .sheet(isPresented: Binding(get: { workspace != nil }, set: { if !$0 { workspace = nil } })) {
            NavigationStack {
                List {
                    if workspace?.isEmpty == true { Text("bot_transfer_empty") }
                    ForEach(workspace ?? [], id: \.name) { file in
                        Button {
                            workspace = nil
                            perform {
                                let next = try await Task.detached { [library] in
                                    try personalBotWorkspaceFile(scope: library.scope, name: file.name)
                                }.value
                                files = try BotFiles.checked(files + [next], skill: false)
                            }
                        } label: { Text(verbatim: file.name) }
                    }
                }.navigationTitle(workspaceTitle)
                .toolbar { Button("common_cancel") { workspace = nil } }
            }
        }
    }

    private func perform(_ block: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        failed = false
        Task { @MainActor in
            defer { busy = false }
            do { try await block() } catch { failed = true }
        }
    }
}

struct BotReturnFiles: View {
    let requester: PersonalBotLibrary
    let recipient: PersonalBotLibrary
    let name: String
    let reply: String
    let validate: @MainActor () throws -> Void
    @State private var files = [BotPayloadFile]()
    @State private var busy = false
    @State private var writing = false
    @State private var path: String?
    @State private var failed = false
    @State private var open = false

    var body: some View {
        if let path { Text(verbatim: name + " · " + path) }
        else if !open {
            Button("bot_return_title") {
                files = [BotPayloadFile(path: "reply.md", bytes: Data(reply.utf8))]
                open = true
            }.accessibilityIdentifier("bots.return.open")
        } else if writing { ProgressView() }
        else {
            BotAttachmentPicker(library: recipient, files: $files, busy: $busy, returning: true)
            if failed { Text("bot_transfer_error").foregroundStyle(.red) }
            Button { approve() } label: {
                HStack { Text("bot_return_allow"); Text(verbatim: name) }
            }.disabled(busy || files.isEmpty).accessibilityIdentifier("bots.return.allow")
            Button("common_cancel") { files = []; open = false }.disabled(busy)
        }
    }

    private func approve() {
        writing = true
        failed = false
        let approved = files
        Task { @MainActor in
            defer { writing = false }
            do {
                try validate()
                let writer = recipient.scope, destination = requester.scope
                path = try await Task.detached {
                    try returnBotArtifacts(requester: destination, recipient: writer, files: approved,
                                           taskId: UUID().uuidString.lowercased())
                }.value
                files = []
            } catch { failed = true }
        }
    }
}
