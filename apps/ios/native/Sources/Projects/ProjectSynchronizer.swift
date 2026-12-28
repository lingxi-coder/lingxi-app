import CryptoKit
import Darwin
import Foundation

private let syncTempMarker = ".__lingxi_temp__"
private let syncBackupMarker = ".__lingxi_backup__"
private let syncLongBackupMarker = ".__lingxi_long_backup__"
private let maxSyncEntries = 50_000
private let maxSyncFileBytes: Int64 = 2 * 1024 * 1024 * 1024
private let maxSyncTotalBytes: Int64 = 8 * 1024 * 1024 * 1024
private let minFreeSpaceBytes: Int64 = 64 * 1024 * 1024

protocol ProjectPathCoordinating: Sendable {
    func coordinateRead<T>(at url: URL, _ block: (URL) throws -> T) throws -> T
    func coordinateWrite<T>(at url: URL, _ block: (URL) throws -> T) throws -> T
}

struct NSFileProjectCoordinator: ProjectPathCoordinating {
    func coordinateRead<T>(at url: URL, _ block: (URL) throws -> T) throws -> T {
        try coordinate(url: url, writing: false, block)
    }

    func coordinateWrite<T>(at url: URL, _ block: (URL) throws -> T) throws -> T {
        try coordinate(url: url, writing: true, block)
    }

    private func coordinate<T>(url: URL, writing: Bool, _ block: (URL) throws -> T) throws -> T {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var result: Result<T, Error>?
        if writing {
            coordinator.coordinate(writingItemAt: url, options: [], error: &coordinationError) { coordinatedURL in
                result = Result { try block(coordinatedURL) }
            }
        } else {
            coordinator.coordinate(readingItemAt: url, options: [], error: &coordinationError) { coordinatedURL in
                result = Result { try block(coordinatedURL) }
            }
        }
        if let coordinationError { throw coordinationError }
        guard let result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }
}

// Native workspace operations share the short mutation boundary. The guest
// filesystem does not take this lock, so imports must also claim the actual
// entry atomically and publish without clobbering a concurrently created name.
enum WorkspaceMutation {
    private static let lock = NSLock()

    static func perform<T>(_ body: () throws -> T) rethrows -> T {
        try lock.withLock(body)
    }
}

// Exists only during the claim phase, from before moving the old inode
// until that inode has been restored or safely retired.
struct ProjectSyncClaim: Codable, Equatable, Sendable {
    let projectId: String
    let token: UUID
    let external: Bool
    let rootIdentity: String
    let originalPath: String
    let sourcePath: String
    let sourceSha256: String?
    let destinationSha256: String
    let baselineSha256: String?
    let device: dev_t
    let inode: ino_t
}

private struct DestinationEdit: Error {
    let sha256: String?
}

private struct SourceEdit: Error {
    let sha256: String?
}

struct ProjectExternalTransactionHooks: Sendable {
    var beforeInternalClaim: @Sendable () throws -> Void = {}
    var beforeInternalCommit: @Sendable () throws -> Void = {}
    var afterInternalPublish: @Sendable () throws -> Void = {}
    var beforePromoteTemp: @Sendable () throws -> Void = {}
    var beforeRestoreBackup: @Sendable () throws -> Void = {}
}

struct ScannedFile: Equatable, Sendable {
    let url: URL
    let sha256: String
    let sizeBytes: Int64
    let version: OwnerCatalogVersion
}

// Read volume UUIDs only at the synchronization boundary. Commit checks
// need a cheap identity unaffected by normal changes to directory contents.
private struct SyncRoot: Equatable {
    let device: dev_t
    let inode: ino_t
    let birthSeconds, birthNanos: Int

    init(_ url: URL) throws {
        var info = stat()
        guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else {
            throw ProjectSynchronizerError.wrongDirectory
        }
        device = info.st_dev
        inode = info.st_ino
        (birthSeconds, birthNanos) = (info.st_birthtimespec.tv_sec, info.st_birthtimespec.tv_nsec)
    }
}

// Only an observed absence may propagate a deletion. Skipped nodes also
// hide their descendants, even when neither side has a file at the prefix.
private struct DirectoryScan {
    var names = Set<String>()
    var files: [String: ScannedFile] = [:]
    var omitted: Set<String> = []
    var unclaimedArtifacts: Set<String> = []
    var backups: [String: URL] = [:]
    var directories: Set<String> = []
    var caseSensitive = false

    func excludes(_ path: String) -> Bool {
        directories.contains(path) || omitted.contains(path) || path.indices.contains {
            guard path[$0] == "/" else { return false }
            let ancestor = String(path[..<$0])
            // A regular file replacing a directory hides its entire subtree.
            return omitted.contains(ancestor) || files[ancestor] != nil
        }
    }

    func hasOmittedAncestor(_ path: String) -> Bool {
        guard !omitted.isEmpty else { return false }
        return path.indices.contains { path[$0] == "/" && omitted.contains(String(path[..<$0])) }
    }
}

// Build the alias plan before the first mutation. A case-only rename must
// never execute as an independent create and delete on an insensitive volume.
private struct SyncAliases {
    var previousName: [String: String] = [:]
    var consumed: Set<String> = []
    var blocked: Set<String> = []

    init(source: DirectoryScan, destination: DirectoryScan, baseline: ProjectSyncBaseline) {
        guard !source.caseSensitive || !destination.caseSensitive else { return }
        let entries = Set(source.files.keys).union(destination.files.keys)
            .union(source.directories).union(destination.directories)
            .union(source.omitted).union(destination.omitted)
        let folded = Dictionary(grouping: entries) { $0.folding(options: .caseInsensitive, locale: nil) }
        for group in folded.values where group.count > 1 {
            // Only pair two files in the same directory when the old target
            // is still the baseline. Distinct files, changed targets and
            // renamed subtrees require review, even during a bulk resolution.
            guard group.count == 2,
                  let old = group.first(where: { destination.files[$0] != nil }),
                  let new = group.first(where: { source.files[$0] != nil }),
                  old != new, source.files[old] == nil, destination.files[new] == nil,
                  !source.excludes(old), !destination.excludes(new),
                  old.split(separator: "/").dropLast() == new.split(separator: "/").dropLast(),
                  baseline.files[old]?.sha256 == destination.files[old]?.sha256,
                  baseline.files[new] == nil else {
                blocked.formUnion(group)
                continue
            }
            previousName[new] = old
            consumed.insert(old)
        }
    }

    func excludes(_ path: String) -> Bool {
        guard !blocked.isEmpty else { return false }
        return blocked.contains(path) || path.indices.contains {
            path[$0] == "/" && blocked.contains(String(path[..<$0]))
        }
    }
}

private struct SyncBudget {
    private(set) var entries = 0
    private(set) var totalBytes: Int64 = 0

    mutating func includeEntry() throws {
        entries += 1
        guard entries <= maxSyncEntries else {
            throw ProjectSynchronizerError.tooManyEntries(maxSyncEntries)
        }
    }

    mutating func includeFile(_ sizeBytes: Int64) throws {
        guard sizeBytes <= maxSyncFileBytes else {
            throw ProjectSynchronizerError.fileTooLarge
        }
        totalBytes += sizeBytes
        guard totalBytes <= maxSyncTotalBytes else {
            throw ProjectSynchronizerError.totalSizeTooLarge
        }
    }
}

final class ProjectWorkspaceSynchronizer: @unchecked Sendable {
    private let repository: ProjectRepository
    private let configDirName: String
    private let bookmarkResolver: ProjectBookmarkResolving
    private let coordinator: ProjectPathCoordinating
    private let now: @Sendable () -> Date
    private let hooks: ProjectExternalTransactionHooks
    private let availableCapacity: @Sendable (URL) throws -> Int64

    init(
        repository: ProjectRepository,
        configDirName: String = MobileUserStorage.directories().configDirName,
        bookmarkResolver: ProjectBookmarkResolving = SecurityScopedProjectBookmarkResolver(),
        coordinator: ProjectPathCoordinating = NSFileProjectCoordinator(),
        now: @escaping @Sendable () -> Date = { Date() },
        hooks: ProjectExternalTransactionHooks = .init(),
        availableCapacity: @escaping @Sendable (URL) throws -> Int64 = {
            try $0.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
                .volumeAvailableCapacityForImportantUsage ?? 0
        }
    ) {
        self.repository = repository
        self.configDirName = configDirName
        self.bookmarkResolver = bookmarkResolver
        self.coordinator = coordinator
        self.now = now
        self.hooks = hooks
        self.availableCapacity = availableCapacity
    }

    // These two files are local scheduler ownership state, not workspace content.
    private func isLocalSchedulerOwnershipPath(_ path: String) -> Bool {
        path == "\(configDirName)/scheduled_owner_reservations.jsonl" || path == "\(configDirName)/scheduled_tasks.lock"
    }

    func importInitial(projectId: String) throws -> ProjectSyncResult {
        try synchronize(projectId: projectId, direction: .externalToInternal, resolution: nil)
    }

    func reimport(projectId: String) throws -> ProjectSyncResult {
        try synchronize(projectId: projectId, direction: .externalToInternal, resolution: nil)
    }

    // A bookmark grants access. It does not prove that a new selection
    // belongs to this project's baseline. Keep this check inside the sync
    // boundary so a new grant cannot replace the old one before validation.
    func reauthorize(projectId: String, directoryURL: URL) throws -> ProjectSyncResult {
        try bookmarkResolver.withInitialAccess(to: directoryURL) { picked in
            try synchronize(projectId: projectId, direction: .externalToInternal,
                            resolution: nil, renewal: picked)
        }
    }

    private func directoryIdentity(_ url: URL) throws -> String {
        let root = try requireCanonicalDirectory(url)
        let stamp = try SyncRoot(root)
        // Directory names may change. The creation time also distinguishes
        // an inode that was recycled after the original directory was removed.
        let uuid = try? root.resourceValues(forKeys: [.volumeUUIDStringKey]).volumeUUIDString
        let volume = uuid ?? String(stamp.device)
        return "\(volume)/\(stamp.inode)/\(stamp.birthSeconds)/\(stamp.birthNanos)"
    }

    func export(projectId: String) throws -> ProjectSyncResult {
        try synchronize(projectId: projectId, direction: .internalToExternal, resolution: nil)
    }

    func reviewConflicts(projectId: String) throws -> [ProjectSyncConflict] {
        try synchronize(projectId: projectId, direction: .externalToInternal, resolution: nil, inspectOnly: true).conflicts
    }

    func resolve(projectId: String, resolution: ProjectConflictResolution,
                 reviewed: [ProjectSyncConflict] = []) throws -> ProjectSyncResult {
        try synchronize(
            projectId: projectId,
            direction: resolution == .keepInternal ? .internalToExternal : .externalToInternal,
            resolution: resolution, reviewed: reviewed
        )
    }

    private func synchronize(
        projectId: String,
        direction: ProjectSyncDirection,
        resolution: ProjectConflictResolution?,
        renewal: URL? = nil,
        reviewed: [ProjectSyncConflict] = [],
        inspectOnly: Bool = false
    ) throws -> ProjectSyncResult {
        let snapshot = try repository.project(projectId: projectId)
        var confirmed: [String: ProjectSyncConflict] = [:]
        if resolution != nil, snapshot.record.syncState == .conflict {
            // A replacement review invalidates even a matching path. A legacy
            // review has no saved generation and still requires all three hashes.
            let saved = snapshot.record.syncConflicts ?? []
            let previous = Dictionary(saved.map { ($0.relativePath, $0) }, uniquingKeysWith: { first, _ in first })
            for entry in reviewed where entry.projectId == projectId {
                if saved.isEmpty ? entry.reviewID == nil : previous[entry.relativePath] == entry {
                    confirmed[entry.relativePath] = entry
                }
            }
        }
        guard snapshot.record.storageKind == .externalBookmarkMirror else {
            throw ProjectSynchronizerError.internalProjectsHaveNoExternalDirectory
        }
        guard let bookmark = snapshot.record.sourceBookmark else {
            throw ProjectSynchronizerError.missingBookmark
        }

        if direction == .internalToExternal && bookmark.pendingReimport == true {
            throw ProjectSynchronizerError.incompleteReimport
        }
        var baseline = try repository.readBaseline(projectId: projectId)
        let internalRoot = snapshot.sourceWorkspace.hostURL
        let workspaceIdentity = try directoryIdentity(internalRoot)
        if let previous = baseline.workspaceIdentity, previous != workspaceIdentity {
            // A restored/recreated directory is a new mirror. An explicit reimport
            // may merge it as a first sync, never apply the old deletion history.
            guard direction == .externalToInternal, resolution == nil else {
                throw ProjectSynchronizerError.incompleteReimport
            }
            baseline.files.removeAll()
            baseline.pendingPaths = nil
            baseline.workspaceIdentity = nil
        }
        let longNames = recoveryNames(baseline.files.keys)
        let resolved: ResolvedProjectBookmark
        var syncing = snapshot.record
        var verifyLegacyContents = false
        if let renewal {
            let selected = try directoryIdentity(renewal)
            if let expected = baseline.directoryIdentity {
                guard selected == expected else { throw ProjectSynchronizerError.wrongDirectory }
            } else {
                // Older baselines have no directory ID. A path hint alone
                // cannot distinguish a replacement directory at the same path.
                guard let hint = bookmark.pathHint,
                      URL(fileURLWithPath: hint).standardizedFileURL.path == renewal.standardizedFileURL.path else {
                    throw ProjectSynchronizerError.wrongDirectory
                }
                verifyLegacyContents = true
            }
            let replacement = try bookmarkResolver.makeBookmark(for: renewal)
            resolved = try bookmarkResolver.resolve(replacement)
            guard try directoryIdentity(resolved.url) == selected else { throw ProjectSynchronizerError.wrongDirectory }
            syncing.sourceBookmark = replacement
        } else {
            do {
                resolved = try bookmarkResolver.resolve(bookmark)
            } catch {
                if inspectOnly { throw error }
                let lost = try repository.updateProject(snapshot.record.with(syncState: .authorizationLost))
                return ProjectSyncResult(project: lost, conflicts: [], copiedFiles: 0, skippedFiles: 0)
            }
        }
        defer { withExtendedLifetime(resolved) {} }
        let externalRoot = try requireCanonicalDirectory(resolved.url)
        let identity = try directoryIdentity(externalRoot)
        if let expected = baseline.directoryIdentity, expected != identity {
            throw ProjectSynchronizerError.wrongDirectory
        }
        if resolved.isStale && !inspectOnly {
            var refreshed = try bookmarkResolver.refreshBookmark(for: resolved)
            refreshed.isStale = false
            syncing.sourceBookmark = refreshed
        }
        syncing.syncState = .syncing
        syncing.sourceBookmark?.isStale = false
        syncing.sourceBookmark?.pendingReimport = bookmark.pendingReimport
        if renewal == nil && !inspectOnly { _ = try repository.updateProject(syncing) }
        var nextBaseline = baseline.files
        var pending = baseline.pendingPaths ?? []
        var uncertainPublication: String?
        var journaled = false
        var beganRenewal = false
        do {
            let internalStamp = try SyncRoot(internalRoot)
            var internalScan = try scanDirectory(root: internalRoot, enforceWorkspaceSafety: true, longNames: longNames)
            guard try directoryIdentity(internalRoot) == workspaceIdentity else { throw ProjectSynchronizerError.incompleteReimport }
            var conflicts: [ProjectSyncConflict] = []
            var copied = 0
            var skipped = 0
            var changedDuringBatch = false

            let exporting = direction == .internalToExternal
            func reconcile(_ root: URL) throws {
                let externalStamp = try SyncRoot(root)
                guard try directoryIdentity(root) == identity else { throw ProjectSynchronizerError.wrongDirectory }
                func validateRoots() throws {
                    guard try SyncRoot(internalRoot) == internalStamp else { throw ProjectSynchronizerError.incompleteReimport }
                    guard try SyncRoot(root) == externalStamp else { throw ProjectSynchronizerError.wrongDirectory }
                }
                // Take the snapshot inside coordination. A non-cooperating
                // editor can still save later, so commit checks the claimed file.
                var externalScan = try scanDirectory(root: root, enforceWorkspaceSafety: false, longNames: longNames)
                let canRecover = !inspectOnly && resolution == nil
                try reconcileBackups(in: &internalScan, counterpart: externalScan, root: internalRoot,
                                     identity: workspaceIdentity, projectId: projectId, baseline: baseline,
                                     external: false, canRecover: canRecover)
                try reconcileBackups(in: &externalScan, counterpart: internalScan, root: root,
                                     identity: identity, projectId: projectId, baseline: baseline,
                                     external: true, canRecover: canRecover && exporting)
                let internalFiles = internalScan.files
                let externalFiles = externalScan.files
                if renewal != nil {
                    if verifyLegacyContents && !baseline.files.allSatisfy({ externalFiles[$0.key]?.sha256 == $0.value.sha256 }) {
                        throw ProjectSynchronizerError.wrongDirectory
                    }
                    syncing.sourceBookmark?.pendingReimport = true
                    _ = try repository.updateProject(syncing)
                    beganRenewal = true
                }
                let aliases = SyncAliases(source: exporting ? internalScan : externalScan,
                                          destination: exporting ? externalScan : internalScan, baseline: baseline)
                let paths = Set(externalFiles.keys).union(internalFiles.keys).union(baseline.files.keys)
                let unclaimed = externalScan.unclaimedArtifacts.union(internalScan.unclaimedArtifacts)
                // Publish every addition/replacement before the first removal. A
                // rename is otherwise two unrelated paths in lexical order.
                let sourceFiles = exporting ? internalFiles : externalFiles
                let ordered = paths.union(unclaimed).sorted()
                let writes = ordered.filter { sourceFiles[$0] != nil }
                let removals = ordered.filter { sourceFiles[$0] == nil }
                // A later write can race an already reconciled path. Retain only
                // metadata here, not a second copy or digest of each file.
                var reconciled: [(path: String, local: OwnerCatalogVersion?, external: OwnerCatalogVersion?)] = []
                var incompleteWrite = false
                for path in writes + removals {
                    guard !isLocalSchedulerOwnershipPath(path), !aliases.consumed.contains(path) else { continue }
                    let old = aliases.previousName[path] ?? path
                    let externalFile = externalFiles[exporting ? old : path]
                    let internalFile = internalFiles[exporting ? path : old]
                    // Older mirrors have no internal directory identity. On
                    // reimport, restore a missing file instead of implicitly
                    // confirming that its disappearance was a local deletion.
                    let unverifiedAbsence = !exporting && baseline.workspaceIdentity == nil && internalFile == nil
                    let baselineHash = unverifiedAbsence ? nil : baseline.files[old]?.sha256
                    if exporting && externalScan.hasOmittedAncestor(path) {
                        throw ProjectSynchronizerError.copyEscapedWorkspace
                    }
                    // Never propagate a possible loss from an interrupted legacy renewal.
                    let uncertainDeletion = exporting && (baseline.directoryIdentity == nil || baseline.workspaceIdentity == nil)
                        && baselineHash != nil
                        && internalFile == nil && externalFile != nil
                    let excluded = uncertainDeletion || unclaimed.contains(path) || aliases.excludes(path)
                        || internalScan.excludes(path) || externalScan.excludes(path)
                    let reviewed = confirmed[path]
                    let matches = reviewed != nil && old == path && reviewed?.baselineSha256 == baselineHash
                        && reviewed?.internalSha256 == internalFile?.sha256 && reviewed?.externalSha256 == externalFile?.sha256
                    func choose(_ choice: ProjectConflictResolution?) -> ProjectSyncAction {
                        decideProjectSyncAction(direction: direction, resolution: choice, baselineSha256: baselineHash,
                                                externalSha256: externalFile?.sha256, internalSha256: internalFile?.sha256,
                                                uncertain: pending.contains(old))
                    }
                    var action = choose(nil)
                    if excluded || (reviewed != nil && !matches) {
                        action = .conflict
                    } else if let resolution {
                        // Only a real, reviewed conflict authorizes a mutation.
                        // Never turn an omitted node into an approved deletion.
                        if action == .conflict {
                            if matches { action = choose(resolution) }
                        } else if action == .updateBaseline, internalFile?.sha256 == baselineHash, old == path {
                            reconciled.append((path, internalFile?.version, externalFile?.version))
                            continue
                        } else {
                            action = .skip
                        }
                    } else if old != path && !pending.contains(old) {
                        action = exporting ? .copyInternal : .copyExternal
                    }
                    func conflict(_ internalHash: String?, _ externalHash: String?) {
                        if sourceFiles[path] != nil { incompleteWrite = true }
                        conflicts.append(ProjectSyncConflict(projectId: projectId, relativePath: path,
                                                             internalSha256: internalHash, externalSha256: externalHash,
                                                             baselineSha256: baselineHash))
                        skipped += 1
                    }
                    switch action {
                    case .conflict:
                        conflict(internalFile?.sha256, externalFile?.sha256)
                    case .copyInternal, .deleteExternal, .copyExternal, .deleteInternal:
                        let source = exporting ? internalFile : externalFile
                        let expected = exporting ? externalFile : internalFile
                        // A conflicted new name might be the only destination for
                        // the next removal. Keep the old version until resolved.
                        if source == nil && incompleteWrite {
                            conflict(internalFile?.sha256, externalFile?.sha256)
                            continue
                        }
                        if inspectOnly { continue }
                        do {
                            if exporting {
                                try assertSafeExternalMutationPath(root: root, relativePath: path)
                                if let source, !isSafeProjectWorkspacePath(root: internalRoot, candidate: source.url) {
                                    throw ProjectSynchronizerError.sourceEscapedWorkspace
                                }
                            }
                            // One atomic write ahead of the batch. If even the error
                            // checkpoint fails, a reopen must review divergent versions.
                            if !journaled {
                                var journal = baseline
                                journal.pendingPaths = pending.union(paths.filter {
                                    internalFiles[$0]?.sha256 != externalFiles[$0]?.sha256
                                })
                                try repository.writeBaseline(projectId: projectId, baseline: journal)
                                journaled = true
                            }
                            let published = try applyMutation(source: source, expected: expected, exporting: exporting,
                                              destinationRoot: exporting ? root : internalRoot, relativePath: path,
                                              projectId: projectId, destinationIdentity: exporting ? identity : workspaceIdentity,
                                              baselineHash: baselineHash, didPublish: { uncertainPublication = old }) {
                                try validateRoots()
                                // The final commit must validate both sides, even for an
                                // ordinary sync with no conflict review or no staged file.
                                try validateSource(source, root: exporting ? internalRoot : root, path: path)
                            }
                            reconciled.append((path, exporting ? source?.version : published,
                                               exporting ? published : source?.version))
                        } catch let edit as SourceEdit {
                            if exporting { conflict(edit.sha256, externalFile?.sha256) }
                            else { conflict(internalFile?.sha256, edit.sha256) }
                            continue
                        } catch let edit as DestinationEdit {
                            if exporting { conflict(internalFile?.sha256, edit.sha256) }
                            else { conflict(edit.sha256, externalFile?.sha256) }
                            continue
                        }
                        uncertainPublication = nil
                        pending.remove(old)
                        if old != path { nextBaseline.removeValue(forKey: old) }
                        if let source {
                            nextBaseline[path] = ProjectSyncFile(relativePath: path, sha256: source.sha256, sizeBytes: source.sizeBytes)
                            copied += 1
                        } else {
                            nextBaseline.removeValue(forKey: path)
                        }
                    case .updateBaseline:
                        pending.remove(path)
                        reconciled.append((path, internalFile?.version, externalFile?.version))
                        if let file = externalFile ?? internalFile {
                            nextBaseline[path] = ProjectSyncFile(relativePath: path, sha256: file.sha256, sizeBytes: file.sizeBytes)
                        }
                    case .removeBaseline:
                        pending.remove(path)
                        reconciled.append((path, nil, nil))
                        if exporting { try assertSafeExternalMutationPath(root: root, relativePath: path) }
                        nextBaseline.removeValue(forKey: path)
                    case .skip:
                        skipped += 1
                    }
                }
                // Keep the common baseline we actually published. A subsequent
                // edit must be merged against it, never silently adopted as synced.
                if !inspectOnly && skipped == 0 && conflicts.isEmpty {
                    changedDuringBatch = reconciled.contains { pair in
                        !matchesVersion(pair.local, at: internalRoot.appendingPathComponent(pair.path)) ||
                        !matchesVersion(pair.external, at: root.appendingPathComponent(pair.path))
                    }
                }
                if !inspectOnly && !changedDuringBatch && skipped == 0 && conflicts.isEmpty {
                    // Re-enumerate names only. Version checks above cover existing files.
                    let expected = Set(nextBaseline.keys)
                    for (directory, local) in [(internalRoot, true), (root, false)] {
                        let final = try scanDirectory(root: directory, enforceWorkspaceSafety: local,
                                                      longNames: longNames, namesOnly: true)
                        if final.names != expected {
                            changedDuringBatch = true
                            break
                        }
                    }
                }
                try validateRoots()
            }
            if exporting { try coordinator.coordinateWrite(at: externalRoot, reconcile) }
            else { try coordinator.coordinateRead(at: externalRoot, reconcile) }

            conflicts.sort { $0.relativePath < $1.relativePath }
            if inspectOnly {
                return ProjectSyncResult(project: snapshot, conflicts: conflicts, copiedFiles: 0, skippedFiles: skipped)
            }
            // Preserve the legacy export guard on a conflicted export.
            // A first import with only conflicts has established no baseline.
            let canBind = baseline.directoryIdentity != nil || conflicts.isEmpty
                || (direction == .externalToInternal && !nextBaseline.isEmpty)
            guard try directoryIdentity(internalRoot) == workspaceIdentity else { throw ProjectSynchronizerError.incompleteReimport }
            let canBindWorkspace = canBind && (baseline.workspaceIdentity != nil || conflicts.isEmpty || !exporting)
            let updatedBaseline = ProjectSyncBaseline(files: nextBaseline, directoryIdentity: canBind ? identity : nil,
                                                      workspaceIdentity: canBindWorkspace ? workspaceIdentity : nil,
                                                      pendingPaths: pending.isEmpty ? nil : pending)
            if journaled || updatedBaseline != baseline {
                try repository.writeBaseline(projectId: projectId, baseline: updatedBaseline)
                journaled = false
            }
            var current = try repository.project(projectId: projectId).record
            current.lastSyncAt = now()
            current.sourceBookmark?.isStale = false
            current.sourceBookmark?.pendingReimport = nil
            current.syncConflicts = nil
            if !conflicts.isEmpty {
                let reviewID = UUID()
                for index in conflicts.indices { conflicts[index].reviewID = reviewID }
                current.syncConflicts = conflicts
                current.syncState = .conflict
            } else if skipped > 0 || changedDuringBatch {
                current.syncState = .changesPending
            } else {
                current.syncState = .synced
            }
            let updated = try repository.updateProject(current)
            return ProjectSyncResult(project: updated, conflicts: conflicts, copiedFiles: copied, skippedFiles: skipped)
        } catch {
            if inspectOnly || (renewal != nil && !beganRenewal) { throw error }
            if journaled {
                var checkpoint = baseline
                if let uncertainPublication { pending.insert(uncertainPublication) }
                checkpoint.files = nextBaseline
                checkpoint.pendingPaths = pending.isEmpty ? nil : pending
                // If storage is full the write-ahead marker remains authoritative.
                try? repository.writeBaseline(projectId: projectId, baseline: checkpoint)
            }
            var failed = syncing
            failed.syncState = .error
            _ = try repository.updateProject(failed)
            throw error
        }
    }

    private func scanDirectory(root: URL, enforceWorkspaceSafety: Bool, longNames: [String: String], namesOnly: Bool = false) throws -> DirectoryScan {
        let canonicalRoot = try requireCanonicalDirectory(root)
        var budget = SyncBudget()
        var scan = DirectoryScan()
        scan.caseSensitive = (try? canonicalRoot.resourceValues(forKeys: [.volumeSupportsCaseSensitiveNamesKey])
            .volumeSupportsCaseSensitiveNames) == true
        func readFile(_ url: URL) throws -> ScannedFile {
            var info = stat()
            guard lstat(url.path, &info) == 0 else { throw ProjectSynchronizerError.externalDataMutated(url.lastPathComponent) }
            let version = try OwnerCatalogVersion(info)
            let hashed = try hashFile(at: url)
            guard lstat(url.path, &info) == 0, try OwnerCatalogVersion(info) == version, version.size == hashed.sizeBytes else {
                throw ProjectSynchronizerError.externalDataMutated(url.lastPathComponent)
            }
            try budget.includeFile(hashed.sizeBytes)
            return ScannedFile(url: url, sha256: hashed.sha256, sizeBytes: hashed.sizeBytes, version: version)
        }
        var stack = [(canonicalRoot, "")]

        while let (directory, prefix) = stack.popLast() {
            let depth = directory.pathComponents.count - canonicalRoot.pathComponents.count
            guard depth <= 64 else { throw ProjectSynchronizerError.directoryDepthExceeded }
            let entries = try FileManager.default.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey],
                options: []
            )
            for entry in entries {
                try budget.includeEntry()
                let name = entry.lastPathComponent
                if let original = try backupOriginal(name, longNames: longNames) {
                    let path = syncOriginalPath(root: canonicalRoot, artifact: entry, original: original)
                    guard !isLocalSchedulerOwnershipPath(path) else { continue }
                    // Inventory the whole directory before attempting recovery.
                    // In particular, never restore the first of multiple backups.
                    let values = try entry.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                    guard isSafeRelativePath(path), scan.backups[path] == nil,
                          values.isRegularFile == true, values.isSymbolicLink != true,
                          isSafeProjectWorkspacePath(root: canonicalRoot, candidate: entry) else {
                        throw ProjectSynchronizerError.recoveryRequired(prefix + name)
                    }
                    scan.backups[path] = entry
                    continue
                }
                if let original = syncArtifactOriginalName(name: name, marker: syncTempMarker) {
                    // A name alone is not evidence of ownership. Only the creating
                    // transaction can remove its own temporary inode.
                    if !isLocalSchedulerOwnershipPath(prefix + original) {
                        scan.unclaimedArtifacts.insert(prefix + name)
                        scan.omitted.insert(prefix + name)
                    }
                    continue
                }
                let values = try entry.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
                // URL standardization may resolve even a dangling symlink.
                // Use the lexical name from the directory enumeration.
                let path = prefix + name
                if values.isSymbolicLink == true ||
                    (enforceWorkspaceSafety && !isSafeProjectWorkspacePath(root: canonicalRoot, candidate: entry)) {
                    scan.omitted.insert(path)
                } else if values.isDirectory == true {
                    scan.directories.insert(path)
                    stack.append((entry, path + "/"))
                } else if values.isRegularFile == true && isSafeRelativePath(path) && !isLocalSchedulerOwnershipPath(path) {
                    if namesOnly { scan.names.insert(path) }
                    else { scan.files[path] = try readFile(entry) }
                } else {
                    scan.omitted.insert(path)
                }
            }
        }
        return scan
    }

    // Staging verifies bytes, but an editor can replace the source after
    // staging. A deletion also requires the source to remain absent.
    private func validateSource(_ expected: ScannedFile?, root: URL, path: String) throws {
        let url = root.appendingPathComponent(path)
        guard isSafeProjectWorkspacePath(root: root, candidate: url) else {
            throw ProjectSynchronizerError.sourceEscapedWorkspace
        }
        var info = stat()
        if lstat(url.path, &info) != 0 {
            guard errno == ENOENT else { throw ProjectSynchronizerError.externalDataMutated(path) }
            if expected != nil { throw SourceEdit(sha256: nil) }
            return
        }
        let observed = try OwnerCatalogVersion(info)
        if observed != expected?.version {
            let hashed = try hashFile(at: url)
            guard lstat(url.path, &info) == 0, try OwnerCatalogVersion(info) == observed else {
                throw ProjectSynchronizerError.externalDataMutated(path)
            }
            throw SourceEdit(sha256: hashed.sha256)
        }
    }

    private func matchesVersion(_ expected: OwnerCatalogVersion?, at url: URL) -> Bool {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { return errno == ENOENT && expected == nil }
        guard let expected else { return false }
        return (try? OwnerCatalogVersion(info)) == expected
    }

    private func applyMutation(source: ScannedFile?, expected: ScannedFile?, exporting: Bool,
                               destinationRoot: URL, relativePath path: String, projectId: String,
                               destinationIdentity: String, baselineHash: String?, didPublish: () -> Void,
                               validateRoots: () throws -> Void) throws -> OwnerCatalogVersion? {
        guard isSafeRelativePath(path), !path.contains("\\"), !path.contains("\0") else {
            throw ProjectSynchronizerError.unsafeRelativePath(path)
        }
        let root = try requireCanonicalDirectory(destinationRoot)
        let writeError = exporting ? ProjectSynchronizerError.cannotWriteExternal(path) : .cannotWriteInternal(path)
        let readError = exporting ? ProjectSynchronizerError.cannotReadExternal(path) : .cannotReadInternal(path)
        let target = root.appendingPathComponent(path)
        let name = target.lastPathComponent
        if !exporting, let source, try availableCapacity(root) < source.sizeBytes + minFreeSpaceBytes {
            throw ProjectSynchronizerError.notEnoughFreeSpace(path)
        }
        let parent = try openWorkspaceParent(root: root, path: path, create: expected == nil)
        func version(_ leaf: String) -> OwnerCatalogVersion? {
            var info = stat()
            guard fstatat(parent, leaf, &info, AT_SYMLINK_NOFOLLOW) == 0 else { return nil }
            return try? OwnerCatalogVersion(info)
        }
        defer { close(parent) }
        let temp = ".stage" + syncTempMarker + UUID().uuidString
        var staged: OwnerCatalogVersion?
        defer {
            if let staged, let current = version(temp),
               current.device == staged.device, current.inode == staged.inode {
                unlinkat(parent, temp, 0)
            }
        }
        if let source {
            let fd = openat(parent, temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
            guard fd >= 0 else { throw writeError }
            let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? output.close() }
            var info = stat()
            guard fstat(fd, &info) == 0 else { throw writeError }
            staged = try OwnerCatalogVersion(info)
            if exporting, let expected {
                var original = stat()
                guard fstatat(parent, expected.url.lastPathComponent, &original, AT_SYMLINK_NOFOLLOW) == 0,
                      (try? OwnerCatalogVersion(original)) == expected.version else {
                    throw DestinationEdit(sha256: nil)
                }
                // Preserve ordinary permissions, never transfer setuid/setgid bits.
                guard fchmod(fd, original.st_mode & 0o777) == 0 else { throw writeError }
            }
            let input = try makeInputStream(at: source.url, error: exporting ? .cannotReadInternal(path) : .cannotReadExternal(path))
            let verified = try stream(input, hash: true) { try output.write(contentsOf: $0) }
            guard verified.sha256 == source.sha256, verified.sizeBytes == source.sizeBytes,
                  fstat(fd, &info) == 0, info.st_size == source.sizeBytes else {
                throw ProjectSynchronizerError.externalDataMutated(name)
            }
            staged = try OwnerCatalogVersion(info)
        }

        var published: OwnerCatalogVersion?
        func commit() throws {
            func validateParent() throws {
                var current = stat(), pinned = stat()
                guard fstat(parent, &pinned) == 0,
                      isSafeProjectWorkspacePath(root: root, candidate: target),
                      lstat(target.deletingLastPathComponent().path, &current) == 0,
                      current.st_dev == pinned.st_dev, current.st_ino == pinned.st_ino else {
                    throw ProjectSynchronizerError.copyEscapedWorkspace
                }
            }
            func digest(_ leaf: String) throws -> String? {
                let fd = openat(parent, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
                if fd < 0, errno == ENOENT { return nil }
                guard fd >= 0 else { throw readError }
                let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
                defer { try? handle.close() }
                var info = stat()
                guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
                    throw ProjectSynchronizerError.pathTypeConflict(path)
                }
                var hash = SHA256()
                var size = 0
                while let bytes = try handle.read(upToCount: 64 * 1024), !bytes.isEmpty {
                    size += bytes.count
                    guard size <= maxSyncFileBytes else { throw ProjectSynchronizerError.fileTooLarge }
                    hash.update(data: bytes)
                }
                return hash.finalize().hexString
            }

            if !exporting { try hooks.beforeInternalClaim() }
            try validateRoots()
            try validateParent()
            let original = expected?.url.lastPathComponent ?? name
            let token = UUID()
            let backup = needsCompactBackup(original)
                ? compactBackupKey(original) + syncLongBackupMarker + token.uuidString
                : original + syncBackupMarker + token.uuidString
            var pending: ProjectSyncClaim?
            defer {
                // Leave the claim in place if rollback or cleanup was blocked.
                if let pending {
                    var info = stat()
                    if fstatat(parent, backup, &info, AT_SYMLINK_NOFOLLOW) != 0, errno == ENOENT {
                        try? repository.finishSyncClaim(pending)
                    }
                }
            }
            if let expected {
                let claim = ProjectSyncClaim(projectId: projectId, token: token, external: exporting,
                    rootIdentity: destinationIdentity, originalPath: String(path.dropLast(name.count)) + original,
                    sourcePath: path, sourceSha256: source?.sha256, destinationSha256: expected.sha256,
                    baselineSha256: baselineHash, device: expected.version.device, inode: expected.version.inode)
                try repository.prepareSyncClaim(claim)
                pending = claim
                try validateRoots()
                try validateParent()
                // Verify the inode we actually moved, never a stale pre-rename
                // hash. Editors can replace the name even inside this lock.
                guard version(original) == expected.version else {
                    throw DestinationEdit(sha256: try digest(original))
                }
                if renameatx_np(parent, original, parent, backup, UInt32(RENAME_EXCL)) != 0 {
                    if errno == ENOENT { throw DestinationEdit(sha256: nil) }
                    throw writeError
                }
            }
            let recoveryPath = String(path.dropLast(name.count)) + backup
            var verified: OwnerCatalogVersion?
            do {
                if !exporting { try hooks.beforeInternalCommit() }
                try validateParent()
                if let expected {
                    let claimed = version(backup)
                    let actual = try digest(backup)
                    guard let claimed, claimed.device == expected.version.device, claimed.inode == expected.version.inode,
                          actual == expected.sha256, version(backup) == claimed else {
                        throw DestinationEdit(sha256: actual)
                    }
                    verified = claimed
                }
                if exporting && staged != nil { try hooks.beforePromoteTemp() }
                try validateRoots()
                try validateParent()
                if let prepared = staged {
                    guard version(temp) == prepared else { throw ProjectSynchronizerError.externalDataMutated(name) }
                    guard renameatx_np(parent, temp, parent, name, UInt32(RENAME_EXCL)) == 0 else {
                        if errno == EEXIST { throw DestinationEdit(sha256: try digest(name)) }
                        throw writeError
                    }
                    // rename changes ctime. Sample the new name now, before
                    // running hooks or releasing the workspace mutation lock.
                    let current = version(name)
                    if let current, current.device == prepared.device, current.inode == prepared.inode,
                       current.size == prepared.size, current.modifiedSeconds == prepared.modifiedSeconds,
                       current.modifiedNanoseconds == prepared.modifiedNanoseconds {
                        published = current
                    } else {
                        published = prepared
                    }
                    staged = nil
                } else if let actual = try digest(name) {
                    throw DestinationEdit(sha256: actual)
                }
            } catch {
                if exporting && expected != nil {
                    do { try hooks.beforeRestoreBackup() }
                    catch { throw ProjectSynchronizerError.recoveryRequired(recoveryPath) }
                }
                if expected != nil, renameatx_np(parent, backup, parent, original, UInt32(RENAME_EXCL)) != 0 {
                    // A racing save owns the destination. Only discard the
                    // unchanged scan copy, never unverified user content.
                    guard errno == EEXIST, let verified, error is DestinationEdit,
                          version(backup) == verified, unlinkat(parent, backup, 0) == 0 else {
                        throw ProjectSynchronizerError.recoveryRequired(recoveryPath)
                    }
                }
                throw error
            }
            didPublish()
            // A writer with a previously opened descriptor can still
            // modify the claimed inode while the new entry is published.
            if let verified {
                if !exporting { try hooks.afterInternalPublish() }
                if version(backup) != verified {
                    // After a deletion we can restore immediately. When a
                    // published file or later save owns the name, retain both
                    // and surface the backup path for explicit recovery.
                    if renameatx_np(parent, backup, parent, original, UInt32(RENAME_EXCL)) == 0 {
                        throw DestinationEdit(sha256: try digest(original))
                    }
                    throw ProjectSynchronizerError.recoveryRequired(recoveryPath)
                }
                guard unlinkat(parent, backup, 0) == 0 else {
                    throw ProjectSynchronizerError.recoveryRequired(recoveryPath)
                }
            }
            if source == nil {
                // Only remove empty directories. Recursive deletion after an
                // emptiness check could lose a file just created by a guest.
                var components = path.split(separator: "/").dropLast()
                while let last = components.last {
                    let directory = components.joined(separator: "/")
                    guard let ancestor = try? openWorkspaceParent(root: root, path: directory, create: false) else { break }
                    defer { close(ancestor) }
                    guard unlinkat(ancestor, String(last), AT_REMOVEDIR) == 0 else { break }
                    components = components.dropLast()
                }
            }
        }
        if exporting { try commit() }
        else { try WorkspaceMutation.perform(commit) }
        return published
    }

    private func assertSafeExternalMutationPath(root: URL, relativePath: String) throws {
        let target = root.appendingPathComponent(relativePath)
        guard isSafeProjectWorkspacePath(root: root, candidate: target) else {
            throw ProjectSynchronizerError.copyEscapedWorkspace
        }
        let parent = target.deletingLastPathComponent()
        guard parent.standardizedFileURL.path == root.standardizedFileURL.path || isSafeProjectWorkspacePath(root: root, candidate: parent) else {
            throw ProjectSynchronizerError.copyEscapedWorkspace
        }
    }

    private func reconcileBackups(in scan: inout DirectoryScan, counterpart: DirectoryScan, root: URL,
                                  identity: String, projectId: String, baseline: ProjectSyncBaseline,
                                  external: Bool, canRecover: Bool) throws {
        for (path, backup) in scan.backups {
            let artifact = relativePath(from: root, to: backup)
            let target = root.appendingPathComponent(path)
            let marker = backup.lastPathComponent
            guard let token = UUID(uuidString: String(marker.suffix(36))) else {
                throw ProjectSynchronizerError.recoveryRequired(artifact)
            }
            let claim = try repository.syncClaim(projectId: projectId, token: token)
            // Occupied destinations and an import's read-only external scope
            // still require manual recovery. Never mutate during a review.
            if scan.files[path] != nil || scan.excludes(path) || (external && !canRecover && claim != nil) {
                throw ProjectSynchronizerError.recoveryRequired(artifact)
            }
            guard canRecover, let claim, claim.projectId == projectId, claim.token == token,
                  claim.external == external, claim.rootIdentity == identity, claim.originalPath == path,
                  claim.baselineSha256 == baseline.files[path]?.sha256,
                  let sourceHash = claim.sourceSha256, counterpart.files[claim.sourcePath]?.sha256 == sourceHash else {
                // Legacy/user archives and interrupted deletions stay at their
                // current names. Protect both names on every retry, including
                // when a previously staged source has since disappeared.
                scan.omitted.insert(path)
                scan.unclaimedArtifacts.insert(artifact)
                continue
            }
            let parent = try openWorkspaceParent(root: root, path: path, create: false)
            defer { close(parent) }
            func restore() throws -> ScannedFile {
                for _ in 0..<2 {
                    do { try hooks.beforeRestoreBackup() } catch { continue }
                    try assertSafeExternalMutationPath(root: root, relativePath: path)
                    var info = stat()
                    guard isSafeProjectWorkspacePath(root: root, candidate: backup),
                          fstatat(parent, marker, &info, AT_SYMLINK_NOFOLLOW) == 0,
                          info.st_mode & S_IFMT == S_IFREG, info.st_dev == claim.device, info.st_ino == claim.inode else {
                        break
                    }
                    if renameatx_np(parent, marker, parent, target.lastPathComponent, UInt32(RENAME_EXCL)) != 0 { continue }
                    guard lstat(target.path, &info) == 0, info.st_dev == claim.device, info.st_ino == claim.inode else { break }
                    let version = try OwnerCatalogVersion(info)
                    let hashed = try hashFile(at: target)
                    guard lstat(target.path, &info) == 0, try OwnerCatalogVersion(info) == version else { break }
                    try repository.finishSyncClaim(claim)
                    return ScannedFile(url: target, sha256: hashed.sha256, sizeBytes: hashed.sizeBytes, version: version)
                }
                throw ProjectSynchronizerError.recoveryRequired(artifact)
            }
            let restored = try external ? restore() : WorkspaceMutation.perform(restore)
            scan.files[path] = restored
            if restored.sha256 != claim.destinationSha256 { scan.omitted.insert(path) }
        }
    }
}

// Keep long recovery leaves bounded. A compact backup is restored only
// when the durable baseline identifies the original name. An unknown one
// must stay in place for manual recovery, never become a deletion.
private func needsCompactBackup(_ name: String) -> Bool {
    name.utf8.count + syncBackupMarker.utf8.count + 36 > Int(NAME_MAX)
}

private func compactBackupKey(_ name: String) -> String {
    ".saved-" + SHA256.hash(data: Data(name.precomposedStringWithCanonicalMapping.utf8)).hexString
}

private func recoveryNames(_ paths: Dictionary<String, ProjectSyncFile>.Keys) -> [String: String] {
    var result: [String: String] = [:]
    for path in paths {
        let name = (path as NSString).lastPathComponent
        if needsCompactBackup(name) { result[compactBackupKey(name)] = name }
    }
    return result
}

private func backupOriginal(_ name: String, longNames: [String: String]) throws -> String? {
    if let key = syncArtifactOriginalName(name: name, marker: syncLongBackupMarker) {
        guard let original = longNames[key] else { throw ProjectSynchronizerError.recoveryRequired(name) }
        return original
    }
    return syncArtifactOriginalName(name: name, marker: syncBackupMarker)
}

func isLingxiSyncArtifact(_ name: String) -> Bool {
    syncArtifactOriginalName(name: name, marker: syncLongBackupMarker) != nil ||
    syncArtifactOriginalName(name: name, marker: syncTempMarker) != nil ||
        syncArtifactOriginalName(name: name, marker: syncBackupMarker) != nil
}

private func syncArtifactOriginalName(name: String, marker: String) -> String? {
    guard let markerRange = name.range(of: marker, options: .backwards) else { return nil }
    let original = String(name[..<markerRange.lowerBound])
    let transactionID = String(name[markerRange.upperBound...])
    guard !original.isEmpty, UUID(uuidString: transactionID) != nil else { return nil }
    return original
}

// Standardize the existing artifact, since a missing sibling may resolve a
// document provider alias differently until the original is restored.
private func syncOriginalPath(root: URL, artifact: URL, original: String) -> String {
    let path = relativePath(from: root, to: artifact)
    guard !path.isEmpty, !original.contains("\\") else { return "" }
    guard let slash = path.lastIndex(of: "/") else { return original }
    return String(path[...slash]) + original
}

private func relativePath(from root: URL, to child: URL) -> String {
    let rootComponents = root.standardizedFileURL.pathComponents
    let childComponents = child.standardizedFileURL.pathComponents
    guard childComponents.count > rootComponents.count,
          Array(childComponents.prefix(rootComponents.count)) == rootComponents
    else { return "" }
    return childComponents
        .dropFirst(rootComponents.count)
        .joined(separator: "/")
        .replacingOccurrences(of: "\\", with: "/")
}

private func makeInputStream(at url: URL, error: ProjectSynchronizerError) throws -> InputStream {
    guard let stream = InputStream(url: url) else { throw error }
    return stream
}

// Pin each directory component so a swapped parent or symlink cannot
// redirect staging, promotion, rollback or cleanup outside the workspace.
func openWorkspaceParent(root: URL, path: String, create: Bool) throws -> Int32 {
    let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
    var parent = open(root.path, flags)
    guard parent >= 0 else { throw ProjectSynchronizerError.copyEscapedWorkspace }
    for component in path.split(separator: "/").dropLast() {
        let leaf = String(component)
        if create, mkdirat(parent, leaf, 0o755) != 0, errno != EEXIST {
            close(parent)
            throw ProjectSynchronizerError.cannotWriteInternal(path)
        }
        let next = openat(parent, leaf, flags)
        let failure = errno
        close(parent)
        guard next >= 0 else {
            if !create && failure == ENOENT { throw DestinationEdit(sha256: nil) }
            throw ProjectSynchronizerError.copyEscapedWorkspace
        }
        parent = next
    }
    return parent
}

private func stream(_ input: InputStream, hash: Bool, write: (Data) throws -> Void) throws -> (sha256: String, sizeBytes: Int64) {
    input.open()
    defer { input.close() }
    var digest = SHA256()
    var total: Int64 = 0
    let bufferSize = 64 * 1024
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
    defer { buffer.deallocate() }

    while input.hasBytesAvailable {
        let read = input.read(buffer, maxLength: bufferSize)
        if read < 0 { throw input.streamError ?? CocoaError(.fileReadUnknown) }
        if read == 0 { break }
        total += Int64(read)
        guard total <= maxSyncFileBytes else { throw ProjectSynchronizerError.fileTooLarge }
        let bytes = Data(bytes: buffer, count: read)
        if hash { digest.update(data: bytes) }
        try write(bytes)
    }
    if input.streamStatus == .error { throw input.streamError ?? CocoaError(.fileReadUnknown) }
    return (hash ? digest.finalize().hexString : "", total)
}

private func hashFile(at url: URL) throws -> (sha256: String, sizeBytes: Int64) {
    let input = try makeInputStream(at: url, error: .cannotReadExternal(url.lastPathComponent))
    input.open()
    defer { input.close() }

    var digest = SHA256()
    var total: Int64 = 0
    let bufferSize = 64 * 1024
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
    defer { buffer.deallocate() }

    while input.hasBytesAvailable {
        let read = input.read(buffer, maxLength: bufferSize)
        if read < 0 { throw input.streamError ?? CocoaError(.fileReadUnknown) }
        if read == 0 { break }
        total += Int64(read)
        guard total <= maxSyncFileBytes else { throw ProjectSynchronizerError.fileTooLarge }
        digest.update(data: Data(bytes: buffer, count: read))
    }

    return (digest.finalize().hexString, total)
}

private extension SHA256Digest {
    var hexString: String {
        map { String(format: "%02x", $0) }.joined()
    }
}

enum ProjectSynchronizerError: LocalizedError {
    case internalProjectsHaveNoExternalDirectory
    case missingBookmark
    case wrongDirectory
    case incompleteReimport
    case unsafeRelativePath(String)
    case directoryDepthExceeded
    case copyEscapedWorkspace
    case sourceEscapedWorkspace
    case notEnoughFreeSpace(String)
    case cannotReadExternal(String)
    case cannotReadInternal(String)
    case cannotWriteInternal(String)
    case cannotWriteExternal(String)
    case externalDataMutated(String)
    case recoveryRequired(String)
    case tooManyEntries(Int)
    case fileTooLarge
    case totalSizeTooLarge
    case pathTypeConflict(String)

    var errorDescription: String? {
        switch self {
        case .internalProjectsHaveNoExternalDirectory:
            return "internal projects do not have an external directory"
        case .wrongDirectory:
            return String(localized: "project_wrong_directory")
        case .incompleteReimport:
            return String(localized: "project_incomplete_reimport")
        case .missingBookmark:
            return "project is missing its bookmarked external directory"
        case .unsafeRelativePath(let path):
            return "unsafe relative path: \(path)"
        case .directoryDepthExceeded:
            return "directory nesting exceeds the supported limit"
        case .copyEscapedWorkspace:
            return "copy escaped project workspace"
        case .sourceEscapedWorkspace:
            return "source escaped project workspace"
        case .notEnoughFreeSpace(let path):
            return "not enough free space to import \(path)"
        case .cannotReadExternal(let path):
            return "cannot read external file: \(path)"
        case .cannotReadInternal(let path):
            return "cannot read internal file: \(path)"
        case .cannotWriteInternal(let path):
            return "cannot write internal file: \(path)"
        case .cannotWriteExternal(let path):
            return "cannot write external file: \(path)"
        case .recoveryRequired(let path):
            return "Sync paused. The original file is preserved at \(path). Check for conflicts before retrying sync."
        case .externalDataMutated(let name):
            return "external file changed while syncing \(name)"
        case .tooManyEntries(let limit):
            return "project contains more than \(limit) entries"
        case .fileTooLarge:
            return "project contains a file larger than the supported sync limit"
        case .totalSizeTooLarge:
            return "project exceeds the supported sync size"
        case .pathTypeConflict(let path):
            return "path type conflicts with \(path)"
        }
    }
}
