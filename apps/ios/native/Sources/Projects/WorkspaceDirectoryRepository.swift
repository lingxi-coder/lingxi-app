import Darwin
import Foundation

/// A path can be reused while a confirmation is on screen or between progress callbacks.
/// Keep the observed object and revision, including the birth time for recycled inodes.
struct WorkspaceFileVersion: Codable, Equatable, Sendable {
    let device: dev_t
    let inode: ino_t
    let mode: mode_t
    let size: off_t
    let birthSeconds, birthNanos, modifiedSeconds, modifiedNanos: Int
    private var changedSeconds, changedNanos: Int

    init(_ info: stat) {
        device = info.st_dev
        inode = info.st_ino
        mode = info.st_mode
        size = info.st_size
        (birthSeconds, birthNanos) = (info.st_birthtimespec.tv_sec, info.st_birthtimespec.tv_nsec)
        (modifiedSeconds, modifiedNanos) = (info.st_mtimespec.tv_sec, info.st_mtimespec.tv_nsec)
        (changedSeconds, changedNanos) = (info.st_ctimespec.tv_sec, info.st_ctimespec.tv_nsec)
    }

    func sameObject(_ info: stat) -> Bool {
        device == info.st_dev && inode == info.st_ino && birthSeconds == info.st_birthtimespec.tv_sec
            && birthNanos == info.st_birthtimespec.tv_nsec && mode & S_IFMT == info.st_mode & S_IFMT
    }

    func matchesClaim(_ info: stat) -> Bool {
        var claimed = Self(info)
        // rename changes ctime. It must match before the claim, and every
        // other identity and content field must still match afterwards.
        claimed.changedSeconds = changedSeconds
        claimed.changedNanos = changedNanos
        return claimed == self
    }
}

struct WorkspaceTrashEntry: Identifiable, Codable, Sendable {
    let id: UUID
    let path: String
    let date: Date
    let version: WorkspaceFileVersion
    var metadata: String { id.uuidString + ".json" }
    var item: String { id.uuidString + ".item" }
    fileprivate var eraseMarker: String { id.uuidString + ".erasing" }
    // Derived from the on-disk marker. Existing manifests carry no such field.
    fileprivate(set) var interrupted = false
    private enum CodingKeys: String, CodingKey { case id, path, date, version }
}

struct WorkspaceTrashHooks: Sendable {
    var beforeDeleteCommit: @Sendable () throws -> Void = {}
    var beforeRestoreCommit: @Sendable () throws -> Void = {}
    var beforeEraseCommit: @Sendable () throws -> Void = {}
    var afterChildRemoval: @Sendable () throws -> Void = {}
}

struct WorkspaceFileTarget: Equatable, Sendable {
    let path: String
    let version: WorkspaceFileVersion?
    var children: [String: WorkspaceFileVersion]?
}

struct WorkspaceEraseConfirmation: Sendable {
    let entry: WorkspaceTrashEntry
    fileprivate let target: WorkspaceFileTarget
}

struct WorkspaceDirectoryEntry: Identifiable, Equatable, Sendable {
    let path: String
    let name: String
    let isDirectory: Bool
    let isSymbolicLink: Bool
    let byteCount: Int64
    var modified: Date = .distantPast
    var version: WorkspaceFileVersion?
    var deletionTarget: WorkspaceFileTarget { .init(path: path, version: version) }
    var id: String { path }
}

struct WorkspaceLocation: Identifiable, Codable, Equatable, Sendable {
    let id: UUID
    var name: String
    var path: String
}

struct WorkspaceDirectoryPaths: Sendable {
    let home: URL
    let guestHome: String
    let workspace: String
    let chatWorkspace: String
    let codeWorkspace: String
    let projects: String
    let scheduled: String
    let projectWorkspaces: [String]
    let ownedScheduledWorkspace: String?
    let settings: String
    let savedLocations: URL

    init(home: URL, guestHome: String, workspace: String, chatWorkspace: String,
         codeWorkspace: String, projects: String, scheduled: String, settings: String,
         projectWorkspaces: [String] = [], ownedScheduledWorkspace: String? = nil) {
        self.home = home.standardizedFileURL
        self.guestHome = guestHome
        self.workspace = workspace
        self.chatWorkspace = chatWorkspace
        self.codeWorkspace = codeWorkspace
        self.projects = projects
        self.scheduled = scheduled
        self.projectWorkspaces = projectWorkspaces.sorted()
        self.ownedScheduledWorkspace = ownedScheduledWorkspace
        self.settings = settings
        self.savedLocations = home.appendingPathComponent(settings + "/workspace-locations.json")
    }

    static func current(mode: SessionMode, projects: [ProjectSnapshot] = [], scheduledSessionID: String? = nil) -> Self {
        let paths = MobileUserStorage.directories()
        let projectWorkspaces = projects.compactMap { project -> String? in
            let id = project.record.id
            guard UUID(uuidString: id)?.uuidString.lowercased() == id,
                  project.sourceWorkspace.projectId == id else { return nil }
            let guest = paths.projectsGuestPath + "/" + id + "/workspace"
            let host = URL(fileURLWithPath: paths.projects, isDirectory: true)
                .appendingPathComponent(id, isDirectory: true).appendingPathComponent("workspace", isDirectory: true)
                .resolvingSymlinksInPath().standardizedFileURL.path
            guard project.sourceWorkspace.guestPath == guest,
                  project.sourceWorkspace.hostURL.resolvingSymlinksInPath().standardizedFileURL.path == host else { return nil }
            return guest
        }
        let ownedScheduledWorkspace = scheduledSessionID.flatMap {
            try? MobileUserStorage.scheduledGuestWorkspace(sessionID: $0)
        }
        return Self(home: URL(fileURLWithPath: paths.home, isDirectory: true),
                    guestHome: paths.guestHome, workspace: LXISHGuestPaths.conversationWorkspace(for: mode),
                    chatWorkspace: paths.chatGuestCwd, codeWorkspace: paths.codeGuestCwd,
                    projects: paths.projectsGuestPath, scheduled: paths.scheduledGuestCwd,
                    settings: URL(fileURLWithPath: paths.configHome).lastPathComponent,
                    projectWorkspaces: projectWorkspaces, ownedScheduledWorkspace: ownedScheduledWorkspace)
    }

    var managedWorkspaces: [String] {
        [chatWorkspace, codeWorkspace] + projectWorkspaces + [ownedScheduledWorkspace].compactMap { $0 }
    }
    var protectedRoots: [String] { [guestHome, projects, scheduled] + managedWorkspaces }
    var settingsPath: String { guestHome + "/" + settings }
    var workspaceContainerPath: String { settingsPath + "-workspaces" }

    func contains(_ path: String, in root: String) -> Bool {
        path == root || path.hasPrefix(root + "/")
    }

    func allowsWorkspace(_ path: String) -> Bool {
        !contains(path, in: settingsPath)
            && (!contains(path, in: workspaceContainerPath) || managedWorkspaces.contains { contains(path, in: $0) })
    }

    func protects(_ path: String, additional: [String]) -> Bool {
        !allowsWorkspace(path) || (protectedRoots + additional)
            .contains { $0 == path || $0.hasPrefix(path + "/") }
    }

    func display(_ path: String) -> String {
        if path == guestHome { return "~" }
        return path.hasPrefix(guestHome + "/") ? "~" + path.dropFirst(guestHome.count) : path
    }
}

enum WorkspaceDirectoryError: LocalizedError {
    case changed, destinationChanged, outsideHome, invalidName, protectedDirectory, notDirectory, alreadyExists, sessionChanged, unavailable, busy, trashBusy

    var errorDescription: String? {
        switch self {
        case .changed: FilesStrings.text("changed_before_delete")
        case .destinationChanged: FilesStrings.text("destination_changed")
        case .outsideHome: WorkspaceBrowserStrings.text("outside_home")
        case .invalidName: WorkspaceBrowserStrings.text("invalid_name")
        case .protectedDirectory: WorkspaceBrowserStrings.text("in_use")
        case .notDirectory: WorkspaceBrowserStrings.text("not_directory")
        case .alreadyExists: WorkspaceBrowserStrings.text("already_exists")
        case .sessionChanged: String(localized: "workspace_session_changed")
        case .unavailable: WorkspaceBrowserStrings.text("unavailable")
        case .busy: WorkspaceBrowserStrings.text("busy")
        case .trashBusy: FilesStrings.text("trash_busy")
        }
    }
}

/// Keep the selected directory open from the picker through the last commit.
/// A rename must neither redirect a write nor redirect cleanup to a replacement.
final class WorkspaceTransferDirectory: Sendable {
    fileprivate let url: URL
    fileprivate let descriptor: Int32
    fileprivate let guestPath: String?
    private let identity: WorkspaceFileVersion
    private let scoped: Bool
    var displayPath: String { guestPath ?? url.lastPathComponent }

    fileprivate init(url: URL, guestPath: String? = nil) throws {
        let scoped = guestPath == nil && url.startAccessingSecurityScopedResource()
        let descriptor = open(url.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        var info = stat()
        guard descriptor >= 0, fstat(descriptor, &info) == 0 else {
            if descriptor >= 0 { close(descriptor) }
            if scoped { url.stopAccessingSecurityScopedResource() }
            throw WorkspaceDirectoryError.unavailable
        }
        self.url = url
        self.guestPath = guestPath
        self.descriptor = descriptor
        self.identity = WorkspaceFileVersion(info)
        self.scoped = scoped
    }

    fileprivate func validate() throws {
        var info = stat()
        guard lstat(url.path, &info) == 0, identity.sameObject(info) else {
            throw WorkspaceDirectoryError.destinationChanged
        }
    }

    deinit {
        close(descriptor)
        if scoped { url.stopAccessingSecurityScopedResource() }
    }
}

/// The SDK mounts this persistent home into Linux. Native browsing operates on
/// the same files without starting a shell or interpreting user-entered names.
actor WorkspaceDirectoryRepository {
    let paths: WorkspaceDirectoryPaths
    private let fm = FileManager.default

    init(paths: WorkspaceDirectoryPaths = .current(mode: .code)) { self.paths = paths }

    func entries(at path: String, includingHidden: Bool) throws -> [WorkspaceDirectoryEntry] {
        WorkspaceDirectoryEntry.sorted(try unsortedEntries(at: path, includingHidden: includingHidden), by: .name)
    }

    private func unsortedEntries(at path: String, includingHidden: Bool) throws -> [WorkspaceDirectoryEntry] {
        let directory = try resolve(path)
        return try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [],
                                          options: includingHidden ? [] : [.skipsHiddenFiles])
            .map { url in
                try Task.checkCancellation()
                var info = stat()
                guard lstat(url.path, &info) == 0 else { throw WorkspaceDirectoryError.unavailable }
                let modified = TimeInterval(info.st_mtimespec.tv_sec) + TimeInterval(info.st_mtimespec.tv_nsec) / 1e9
                return WorkspaceDirectoryEntry(path: child(url.lastPathComponent, of: path),
                    name: url.lastPathComponent, isDirectory: info.st_mode & S_IFMT == S_IFDIR,
                    isSymbolicLink: info.st_mode & S_IFMT == S_IFLNK, byteCount: info.st_size,
                    modified: Date(timeIntervalSince1970: modified), version: WorkspaceFileVersion(info))
            }
    }

    func validateDirectory(_ path: String) throws { _ = try resolve(path) }

    func canonicalDirectory(_ path: String) throws -> String { guestPath(for: try resolve(path)) }

    func locations() throws -> [WorkspaceLocation] {
        guard fm.fileExists(atPath: paths.savedLocations.path) else { return [] }
        _ = try resolve(paths.guestHome + "/" + paths.settings)
        try rejectLinkedLocationFile()
        return try JSONDecoder().decode([WorkspaceLocation].self, from: Data(contentsOf: paths.savedLocations))
    }

    @discardableResult
    func saveLocation(path: String, name: String, id: UUID? = nil) throws -> [WorkspaceLocation] {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty else { throw WorkspaceDirectoryError.invalidName }
        return try WorkspaceMutation.perform {
            let path = try canonicalDirectory(path)
            var rows = try locations()
            if let id {
                guard !rows.contains(where: { $0.path == path && $0.id != id }) else {
                    throw WorkspaceDirectoryError.alreadyExists
                }
                guard let index = rows.firstIndex(where: { $0.id == id }) else {
                    throw WorkspaceDirectoryError.notDirectory
                }
                rows[index].name = label
                rows[index].path = path
            } else if rows.contains(where: { $0.path == path }) {
                return rows
            } else {
                rows.append(WorkspaceLocation(id: UUID(), name: label, path: path))
            }
            try writeLocations(rows)
            return rows
        }
    }

    @discardableResult
    func removeLocation(id: UUID) throws -> [WorkspaceLocation] {
        try WorkspaceMutation.perform {
            let rows = try locations().filter { $0.id != id }
            try writeLocations(rows)
            return rows
        }
    }

    func createDirectory(in parent: String, name: String) throws -> String {
        try requireWritable(parent)
        let name = try validName(name)
        let parentURL = try resolve(parent)
        let destination = parentURL.appendingPathComponent(name, isDirectory: true)
        guard !fm.fileExists(atPath: destination.path) else { throw WorkspaceDirectoryError.alreadyExists }
        try WorkspaceMutation.perform { try fm.createDirectory(at: destination, withIntermediateDirectories: false) }
        return guestPath(for: destination)
    }

    func renameDirectory(_ path: String, name: String, protectedPaths: [String], selected: WorkspaceFileTarget? = nil) throws -> String {
        let original = try selected ?? deletionTarget(for: path, directoryOnly: false)
        guard original.path == path else { throw WorkspaceDirectoryError.changed }
        try requireMutable(path, protectedPaths: protectedPaths)
        let source = try resolve(path, directoryOnly: false)
        let path = guestPath(for: source)
        let name = try validName(name)
        let destination = source.deletingLastPathComponent().appendingPathComponent(name, isDirectory: true)
        guard !fm.fileExists(atPath: destination.path) else { throw WorkspaceDirectoryError.alreadyExists }
        let nextPath = child(name, of: (path as NSString).deletingLastPathComponent)
        try verify(original, at: source)
        try WorkspaceMutation.perform {
            try moveVerified(original, from: source, to: destination, renameLabel: true)
        }
        return nextPath
    }

    private func readVersion(_ url: URL) throws -> WorkspaceFileVersion {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { throw WorkspaceDirectoryError.changed }
        return WorkspaceFileVersion(info)
    }

    // Snapshot only selected trees, never the whole workspace during listing. An edit to a
    // grandchild need not update any of its grandparents. Never follow links when walking.
    private func descendants(of root: URL) throws -> [String: WorkspaceFileVersion] {
        var versions: [String: WorkspaceFileVersion] = [:]
        var pending = [(root, "")]
        while let (directory, prefix) = pending.popLast() {
            try Task.checkCancellation()
            let before = try readVersion(directory)
            guard before.mode & S_IFMT == S_IFDIR else { throw WorkspaceDirectoryError.changed }
            for child in try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: []) {
                try Task.checkCancellation()
                let version = try readVersion(child)
                let relative = prefix + child.lastPathComponent
                guard versions.updateValue(version, forKey: relative) == nil else { throw WorkspaceDirectoryError.changed }
                if version.mode & S_IFMT == S_IFDIR { pending.append((child, relative + "/")) }
            }
            guard try readVersion(directory) == before else { throw WorkspaceDirectoryError.changed }
        }
        return versions
    }

    func prepare(_ selected: WorkspaceFileTarget) throws -> WorkspaceFileTarget {
        guard let version = selected.version, !isLink(selected.path) else { throw WorkspaceDirectoryError.changed }
        let url = try resolve(selected.path, directoryOnly: false)
        guard try readVersion(url) == version else { throw WorkspaceDirectoryError.changed }
        if version.mode & S_IFMT != S_IFDIR || selected.children != nil { return selected }
        let children = try descendants(of: url)
        guard try readVersion(url) == version else { throw WorkspaceDirectoryError.changed }
        return .init(path: selected.path, version: version, children: children)
    }

    private func verify(_ target: WorkspaceFileTarget, at url: URL, moved: Bool = false) throws {
        try Task.checkCancellation()
        guard let version = target.version else { throw WorkspaceDirectoryError.changed }
        var info = stat()
        guard lstat(url.path, &info) == 0,
              moved ? version.matchesClaim(info) : version == WorkspaceFileVersion(info) else {
            throw WorkspaceDirectoryError.changed
        }
        if version.mode & S_IFMT == S_IFDIR {
            guard let children = target.children, try descendants(of: url) == children,
                  try readVersion(url) == WorkspaceFileVersion(info) else { throw WorkspaceDirectoryError.changed }
        }
    }

    func deletionTarget(for path: String, directoryOnly: Bool = true) throws -> WorkspaceFileTarget {
        let url = try resolve(path, directoryOnly: directoryOnly)
        return try prepare(.init(path: path, version: readVersion(url)))
    }

    private func targets(for paths: [String]) throws -> [WorkspaceFileTarget] {
        try Self.topLevelPaths(paths).map { path in
            try Task.checkCancellation()
            return (try? deletionTarget(for: path, directoryOnly: false)) ?? .init(path: path, version: nil)
        }
    }

    // Freeze the entire batch before the first callback. A failed preparation must never
    // be retried against a new occupant under the same name.
    private func batch(_ items: [WorkspaceFileTarget]) throws -> [WorkspaceFileTarget] {
        let map = Dictionary(items.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
        return try Self.topLevelPaths(items.map(\.path)).map { path in
            try Task.checkCancellation()
            guard let item = map[path], item.version != nil else { return .init(path: path, version: nil) }
            return (try? prepare(item)) ?? .init(path: path, version: nil)
        }
    }

    func deleteDirectory(_ path: String, protectedPaths: [String]) throws {
        try deleteConfirmed(deletionTarget(for: path), protectedPaths: protectedPaths)
    }

    // Store the manifest before claiming the item. If the process stops at any point,
    // either the original still exists or a new repository can discover its recovery entry.
    private var trashPath: String { paths.settings + "/workspace-trash" }
    private var home: URL { paths.home.resolvingSymlinksInPath().standardizedFileURL }
    private var trash: URL { home.appendingPathComponent(trashPath, isDirectory: true) }

    private func openTrash(create: Bool) throws -> Int32 {
        try openWorkspaceParent(root: home, path: trashPath + "/item", create: create)
    }

    func deleteConfirmed(_ target: WorkspaceFileTarget, protectedPaths: [String], hooks: WorkspaceTrashHooks = .init()) throws {
        guard let version = target.version else { throw WorkspaceDirectoryError.changed }
        let url = try resolve(target.path, directoryOnly: false)
        try requireMutable(target.path, protectedPaths: protectedPaths)
        try verify(target, at: url)
        let path = guestPath(for: url)
        let record = WorkspaceTrashEntry(id: UUID(), path: path, date: Date(), version: version)
        let bin = try openTrash(create: true)
        defer { close(bin) }
        let manifest = trash.appendingPathComponent(record.metadata)
        try JSONEncoder().encode(record).write(to: manifest, options: .atomic)
        let lock = try claim(record, in: bin)
        defer { close(lock) }
        let parent = try openWorkspaceParent(root: home, path: String(path.dropFirst(paths.guestHome.count)), create: false)
        defer { close(parent) }
        let leaf = url.lastPathComponent
        var claimed = false
        do {
            try hooks.beforeDeleteCommit()
            try WorkspaceMutation.perform {
                try Task.checkCancellation()
                let current = try openWorkspaceParent(root: home, path: String(path.dropFirst(paths.guestHome.count)), create: false)
                defer { close(current) }
                var pinned = stat(), live = stat()
                guard fstat(parent, &pinned) == 0, fstat(current, &live) == 0,
                      pinned.st_dev == live.st_dev, pinned.st_ino == live.st_ino else {
                    throw WorkspaceDirectoryError.changed
                }
                var info = stat()
                guard fstatat(parent, leaf, &info, AT_SYMLINK_NOFOLLOW) == 0,
                      WorkspaceFileVersion(info) == version else { throw WorkspaceDirectoryError.changed }
                guard renameatx_np(parent, leaf, bin, record.item, UInt32(RENAME_EXCL)) == 0 else {
                    throw WorkspaceDirectoryError.unavailable
                }
                claimed = true
            }
            try verify(target, at: trash.appendingPathComponent(record.item), moved: true)
            try WorkspaceMutation.perform {
                let previous = try locations()
                let remaining = previous.filter { $0.path != path && !$0.path.hasPrefix(path + "/") }
                if remaining != previous { try writeLocations(remaining) }
            }
        } catch {
            if claimed && renameatx_np(bin, record.item, parent, leaf, UInt32(RENAME_EXCL)) != 0 {
                throw FileBrowserError.message(FilesStrings.text("delete_recovery") + " " + FilesStrings.text("trash"))
            }
            unlinkat(bin, record.metadata, 0)
            throw error
        }
    }

    private func checkTrashEntry(_ entry: WorkspaceTrashEntry, in bin: Int32) throws {
        var info = stat()
        guard fstatat(bin, entry.item, &info, AT_SYMLINK_NOFOLLOW) == 0,
              entry.version.sameObject(info), info.st_mode & S_IFMT != S_IFLNK else {
            throw WorkspaceDirectoryError.changed
        }
    }

    // Different windows can create different repositories. Keep an exclusive,
    // non-blocking claim on this manifest until restore or erase has finished.
    // Closing the descriptor (including process death) releases the claim.
    private func claim(_ entry: WorkspaceTrashEntry, in bin: Int32) throws -> Int32 {
        let fd = openat(bin, entry.metadata, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_EXLOCK | O_NONBLOCK)
        guard fd >= 0 else {
            throw errno == EWOULDBLOCK ? WorkspaceDirectoryError.trashBusy : WorkspaceDirectoryError.changed
        }
        return fd
    }

    private func hasEraseMarker(_ entry: WorkspaceTrashEntry, in bin: Int32) throws -> Bool {
        var info = stat()
        if fstatat(bin, entry.eraseMarker, &info, AT_SYMLINK_NOFOLLOW) == 0 { return true }
        guard errno == ENOENT else { throw WorkspaceDirectoryError.unavailable }
        return false
    }

    func deletedItems() throws -> [WorkspaceTrashEntry] {
        guard fm.fileExists(atPath: trash.path) else { return [] }
        let bin = try openTrash(create: false)
        defer { close(bin) }
        var entries: [WorkspaceTrashEntry] = []
        for file in try fm.contentsOfDirectory(at: trash, includingPropertiesForKeys: []) where file.pathExtension == "json" {
            try Task.checkCancellation()
            guard let version = try? readVersion(file), version.mode & S_IFMT == S_IFREG,
                  var entry = try? JSONDecoder().decode(WorkspaceTrashEntry.self, from: Data(contentsOf: file)),
                  entry.metadata == file.lastPathComponent, (try? checkTrashEntry(entry, in: bin)) != nil else { continue }
            entry.interrupted = try hasEraseMarker(entry, in: bin)
            entries.append(entry)
        }
        return entries.sorted { $0.date > $1.date }
    }

    func restore(_ entry: WorkspaceTrashEntry, protectedPaths: [String], allowPartial: Bool = false,
                 hooks: WorkspaceTrashHooks = .init()) throws {
        let parentPath = (entry.path as NSString).deletingLastPathComponent
        try requireWritable(parentPath)
        let name = (entry.path as NSString).lastPathComponent
        guard !paths.protects(entry.path, additional: protectedPaths),
              !name.isEmpty, name != ".", name != "..", !name.contains("\0"),
              child(name, of: parentPath) == entry.path else { throw WorkspaceDirectoryError.protectedDirectory }
        let relative = String(entry.path.dropFirst(paths.guestHome.count))
        let selected = try openWorkspaceParent(root: home, path: relative, create: false)
        defer { close(selected) }
        let bin = try openTrash(create: false)
        defer { close(bin) }
        try hooks.beforeRestoreCommit()
        try WorkspaceMutation.perform {
            try Task.checkCancellation()
            let lock = try claim(entry, in: bin)
            defer { close(lock) }
            try checkTrashEntry(entry, in: bin)
            if try hasEraseMarker(entry, in: bin), !allowPartial || !entry.interrupted {
                throw FileBrowserError.message(FilesStrings.text("erase_incomplete"))
            }
            // Reopen through the original route after waiting for the lock. The
            // earlier descriptor can now point into a renamed directory.
            guard let parent = try? openWorkspaceParent(root: home, path: relative, create: false) else {
                throw WorkspaceDirectoryError.destinationChanged
            }
            defer { close(parent) }
            var before = stat(), current = stat()
            guard fstat(selected, &before) == 0, fstat(parent, &current) == 0,
                  WorkspaceFileVersion(before).sameObject(current) else {
                throw WorkspaceDirectoryError.destinationChanged
            }
            try requireWritable(parentPath)
            try Task.checkCancellation()
            guard renameatx_np(bin, entry.item, parent, name, UInt32(RENAME_EXCL)) == 0 else {
                throw errno == EEXIST ? WorkspaceDirectoryError.alreadyExists : WorkspaceDirectoryError.unavailable
            }
            unlinkat(bin, entry.metadata, 0)
            unlinkat(bin, entry.eraseMarker, 0)
        }
    }

    // An editor can keep writing through an open descriptor after the move to Trash.
    // Capture the current tree when the user requests permanent removal.
    func prepareErase(_ entry: WorkspaceTrashEntry) throws -> WorkspaceEraseConfirmation {
        let bin = try openTrash(create: false)
        defer { close(bin) }
        let lock = try claim(entry, in: bin)
        defer { close(lock) }
        try checkTrashEntry(entry, in: bin)
        let url = trash.appendingPathComponent(entry.item)
        let version = try readVersion(url)
        let children = version.mode & S_IFMT == S_IFDIR ? try descendants(of: url) : nil
        guard try readVersion(url) == version else { throw WorkspaceDirectoryError.changed }
        return .init(entry: entry, target: .init(path: entry.item, version: version, children: children))
    }

    // Guest editors can still write through a descriptor opened before the
    // move. Inspect only file identities, once per explicit purge, outside the
    // shared workspace lock. A pre-existing writer must close before retry.
    private func rejectOpenWriters(_ target: WorkspaceFileTarget, in bin: Int32) throws {
        struct Identity: Hashable {
            let device: dev_t
            let inode: ino_t
        }
        var writers = Set<Identity>()
        var limit = rlimit()
        guard getrlimit(RLIMIT_NOFILE, &limit) == 0, let end = Int32(exactly: limit.rlim_cur) else {
            throw WorkspaceDirectoryError.unavailable
        }
        func collect(_ fd: Int32) {
            let flags = fcntl(fd, F_GETFL)
            guard flags >= 0, flags & O_ACCMODE != O_RDONLY else { return }
            var info = stat()
            if fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG {
                writers.insert(Identity(device: info.st_dev, inode: info.st_ino))
            }
        }
        // On hosts with very large descriptor limits (e.g. Simulator), use
        // the live descriptor list where available. Sandboxed devices may
        // have no such directory, so do not rely on it for correctness.
        if end > 4096, let live = try? fm.contentsOfDirectory(atPath: "/dev/fd"), live.contains(String(bin)) {
            for name in live { if let fd = Int32(name) { collect(fd) } }
        } else {
            for fd in 0..<end {
                if fd % 1024 == 0 { try Task.checkCancellation() }
                collect(fd)
            }
        }
        func writable(_ file: WorkspaceFileVersion) -> Bool {
            writers.contains(Identity(device: file.device, inode: file.inode))
        }
        if target.version.map(writable) == true || target.children?.values.contains(where: writable) == true {
            throw WorkspaceDirectoryError.trashBusy
        }
    }

    func erase(_ confirmation: WorkspaceEraseConfirmation, hooks: WorkspaceTrashHooks = .init()) throws {
        let entry = confirmation.entry, target = confirmation.target
        let bin = try openTrash(create: false)
        defer { close(bin) }
        let lock = try claim(entry, in: bin)
        defer { close(lock) }
        try checkTrashEntry(entry, in: bin)
        try verify(target, at: trash.appendingPathComponent(entry.item))
        try hooks.beforeEraseCommit()
        try rejectOpenWriters(target, in: bin)
        guard let root = target.version else { throw WorkspaceDirectoryError.changed }
        let children = target.children ?? [:]
        let byParent = Dictionary(grouping: children.keys) { ($0 as NSString).deletingLastPathComponent }
        let interrupted = try hasEraseMarker(entry, in: bin)
        if !interrupted {
            let marker = openat(bin, entry.eraseMarker, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard marker >= 0 else { throw WorkspaceDirectoryError.unavailable }
            close(marker)
        }

        // Never recursively remove whatever happens to be at this path.
        // Walk only the confirmed names, compare each revision at its unlink,
        // and leave an unexpected child in place (rmdir requires emptiness).
        struct Inode: Hashable {
            let device: dev_t
            let number: ino_t
        }
        var afterUnlink: [Inode: WorkspaceFileVersion] = [:]
        var removed = false
        func remove(_ path: String, name: String, from parent: Int32, version: WorkspaceFileVersion) throws {
            try Task.checkCancellation()
            var info = stat()
            let inode = Inode(device: version.device, number: version.inode)
            let expected = afterUnlink[inode] ?? version
            guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0,
                  WorkspaceFileVersion(info) == expected else { throw WorkspaceDirectoryError.changed }
            let directory = version.mode & S_IFMT == S_IFDIR
            if directory {
                let fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
                guard fd >= 0 else { throw WorkspaceDirectoryError.unavailable }
                defer { close(fd) }
                guard fstat(fd, &info) == 0, WorkspaceFileVersion(info) == version else {
                    throw WorkspaceDirectoryError.changed
                }
                for child in byParent[path] ?? [] {
                    guard let childVersion = children[child] else { throw WorkspaceDirectoryError.changed }
                    try remove(child, name: (child as NSString).lastPathComponent, from: fd, version: childVersion)
                }
                try Task.checkCancellation()
                guard fstatat(parent, name, &info, AT_SYMLINK_NOFOLLOW) == 0,
                      version.sameObject(info) else { throw WorkspaceDirectoryError.changed }
            }
            // Unlink updates ctime on every alias. Sample that exact revision
            // through the same inode before callbacks can edit a remaining link.
            let linked = !directory && info.st_nlink > 1
            let fd = linked ? openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC) : -1
            defer { if fd >= 0 { close(fd) } }
            if linked {
                guard fd >= 0, fstat(fd, &info) == 0, WorkspaceFileVersion(info) == expected else {
                    throw WorkspaceDirectoryError.changed
                }
            }
            let links = info.st_nlink
            guard unlinkat(parent, name, directory ? AT_REMOVEDIR : 0) == 0 else {
                throw WorkspaceDirectoryError.unavailable
            }
            removed = true
            if linked {
                guard fstat(fd, &info) == 0, info.st_nlink == links - 1, expected.matchesClaim(info) else {
                    throw WorkspaceDirectoryError.changed
                }
                afterUnlink[inode] = WorkspaceFileVersion(info)
            }
            if !path.isEmpty { try hooks.afterChildRemoval() }
        }
        do {
            try remove("", name: entry.item, from: bin, version: root)
        } catch {
            if removed { throw FileBrowserError.message(FilesStrings.text("erase_incomplete")) }
            if !interrupted { unlinkat(bin, entry.eraseMarker, 0) }
            throw error
        }
        unlinkat(bin, entry.metadata, 0)
        unlinkat(bin, entry.eraseMarker, 0)
    }

    private func guestPath(for url: URL) -> String {
        let root = paths.home.resolvingSymlinksInPath().standardizedFileURL.path
        return paths.guestHome + url.path.dropFirst(root.count)
    }

    private func child(_ name: String, of parent: String) -> String { parent + "/" + name }

    private func validName(_ value: String) throws -> String {
        let name = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"),
              !name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
        else { throw WorkspaceDirectoryError.invalidName }
        return name
    }

    func resolve(_ path: String, directoryOnly: Bool = true) throws -> URL {
        guard path == paths.guestHome || path.hasPrefix(paths.guestHome + "/"),
              !path.contains("\0"), !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
        else { throw WorkspaceDirectoryError.outsideHome }
        guard (try? paths.home.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true
        else { throw WorkspaceDirectoryError.outsideHome }
        let root = paths.home.resolvingSymlinksInPath().standardizedFileURL
        let suffix = String(path.dropFirst(paths.guestHome.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let url = root.appendingPathComponent(suffix, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
        guard url.path == root.path || url.path.hasPrefix(root.path + "/") else { throw WorkspaceDirectoryError.outsideHome }
        var directory: ObjCBool = false
        guard fm.fileExists(atPath: url.path, isDirectory: &directory), (!directoryOnly || directory.boolValue)
        else { throw WorkspaceDirectoryError.notDirectory }
        return url
    }

    private func requireWritable(_ path: String) throws {
        let resolved = try resolve(path, directoryOnly: false)
        let canonicalPath = guestPath(for: resolved)
        guard paths.allowsWorkspace(path), paths.allowsWorkspace(canonicalPath) else {
            throw WorkspaceDirectoryError.protectedDirectory
        }
        if paths.contains(path, in: paths.workspaceContainerPath) || paths.contains(canonicalPath, in: paths.workspaceContainerPath) {
            // Both names must stay inside the same SDK-owned workspace. This
            // rejects aliases into config or across workspace boundaries.
            guard let workspace = paths.managedWorkspaces.first(where: {
                paths.contains(path, in: $0) && paths.contains(canonicalPath, in: $0)
            }) else { throw WorkspaceDirectoryError.protectedDirectory }
            let home = paths.home.resolvingSymlinksInPath().standardizedFileURL
            let suffix = String(workspace.dropFirst(paths.guestHome.count))
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            let expected = home.appendingPathComponent(suffix, isDirectory: true).standardizedFileURL
            guard expected.resolvingSymlinksInPath().standardizedFileURL.path == expected.path else {
                throw WorkspaceDirectoryError.protectedDirectory
            }
        }
    }

    private func requireMutable(_ path: String, protectedPaths: [String]) throws {
        try requireWritable(path)
        let protected = paths.protectedRoots + protectedPaths
        guard !protected.contains(where: { $0 == path || $0.hasPrefix(path + "/") })
        else { throw WorkspaceDirectoryError.protectedDirectory }
        let target = try resolve(path, directoryOnly: false)
        for protectedPath in protected {
            if let protectedURL = try? resolve(protectedPath),
               protectedURL.path == target.path || protectedURL.path.hasPrefix(target.path + "/") {
                throw WorkspaceDirectoryError.protectedDirectory
            }
        }
        // A link is a directory shortcut, not a directory to rename recursively.
        let suffix = String(path.dropFirst(paths.guestHome.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let original = paths.home.appendingPathComponent(suffix)
        guard (try original.resourceValues(forKeys: [.isSymbolicLinkKey])).isSymbolicLink != true
        else { throw WorkspaceDirectoryError.protectedDirectory }
    }

    private func rejectLinkedLocationFile() throws {
        if let type = (try? fm.attributesOfItem(atPath: paths.savedLocations.path))?[.type] as? FileAttributeType,
           type == .typeSymbolicLink {
            throw WorkspaceDirectoryError.outsideHome
        }
    }

    private func writeLocations(_ rows: [WorkspaceLocation]) throws {
        let settings = paths.guestHome + "/" + paths.settings
        let settingsURL = paths.home.appendingPathComponent(paths.settings, isDirectory: true)
        if !fm.fileExists(atPath: settingsURL.path) {
            try fm.createDirectory(at: settingsURL, withIntermediateDirectories: false)
        }
        _ = try resolve(settings)
        try rejectLinkedLocationFile()
        try JSONEncoder().encode(rows).write(to: paths.savedLocations, options: .atomic)
    }
}

// File operations share the directory picker's account and protection rules.
enum WorkspaceFileConflict: Sendable { case keepBoth, skip, cancel }
enum WorkspaceFileSort: String, CaseIterable, Identifiable { case name, modified, size, type; var id: String { rawValue } }
struct WorkspaceFileProgress: Sendable { let completed: Int; let total: Int; let name: String }
struct WorkspaceFileFailure: Sendable { let path: String; let message: String }
/// A preview, decoder and an outstanding document picker may all own the
/// same snapshot. Drop its files only after the final consumer releases it.
final class WorkspaceFileSnapshot: Identifiable, Sendable {
    let id = UUID()
    let directory: URL
    let url: URL
    let originalPath: String

    init(directory: URL, url: URL, originalPath: String) {
        self.directory = directory
        self.url = url
        self.originalPath = originalPath
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }

    deinit {
        let directory = directory
        Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: directory) }
    }
}

extension WorkspaceDirectoryEntry {
    var fileExtension: String { (name as NSString).pathExtension.lowercased() }
    var symbol: String {
        if isSymbolicLink { return "link" }
        if isDirectory { return "folder.fill" }
        switch fileExtension {
        case "png", "jpg", "jpeg", "heic", "gif", "webp": return "photo"
        case "pdf": return "doc.richtext"
        case "mp4", "mov", "m4v", "webm": return "film"
        case "mp3", "wav", "m4a", "flac", "aac": return "waveform"
        case "zip", "gz", "tar", "7z": return "doc.zipper"
        case "swift", "kt", "rs", "js", "ts", "py", "json", "html", "css", "sh", "yaml", "yml": return "curlybraces"
        default: return "doc.text"
        }
    }
    static func sorted(_ values: [Self], by sort: WorkspaceFileSort) -> [Self] {
        values.sorted { a, b in
            if a.isDirectory != b.isDirectory { return a.isDirectory }
            switch sort {
            case .modified: if a.modified != b.modified { return a.modified > b.modified }
            case .size: if a.byteCount != b.byteCount { return a.byteCount > b.byteCount }
            case .type: if a.fileExtension != b.fileExtension { return a.fileExtension < b.fileExtension }
            case .name: break
            }
            let order = a.name.localizedStandardCompare(b.name)
            if order != .orderedSame { return order == .orderedAscending }
            if a.name != b.name { return a.name < b.name }
            return a.path < b.path
        }
    }
}

extension WorkspaceDirectoryRepository {
    func files(at path: String, hidden: Bool, query: String, recursive: Bool, sort: WorkspaceFileSort = .name) throws -> [WorkspaceDirectoryEntry] {
        var results: [WorkspaceDirectoryEntry] = []
        var pending = [path]
        while let directory = pending.popLast() {
            try Task.checkCancellation()
            let children = try unsortedEntries(at: directory, includingHidden: hidden)
            for entry in children {
                try Task.checkCancellation()
                if query.isEmpty || entry.name.localizedStandardContains(query) { results.append(entry) }
                if recursive && !query.isEmpty && entry.isDirectory && !entry.isSymbolicLink { pending.append(entry.path) }
            }
        }
        return WorkspaceDirectoryEntry.sorted(results, by: sort)
    }

    func snapshot(_ path: String) throws -> WorkspaceFileSnapshot {
        try snapshot(confirmed: deletionTarget(for: path, directoryOnly: false))
    }

    func snapshot(confirmed item: WorkspaceFileTarget) throws -> WorkspaceFileSnapshot {
        let path = item.path
        let source = try resolve(path, directoryOnly: false)
        guard try source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
            throw WorkspaceDirectoryError.notDirectory
        }
        try verify(item, at: source)
        let directory = fm.temporaryDirectory.appendingPathComponent("lingxi-file-" + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: directory, withIntermediateDirectories: false)
        let target = directory.appendingPathComponent(source.lastPathComponent)
        do {
            guard let version = item.version else { throw WorkspaceDirectoryError.changed }
            let output = try createCopyItem(target.path, in: AT_FDCWD, version: version)
            try copyFile(source, to: output, version: version)
            try output.close()
            try verify(item, at: source)
            return WorkspaceFileSnapshot(directory: directory, url: target, originalPath: path)
        } catch { try? fm.removeItem(at: directory); throw error }
    }

    func textPreview(_ snapshot: WorkspaceFileSnapshot) throws -> String {
        let handle = try FileHandle(forReadingFrom: snapshot.url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: 2 * 1024 * 1024 + 1) ?? Data()
        guard data.count <= 2 * 1024 * 1024 else { throw FileBrowserError.message(FilesStrings.text("large_text")) }
        guard !data.contains(0), let text = String(data: data, encoding: .utf8) else {
            throw FileBrowserError.message(FilesStrings.text("binary"))
        }
        return text
    }

    func transferDestination(_ path: String) throws -> WorkspaceTransferDirectory {
        let url = try resolve(path)
        let directory = try WorkspaceTransferDirectory(url: url, guestPath: path)
        try requireWritable(path)
        try directory.validate()
        return directory
    }

    func exportDestination(_ url: URL) throws -> WorkspaceTransferDirectory {
        try WorkspaceTransferDirectory(url: url)
    }

    func transfer(_ sources: [String], to destination: String, move: Bool, conflict: WorkspaceFileConflict,
                  protectedPaths: [String], progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        let parent = try transferDestination(destination)
        return try await transfer(confirmed: targets(for: sources), to: parent, move: move, conflict: conflict,
                                  protectedPaths: protectedPaths, progress: progress)
    }

    func transfer(confirmed sources: [WorkspaceFileTarget], to destination: String, move: Bool, conflict: WorkspaceFileConflict,
                  protectedPaths: [String], progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        try await transfer(confirmed: sources, to: transferDestination(destination), move: move, conflict: conflict,
                           protectedPaths: protectedPaths, progress: progress)
    }

    // A move can race a guest writer even under the native mutation lock. Only move
    // within the workspace volume and never replace a destination or rollback occupant.
    private func moveVerified(_ item: WorkspaceFileTarget, from source: URL, to destination: URL,
                              parent: WorkspaceTransferDirectory? = nil, renameLabel: Bool = false) throws {
        let descriptor = parent?.descriptor ?? AT_FDCWD
        let name = parent == nil ? destination.path : destination.lastPathComponent
        try parent?.validate()
        try Task.checkCancellation()
        guard renameatx_np(AT_FDCWD, source.path, descriptor, name, UInt32(RENAME_EXCL)) == 0 else {
            throw WorkspaceDirectoryError.unavailable
        }
        do {
            try parent?.validate()
            try verify(item, at: destination, moved: true)
            try parent?.validate()
            try updateLocations(from: guestPath(for: source), to: guestPath(for: destination), renameLabel: renameLabel)
        } catch {
            guard renameatx_np(descriptor, name, AT_FDCWD, source.path, UInt32(RENAME_EXCL)) == 0 else {
                throw FileBrowserError.message(FilesStrings.text("delete_recovery") + " " + guestPath(for: destination))
            }
            throw error
        }
    }

    func transfer(confirmed sources: [WorkspaceFileTarget], to parent: WorkspaceTransferDirectory, move: Bool,
                  conflict: WorkspaceFileConflict, protectedPaths: [String],
                  progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        guard parent.guestPath != nil else { throw WorkspaceDirectoryError.outsideHome }
        // Parents cover their selected children; do not copy or delete children twice.
        let selected = try batch(sources)
        return try await transferBatch(selected, into: parent, path: { $0.path }, progress: progress) { item in
            let source = try resolve(item.path, directoryOnly: false)
            try verify(item, at: source)
            if move { try requireMutable(item.path, protectedPaths: protectedPaths) }
            guard parent.url.path != source.path, !parent.url.path.hasPrefix(source.path + "/") else {
                throw FileBrowserError.message(FilesStrings.text("self_move"))
            }
            guard !isLink(item.path) else { throw WorkspaceDirectoryError.protectedDirectory }
            guard let name = try availableTarget(parent, name: source.lastPathComponent, conflict: conflict) else { return }
            if move {
                try WorkspaceMutation.perform {
                    try moveVerified(item, from: source, to: parent.url.appendingPathComponent(name), parent: parent)
                }
            } else {
                try stagedCopy(source, selected: item, into: parent, name: name)
            }
        }
    }

    // Progress callbacks can re-enter this actor. Stop the whole batch when the
    // destination changes, even if its old name is subsequently restored.
    private func transferBatch<Item>(_ items: [Item], into parent: WorkspaceTransferDirectory,
                                     path: (Item) -> String, progress: @Sendable (WorkspaceFileProgress) async -> Void,
                                     operation: (Item) throws -> Void) async throws -> [WorkspaceFileFailure] {
        var failures: [WorkspaceFileFailure] = []
        for (index, item) in items.enumerated() {
            try Task.checkCancellation()
            let source = path(item)
            do {
                try parent.validate()
                try operation(item)
            } catch is CancellationError {
                throw CancellationError()
            } catch WorkspaceDirectoryError.destinationChanged {
                failures.append(.init(path: parent.displayPath, message: WorkspaceDirectoryError.destinationChanged.localizedDescription))
                break
            } catch {
                failures.append(.init(path: source, message: error.localizedDescription))
            }
            await progress(.init(completed: index + 1, total: items.count, name: (source as NSString).lastPathComponent))
        }
        return failures
    }

    /// Keep the original order, reducing only duplicates and descendants of selected paths.
    nonisolated static func topLevelPaths(_ paths: [String]) throws -> [String] {
        var selected = Set<String>()
        var unique: [String] = []
        for path in paths {
            try Task.checkCancellation()
            if selected.insert(path).inserted { unique.append(path) }
        }
        return try unique.filter { path in
            try Task.checkCancellation()
            for slash in path.indices where path[slash] == "/" && slash != path.startIndex {
                if selected.contains(String(path[..<slash])) { return false }
            }
            return true
        }
    }

    func deleteFiles(_ paths: [String], protectedPaths: [String],
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        try await deleteFiles(confirmed: targets(for: paths), protectedPaths: protectedPaths, progress: progress)
    }

    func deleteFiles(confirmed targets: [WorkspaceFileTarget], protectedPaths: [String],
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        let selected = try batch(targets)
        var failures: [WorkspaceFileFailure] = []
        for (index, target) in selected.enumerated() {
            try Task.checkCancellation()
            let path = target.path
            do { try deleteConfirmed(target, protectedPaths: protectedPaths) }
            catch is CancellationError { throw CancellationError() }
            catch { failures.append(.init(path: path, message: error.localizedDescription)) }
            await progress(.init(completed: index + 1, total: selected.count, name: (path as NSString).lastPathComponent))
        }
        return failures
    }

    func importItems(_ urls: [URL], to destination: String, conflict: WorkspaceFileConflict,
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        try await importItems(urls, to: transferDestination(destination), conflict: conflict, progress: progress)
    }

    /// Hold the picker grant and the coordinated read across inspection, copy and
    /// publication. Non-cooperating editors are detected by the recursive revision.
    func importItems(_ urls: [URL], to parent: WorkspaceTransferDirectory, conflict: WorkspaceFileConflict,
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        guard parent.guestPath != nil else { throw WorkspaceDirectoryError.outsideHome }
        return try await transferBatch(urls, into: parent, path: { $0.lastPathComponent }, progress: progress) { url in
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let name = try availableTarget(parent, name: validName(url.lastPathComponent), conflict: conflict) else { return }
            try NSFileProjectCoordinator().coordinateRead(at: url) { source in
                try Task.checkCancellation()
                let version = try readVersion(source)
                let children = version.mode & S_IFMT == S_IFDIR ? try descendants(of: source) : nil
                let selected = WorkspaceFileTarget(path: source.path, version: version, children: children)
                try stagedCopy(source, selected: selected, into: parent, name: name)
            }
        }
    }

    func exportItems(_ paths: [String], to destination: URL, conflict: WorkspaceFileConflict,
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        let parent = try exportDestination(destination)
        return try await exportItems(confirmed: targets(for: paths), to: parent, conflict: conflict, progress: progress)
    }

    func exportItems(confirmed items: [WorkspaceFileTarget], to destination: URL, conflict: WorkspaceFileConflict,
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        try await exportItems(confirmed: items, to: exportDestination(destination), conflict: conflict, progress: progress)
    }

    func exportItems(confirmed items: [WorkspaceFileTarget], to parent: WorkspaceTransferDirectory, conflict: WorkspaceFileConflict,
                     progress: @Sendable (WorkspaceFileProgress) async -> Void) async throws -> [WorkspaceFileFailure] {
        let selected = try batch(items)
        return try await transferBatch(selected, into: parent, path: { $0.path }, progress: progress) { item in
            let source = try resolve(item.path, directoryOnly: false)
            try verify(item, at: source)
            if let name = try availableTarget(parent, name: source.lastPathComponent, conflict: conflict) {
                try stagedCopy(source, selected: item, into: parent, name: name)
            }
        }
    }

    private func availableTarget(_ parent: WorkspaceTransferDirectory, name: String, conflict: WorkspaceFileConflict) throws -> String? {
        try parent.validate()
        func exists(_ name: String) throws -> Bool {
            var info = stat()
            if fstatat(parent.descriptor, name, &info, AT_SYMLINK_NOFOLLOW) == 0 { return true }
            guard errno == ENOENT else { throw WorkspaceDirectoryError.unavailable }
            return false
        }
        guard try exists(name) else { return name }
        switch conflict {
        case .skip: return nil
        case .cancel: throw CancellationError()
        case .keepBoth:
            let ext = (name as NSString).pathExtension
            let stem = ext.isEmpty ? name : (name as NSString).deletingPathExtension
            var index = 2
            var target: String
            repeat {
                try Task.checkCancellation()
                target = stem + " (\(index))" + (ext.isEmpty ? "" : "." + ext)
                index += 1
            } while try exists(target)
            return target
        }
    }

    private func isLink(_ path: String) -> Bool {
        let suffix = path.dropFirst(paths.guestHome.count).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return (try? paths.home.appendingPathComponent(suffix).resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
    }
    // Called inside the same WorkspaceMutation as the rename or move. Repository
    // actors for different windows share the same saved-locations file.
    private func updateLocations(from old: String, to next: String, renameLabel: Bool = false) throws {
        let rows = try locations().map { row in
            var row = row
            if row.path == old || row.path.hasPrefix(old + "/") {
                row.path = next + row.path.dropFirst(old.count)
                if renameLabel && row.path == next && row.name == (old as NSString).lastPathComponent {
                    row.name = (next as NSString).lastPathComponent
                }
            }
            return row
        }
        try writeLocations(rows)
    }

    private func stagedCopy(_ source: URL, selected: WorkspaceFileTarget, into parent: WorkspaceTransferDirectory, name: String) throws {
        let sourcePath = source.resolvingSymlinksInPath().standardizedFileURL.path
        let targetPath = parent.url.resolvingSymlinksInPath().standardizedFileURL.appendingPathComponent(name).path
        guard targetPath != sourcePath, !targetPath.hasPrefix(sourcePath + "/") else {
            throw FileBrowserError.message(FilesStrings.text("self_move"))
        }
        guard let version = selected.version, try readVersion(source) == version else { throw WorkspaceDirectoryError.changed }
        try parent.validate()
        let staging = ".lingxi-copy-" + UUID().uuidString
        let output = try createCopyItem(staging, in: parent.descriptor, version: version)
        var info = stat()
        guard fstat(output.fileDescriptor, &info) == 0 else { throw WorkspaceDirectoryError.unavailable }
        let created = WorkspaceFileVersion(info)
        var published = false
        defer {
            // Resolve cleanup relative to the original directory, even after a rename.
            if !published, fstatat(parent.descriptor, staging, &info, AT_SYMLINK_NOFOLLOW) == 0, created.sameObject(info) {
                if created.mode & S_IFMT == S_IFDIR {
                    _ = removefileat(parent.descriptor, staging, nil, removefile_flags_t(REMOVEFILE_RECURSIVE))
                } else {
                    unlinkat(parent.descriptor, staging, 0)
                }
            }
        }
        try copyTree(source, to: output, version: version, children: selected.children, prefix: "")
        guard fstat(output.fileDescriptor, &info) == 0 else { throw WorkspaceDirectoryError.unavailable }
        let completed = WorkspaceFileVersion(info)
        try output.close()
        try Task.checkCancellation()
        try WorkspaceMutation.perform {
            try Task.checkCancellation()
            try parent.validate()
            try verify(selected, at: source)
            try parent.validate()
            guard fstatat(parent.descriptor, staging, &info, AT_SYMLINK_NOFOLLOW) == 0,
                  completed == WorkspaceFileVersion(info) else { throw WorkspaceDirectoryError.changed }
            try Task.checkCancellation()
            guard renameatx_np(parent.descriptor, staging, parent.descriptor, name, UInt32(RENAME_EXCL)) == 0 else {
                throw errno == EEXIST ? WorkspaceDirectoryError.alreadyExists : WorkspaceDirectoryError.unavailable
            }
            published = true
        }
    }

    private func createCopyItem(_ name: String, in directory: Int32, version: WorkspaceFileVersion) throws -> FileHandle {
        let descriptor: Int32
        switch version.mode & S_IFMT {
        case S_IFDIR:
            guard mkdirat(directory, name, 0o755) == 0 else { throw WorkspaceDirectoryError.unavailable }
            descriptor = openat(directory, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            if descriptor < 0 { unlinkat(directory, name, AT_REMOVEDIR) }
        case S_IFREG:
            descriptor = openat(directory, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o644)
        default:
            throw WorkspaceDirectoryError.protectedDirectory
        }
        guard descriptor >= 0 else { throw WorkspaceDirectoryError.unavailable }
        return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    private func copyTree(_ source: URL, to output: FileHandle, version: WorkspaceFileVersion,
                          children: [String: WorkspaceFileVersion]?, prefix: String) throws {
        try Task.checkCancellation()
        if version.mode & S_IFMT == S_IFDIR {
            for child in try fm.contentsOfDirectory(at: source, includingPropertiesForKeys: nil) {
                let name = child.lastPathComponent
                let path = prefix + name
                guard let expected = children?[path], try readVersion(child) == expected else {
                    throw WorkspaceDirectoryError.changed
                }
                let next = try createCopyItem(name, in: output.fileDescriptor, version: expected)
                try copyTree(child, to: next, version: expected, children: children, prefix: path + "/")
                try next.close()
            }
        } else {
            try copyFile(source, to: output, version: version)
        }
    }

    private func copyFile(_ source: URL, to output: FileHandle, version: WorkspaceFileVersion) throws {
        let fd = open(source.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw WorkspaceDirectoryError.unavailable }
        let input = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? input.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, WorkspaceFileVersion(info) == version else { throw WorkspaceDirectoryError.changed }
        while let data = try input.read(upToCount: 256 * 1024), !data.isEmpty {
            try Task.checkCancellation()
            try output.write(contentsOf: data)
        }
        guard fstat(fd, &info) == 0, WorkspaceFileVersion(info) == version,
              fstat(output.fileDescriptor, &info) == 0, info.st_size == version.size else {
            throw WorkspaceDirectoryError.changed
        }
    }
}
