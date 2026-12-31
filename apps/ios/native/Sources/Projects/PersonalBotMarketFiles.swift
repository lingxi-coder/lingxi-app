import Darwin
import Foundation
import Observation

/// Captured before download and carried only in memory. Account and consent
/// changes invalidate this exact review synchronously, even if the user later
/// signs in again. The repository never blocks waiting for the main actor.
final class PersonalBotMarketAuthorization: @unchecked Sendable, Equatable {
    struct Revoked: LocalizedError {
        var errorDescription: String? { String(localized: "local_bot_market_changed") }
    }

    static func == (lhs: PersonalBotMarketAuthorization, rhs: PersonalBotMarketAuthorization) -> Bool { lhs === rhs }

    let owner: String
    private let isCurrent: @Sendable () -> Bool
    private let lock = NSLock()
    private var revoked = false

    init(owner: String, isCurrent: @escaping @Sendable () -> Bool) {
        self.owner = owner
        self.isCurrent = isCurrent
    }

    @MainActor func observe(_ allowed: @MainActor () -> Bool) throws {
        let accepted = withObservationTracking {
            allowed()
        } onChange: { [weak self] in self?.revoke() }
        if !accepted { revoke() }
        try check()
    }

    func revoke() { lock.withLock { revoked = true } }
    func check() throws { try commit {} }

    /// Hold the lock only for the guarded file rename, never during staging.
    func commit(_ replace: () throws -> Void) throws {
        try lock.withLock {
            guard !revoked, !owner.isEmpty, isCurrent() else {
                revoked = true
                throw Revoked()
            }
            try replace()
        }
    }
}

/// The private stage receives only the license and approved skills, outside
/// the workspace so normal skill discovery cannot execute release frontmatter.
struct PersonalBotMarketFiles: Sendable {
    let authorization: PersonalBotMarketAuthorization
    let info: PersonalBotMarketInfo
    let licenseFile: String
    let archive: BotMarketArchive

    func install(in project: URL) throws {
        try authorization.check()
        guard info == info.unbound, info.validationError() == nil else {
            throw ProjectRepositoryError.invalidProjectData
        }
        let directory = open(project.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard directory >= 0 else { throw POSIXError(.EIO) }
        defer { close(directory) }
        let package = try createDirectory("market-package", in: directory)
        defer { close(package) }
        try archive.withReader(authorization) { read in
            try write(read(licenseFile), named: "LICENSE", in: package)
            let root = try createDirectory("skills", in: package)
            defer { close(root) }
            for descriptor in info.skills {
                try autoreleasepool {
                    let path = "skills/\(descriptor.name)/SKILL.md"
                    // read checks the extracted bytes against this inventory hash.
                    guard archive.files[path]?.sha256 == descriptor.sha256 else {
                        throw ProjectRepositoryError.invalidProjectData
                    }
                    let data = try read(path)
                    let folder = try createDirectory(descriptor.name, in: root)
                    defer { close(folder) }
                    try write(data, named: "SKILL.md", in: folder)
                }
            }
        }
    }

    private func createDirectory(_ name: String, in parent: Int32) throws -> Int32 {
        guard mkdirat(parent, name, 0o700) == 0 else { throw POSIXError(.EIO) }
        let fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        return fd
    }

    private func write(_ bytes: Data, named name: String, in folder: Int32) throws {
        try Task.checkCancellation()
        try authorization.check()
        guard bytes.count <= 1_048_576, !bytes.contains(0), let text = String(data: bytes, encoding: .utf8),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ProjectRepositoryError.invalidProjectData
        }
        let fd = openat(folder, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: bytes)
        try handle.synchronize()
        try handle.close()
    }
}

/// The project index is the commit point for an install. Before that point only
/// private, hidden staging data exists. After it, an interrupted rename can be
/// replayed without reading a model account or reauthorizing the installation.
/// Removal commits the manifest first and only then retires the managed package.
final class BotPackageTransaction {
    private enum Operation: String, Codable { case install, remove }

    private struct Identity: Codable, Equatable {
        let device: dev_t
        let inode: ino_t

        init(_ url: URL) throws {
            var entry = stat()
            guard lstat(url.path, &entry) == 0, entry.st_mode & S_IFMT == S_IFDIR else {
                throw ProjectRepositoryError.invalidProjectData
            }
            device = entry.st_dev
            inode = entry.st_ino
        }
    }

    private struct Receipt: Codable {
        let operation: Operation
        let projectID: String
        let token: String
        let identity: Identity
    }

    // Read the index and snapshot its directory names under the same short
    // lock as the two publication renames. Never hold it while staging skills.
    static let catalogLock = NSLock()
    private static let prefix = ".market-bot-"
    private let handle: FileHandle
    private let journal: URL
    private let receipt: Receipt
    private(set) var committed = false

    private var project: URL { journal.deletingLastPathComponent().appendingPathComponent(receipt.projectID) }
    var staged: URL { journal.deletingPathExtension().appendingPathExtension("stage") }

    private init(_ journal: URL, _ handle: FileHandle, _ receipt: Receipt) {
        self.journal = journal
        self.handle = handle
        self.receipt = receipt
    }

    static func install(in root: URL, projectID: String) throws -> BotPackageTransaction {
        try begin(in: root, projectID: projectID, operation: .install)
    }

    static func removal(in project: URL) throws -> BotPackageTransaction? {
        guard try ownerCatalogFileExists(project.appendingPathComponent("market-package")) else { return nil }
        return try begin(in: project.deletingLastPathComponent(), projectID: project.lastPathComponent,
                         operation: .remove)
    }

    static func remove(in project: URL, commit: () throws -> Void) throws {
        guard let tx = try removal(in: project) else { return try commit() }
        do {
            try commit()
        } catch {
            tx.finish()
            throw error
        }
        // A cleanup error cannot undo a committed removal or leave the UI
        // displaying the old Bot. The receipt remains for the next load.
        tx.retirePackage()
    }

    private static func begin(in root: URL, projectID: String, operation: Operation) throws -> BotPackageTransaction {
        guard isLowercaseUUID(projectID) else { throw ProjectRepositoryError.invalidProjectID }
        let root = try requireCanonicalDirectory(root)
        let token = UUID().uuidString.lowercased()
        let journal = root.appendingPathComponent(prefix + token + ".json")
        let stage = journal.deletingPathExtension().appendingPathExtension("stage")
        let fd = open(journal.path, O_RDWR | O_EXLOCK | O_EXCL | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var createdStage = false
        do {
            let source: URL
            switch operation {
            case .install:
                try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false)
                createdStage = true
                source = stage
            case .remove:
                let project = try requireCanonicalDirectory(root.appendingPathComponent(projectID))
                source = project.appendingPathComponent("market-package")
            }
            let receipt = Receipt(operation: operation, projectID: projectID, token: token, identity: try Identity(source))
            try handle.write(contentsOf: JSONEncoder().encode(receipt))
            try handle.synchronize()
            return BotPackageTransaction(journal, handle, receipt)
        } catch {
            if createdStage { _ = rmdir(stage.path) }
            _ = unlink(journal.path)
            throw error
        }
    }

    func publish(_ commitIndex: () throws -> Void) throws {
        try Self.catalogLock.withLock {
            guard try !ownerCatalogFileExists(project), try Identity(staged) == receipt.identity else {
                throw ProjectRepositoryError.invalidProjectData
            }
            try commitIndex()
            committed = true
            try promote()
        }
    }

    private func promote() throws {
        guard try Identity(staged) == receipt.identity,
              renamex_np(staged.path, project.path, UInt32(RENAME_EXCL)) == 0 else {
            throw ProjectRepositoryError.invalidProjectData
        }
        finish()
    }

    private func retirePackage() {
        do {
            let source = try requireCanonicalDirectory(project).appendingPathComponent("market-package")
            if try ownerCatalogFileExists(source) {
                guard try Identity(source) == receipt.identity,
                      renamex_np(source.path, staged.path, UInt32(RENAME_EXCL)) == 0 else { return }
            }
            discardStage()
        } catch { /* Preserve the receipt until the package is accessible again. */ }
    }

    func discardStage() {
        do {
            if try ownerCatalogFileExists(staged) {
                guard try Identity(staged) == receipt.identity else { return }
                try FileManager.default.removeItem(at: staged)
            }
            finish()
        } catch { /* A partial cleanup can safely continue on the next load. */ }
    }

    private func finish() {
        var held = stat(), current = stat()
        guard fstat(handle.fileDescriptor, &held) == 0, lstat(journal.path, &current) == 0,
              held.st_dev == current.st_dev, held.st_ino == current.st_ino else { return }
        _ = unlink(journal.path)
    }

    /// A journal locked by a live writer belongs to that writer, even while
    /// another repository instance reads a scheduling or admission snapshot.
    static func recover(in root: URL, indexed: Set<String>, entries: [URL]) throws -> Bool {
        var promoted = false
        for file in entries where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
            let name = file.lastPathComponent
            let token = String(name.dropFirst(prefix.count).dropLast(5))
            guard isLowercaseUUID(token) else { continue }
            _ = try requireCanonicalDirectory(root)
            let fd = open(file.path, O_RDONLY | O_EXLOCK | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { continue }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? handle.close() }
            var entry = stat()
            guard fstat(fd, &entry) == 0, entry.st_mode & S_IFMT == S_IFREG, entry.st_nlink == 1,
                  entry.st_size > 0, entry.st_size <= 1024,
                  let data = try? handle.read(upToCount: 1024), data.count == entry.st_size,
                  (try? UniqueJSONKeyGuard.validate(data)) != nil,
                  let record = try? JSONDecoder().decode(Receipt.self, from: data),
                  record.token == token, isLowercaseUUID(record.projectID) else { continue }
            let tx = BotPackageTransaction(file, handle, record)
            switch record.operation {
            case .install:
                guard indexed.contains(record.projectID) else { tx.discardStage(); continue }
                if try ownerCatalogFileExists(tx.project) {
                    if try Identity(tx.project) == record.identity { tx.finish() }
                } else {
                    try tx.promote()
                    promoted = true
                }
            case .remove:
                // Retirement happens only after the manifest commit. Its
                // private trash remains reclaimable even if Code has since
                // removed the whole project.
                if (try? Identity(tx.staged)) == record.identity {
                    tx.discardStage()
                    continue
                }
                guard indexed.contains(record.projectID),
                      let directory = try? requireCanonicalDirectory(tx.project),
                      let manifest = try? ownerCatalogExpectation(directory.appendingPathComponent(projectManifestFileName)).bytes,
                      (try? UniqueJSONKeyGuard.validate(manifest)) != nil else { continue }
                let decoder = JSONDecoder()
                decoder.dateDecodingStrategy = .iso8601
                guard let current = try? decoder.decode(ProjectRecord.self, from: manifest),
                      current.id == record.projectID else { continue }
                if current.personalBot == nil { tx.retirePackage() } else { tx.finish() }
            }
        }
        return promoted
    }
}
