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
    let origin: String?
    private let isCurrent: @Sendable () -> Bool
    private let lock = NSLock()
    private var revoked = false

    init(owner: String, origin: String? = nil, isCurrent: @escaping @Sendable () -> Bool) {
        self.owner = owner
        self.origin = origin
        self.isCurrent = isCurrent
    }

    fileprivate var sourceDigest: String? {
        guard let origin, !origin.isEmpty else { return nil }
        return UnifiedAppMarket.digest(Data("\(origin)\0\(owner)".utf8))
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

    // Device-local proof only. Never add the account or market URL to the
    // profile sent to the runtime, the exported ZIP or the recovery journal.
    fileprivate static let receiptName = ".installation.json"
    fileprivate static func receipt(source: String, info: PersonalBotMarketInfo, licenseHash: String) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "source": source, "listingId": info.listingId, "versionId": info.versionId,
            "releaseDigest": info.releaseDigest, "licenseSha256": licenseHash
        ], options: [.sortedKeys])
    }

    func install(in project: URL) throws {
        try authorization.check()
        let directory = open(project.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard directory >= 0 else { throw POSIXError(.EIO) }
        defer { close(directory) }
        let package = try createDirectory("market-package", in: directory)
        defer { close(package) }
        try installContents(in: package)
    }

    fileprivate func installContents(in package: Int32) throws {
        guard info == info.unbound, info.validationError() == nil else {
            throw ProjectRepositoryError.invalidProjectData
        }
        try archive.withReader(authorization) { read in
            let license = try read(licenseFile)
            try write(license, named: "LICENSE", in: package)
            if let source = authorization.sourceDigest {
                let proof = try Self.receipt(source: source, info: info, licenseHash: UnifiedAppMarket.digest(license))
                try write(proof, named: Self.receiptName, in: package, permissions: 0o400)
            }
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

    private func write(_ bytes: Data, named name: String, in folder: Int32, permissions: mode_t = 0o600) throws {
        try Task.checkCancellation()
        try authorization.check()
        guard bytes.count <= 1_048_576, !bytes.contains(0), let text = String(data: bytes, encoding: .utf8),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ProjectRepositoryError.invalidProjectData
        }
        let fd = openat(folder, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, permissions)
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
    private enum Operation: String, Codable { case install, remove, upgrade }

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
        let upgrade: Upgrade?
    }

    // Record only public file names and digests. A recovery pass can distinguish
    // our old/new package from a replaced directory without storing grants.
    private struct Inventory: Codable {
        let version: String
        let digest: String
        let skills: [String: String]
        let license: String
        let proof: String?

        init(_ info: PersonalBotMarketInfo, source: String?, license: String) throws {
            guard info.validationError() == nil else { throw ProjectRepositoryError.invalidProjectData }
            version = info.versionId
            digest = info.releaseDigest
            skills = Dictionary(uniqueKeysWithValues: info.skills.map { ($0.name, $0.sha256) })
            self.license = license
            proof = try source.map {
                try UnifiedAppMarket.digest(PersonalBotMarketFiles.receipt(source: $0, info: info, licenseHash: license))
            }
        }

        static func fileHash(_ url: URL) throws -> String {
            var entry = stat()
            guard lstat(url.path, &entry) == 0, entry.st_nlink == 1, entry.st_mode & 0o111 == 0 else {
                throw ProjectRepositoryError.personalBotChanged
            }
            let file = try boundedOwnerCatalogSnapshot(url, maximumSize: 1_048_576)
            guard !file.bytes.isEmpty else { throw ProjectRepositoryError.personalBotChanged }
            return UnifiedAppMarket.digest(file.bytes)
        }

        func validate(_ package: URL, partial: Bool = false) throws {
            // Only descend through real directories enumerated on disk. Never
            // build paths from untrusted journal keys, or follow links.
            func children(_ url: URL, allowed: Set<String>) throws -> Set<String> {
                _ = try Identity(url)
                let names = Set(try FileManager.default.contentsOfDirectory(atPath: url.path))
                guard partial ? names.isSubset(of: allowed) : names == allowed else {
                    throw ProjectRepositoryError.personalBotChanged
                }
                return names
            }
            let marker = PersonalBotMarketFiles.receiptName
            let names = try children(package, allowed: proof == nil ? ["LICENSE", "skills"] : ["LICENSE", "skills", marker])
            if names.contains("LICENSE"), try Self.fileHash(package.appendingPathComponent("LICENSE")) != license {
                throw ProjectRepositoryError.personalBotChanged
            }
            if names.contains(marker), try Self.fileHash(package.appendingPathComponent(marker)) != proof {
                throw ProjectRepositoryError.personalBotChanged
            }
            guard names.contains("skills") else { return }
            let root = package.appendingPathComponent("skills")
            for name in try children(root, allowed: Set(skills.keys)) {
                let folder = root.appendingPathComponent(name)
                if try children(folder, allowed: ["SKILL.md"]).contains("SKILL.md"),
                   try Self.fileHash(folder.appendingPathComponent("SKILL.md")) != skills[name] {
                    throw ProjectRepositoryError.personalBotChanged
                }
            }
        }
    }

    private struct Upgrade: Codable {
        let project: Identity
        let original: Identity
        let listing: String
        let before: Inventory
        let after: Inventory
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

    static func upgrade(in project: URL, previous: PersonalBotMarketInfo,
                        files: PersonalBotMarketFiles) throws -> BotPackageTransaction {
        try files.authorization.check()
        guard let source = files.authorization.sourceDigest, let license = files.archive.files[files.licenseFile],
              previous.listingId == files.info.listingId, previous.versionId != files.info.versionId,
              previous.releaseDigest != files.info.releaseDigest else {
            throw ProjectRepositoryError.invalidProjectData
        }
        let project = try requireCanonicalDirectory(project)
        let live = try requireCanonicalDirectory(project.appendingPathComponent("market-package"))
        // Older installs predate the source proof. The first successful
        // upgrade adds one after verifying every existing skill.
        let bound = try ownerCatalogFileExists(live.appendingPathComponent(PersonalBotMarketFiles.receiptName))
        let before = try Inventory(previous, source: bound ? source : nil,
                                   license: Inventory.fileHash(live.appendingPathComponent("LICENSE")))
        let upgrade = try Upgrade(project: Identity(project), original: Identity(live), listing: previous.listingId,
                                  before: before, after: Inventory(files.info, source: source, license: license.sha256))
        try before.validate(live)
        let tx = try begin(in: project.deletingLastPathComponent(), projectID: project.lastPathComponent,
                           operation: .upgrade, upgrade: upgrade)
        do {
            let fd = open(tx.staged.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard fd >= 0 else { throw POSIXError(.EIO) }
            defer { close(fd) }
            var stat = stat()
            guard fstat(fd, &stat) == 0, stat.st_dev == tx.receipt.identity.device,
                  stat.st_ino == tx.receipt.identity.inode else { throw ProjectRepositoryError.invalidProjectData }
            try files.installContents(in: fd)
            return tx
        } catch {
            tx.discardUpgrade()
            throw error
        }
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

    private static func begin(in root: URL, projectID: String, operation: Operation,
                              upgrade: Upgrade? = nil) throws -> BotPackageTransaction {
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
            case .install, .upgrade:
                try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false,
                                                        attributes: [.posixPermissions: 0o700])
                createdStage = true
                source = stage
            case .remove:
                let project = try requireCanonicalDirectory(root.appendingPathComponent(projectID))
                source = project.appendingPathComponent("market-package")
            }
            let receipt = Receipt(operation: operation, projectID: projectID, token: token, identity: try Identity(source),
                                  upgrade: upgrade)
            try handle.write(contentsOf: JSONEncoder().encode(receipt))
            try handle.synchronize()
            return BotPackageTransaction(journal, handle, receipt)
        } catch {
            if createdStage { _ = rmdir(stage.path) }
            _ = unlink(journal.path)
            throw error
        }
    }

    func publish(_ commitCatalog: () throws -> Void) throws {
        try Self.catalogLock.withLock {
            if let upgrade = receipt.upgrade {
                try exchange(live: upgrade.original, hidden: receipt.identity)
                do {
                    try commitCatalog()
                    committed = true
                } catch {
                    // The journal remains locked until the caller unwinds. A
                    // failed rollback is retried by the next catalog load.
                    try exchange(live: receipt.identity, hidden: upgrade.original)
                    throw error
                }
                return
            }
            guard try !ownerCatalogFileExists(project), try Identity(staged) == receipt.identity else {
                throw ProjectRepositoryError.invalidProjectData
            }
            try commitCatalog()
            committed = true
            try promote()
        }
    }

    private var livePackage: URL { project.appendingPathComponent("market-package") }

    // Called after staging the new manifest, outside the short authorization
    // and publication locks. This catches changes while writing the candidate.
    func validateUpgrade() throws {
        guard let upgrade = receipt.upgrade else { return }
        try Task.checkCancellation()
        guard try Identity(project) == upgrade.project, try Identity(livePackage) == upgrade.original,
              try Identity(staged) == receipt.identity else { throw ProjectRepositoryError.personalBotChanged }
        try upgrade.before.validate(livePackage)
        try upgrade.after.validate(staged)
        try Task.checkCancellation()
    }

    private func exchange(live: Identity, hidden: Identity) throws {
        guard let upgrade = receipt.upgrade, try Identity(project) == upgrade.project,
              try Identity(livePackage) == live, try Identity(staged) == hidden,
              renamex_np(livePackage.path, staged.path, UInt32(RENAME_SWAP)) == 0 else {
            throw ProjectRepositoryError.personalBotChanged
        }
    }

    func discardUpgrade() {
        guard let upgrade = receipt.upgrade else { return }
        do {
            if try ownerCatalogFileExists(staged) {
                let identity = committed ? upgrade.original : receipt.identity
                guard try Identity(staged) == identity else { return }
                try (committed ? upgrade.before : upgrade.after).validate(staged, partial: true)
                guard try Identity(staged) == identity else { return }
                try FileManager.default.removeItem(at: staged)
            }
            finish()
        } catch { /* Leave unrecognized or inaccessible files untouched. */ }
    }

    private func recoverUpgrade(_ current: ProjectRecord) throws {
        guard let upgrade = receipt.upgrade, try Identity(project) == upgrade.project,
              let market = current.personalBot?.market, market.listingId == upgrade.listing else { return }
        // project.json is the durable commit point for upgrades. Recover in
        // either direction using only the two directories named by this journal.
        if market.versionId == upgrade.before.version && market.releaseDigest == upgrade.before.digest {
            committed = false
        } else if market.versionId == upgrade.after.version && market.releaseDigest == upgrade.after.digest {
            committed = true
        } else { return }
        let live = try Identity(livePackage)
        let expected = committed ? receipt.identity : upgrade.original
        if live != expected {
            guard live == (committed ? upgrade.original : receipt.identity) else { return }
            guard try Identity(staged) == expected else { throw ProjectRepositoryError.invalidProjectData }
            try (committed ? upgrade.after : upgrade.before).validate(staged)
            try exchange(live: live, hidden: expected)
        }
        discardUpgrade()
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
                  entry.st_size > 0, entry.st_size <= 65_536,
                  let data = try? handle.read(upToCount: 65_536), data.count == entry.st_size,
                  (try? UniqueJSONKeyGuard.validate(data)) != nil,
                  let record = try? JSONDecoder().decode(Receipt.self, from: data),
                  record.token == token, isLowercaseUUID(record.projectID),
                  (record.operation == .upgrade) == (record.upgrade != nil) else { continue }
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
            case .remove, .upgrade:
                // Retirement happens only after the manifest commit. Its
                // private trash remains reclaimable even if Code has since
                // removed the whole project.
                if record.operation == .remove, (try? Identity(tx.staged)) == record.identity {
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
                if record.operation == .upgrade { try tx.recoverUpgrade(current) }
                else if current.personalBot == nil { tx.retirePackage() } else { tx.finish() }
            }
        }
        return promoted
    }
}
