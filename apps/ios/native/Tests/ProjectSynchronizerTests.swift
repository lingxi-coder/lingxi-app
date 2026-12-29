import Foundation
import XCTest

@testable import LingxiCode

final class ProjectSynchronizerTests: XCTestCase {
    private var root: URL!
    private var externalRoot: URL!

    override func setUpWithError() throws {
        let base = FileManager.default.temporaryDirectory
            .appendingPathComponent("ios-project-sync-\(UUID().uuidString)", isDirectory: true)
        root = base.appendingPathComponent("managed", isDirectory: true)
        externalRoot = base.appendingPathComponent("external", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: externalRoot, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        let base = root?.deletingLastPathComponent()
        if let base {
            try? FileManager.default.removeItem(at: base)
        }
    }

    func testInitialImportCopiesExternalFilesAndWritesBaseline() throws {
        try writeExternal("src/main.swift", "print(\"hi\")")
        let repository = ProjectRepository(projectsRoot: root)
        let bookmarkResolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try bookmarkResolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: bookmarkResolver,
            coordinator: PassthroughCoordinator()
        )

        let result = try synchronizer.importInitial(projectId: project.record.id)

        let imported = try String(
            contentsOf: project.workspace.hostURL.appendingPathComponent("src/main.swift"),
            encoding: .utf8
        )
        XCTAssertEqual("print(\"hi\")", imported)
        XCTAssertTrue(result.conflicts.isEmpty)
        XCTAssertEqual(.synced, result.project.record.syncState)
        let baseline = try repository.readBaseline(projectId: project.record.id)
        XCTAssertEqual(["src/main.swift"], baseline.files.keys.sorted())
    }

    func testSyncKeepsLocalAndExternalSchedulerOwnershipFilesSeparate() throws {
        let configDir = MobileUserStorage.directories().configDirName
        let ledger = "\(configDir)/scheduled_owner_reservations.jsonl"
        let lock = "\(configDir)/scheduled_tasks.lock"
        let config = "\(configDir)/config.toml"
        try writeExternal(ledger, "external ledger")
        try writeExternal(lock, "external lock")
        try writeExternal(config, "user configuration")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(repository: repository, bookmarkResolver: resolver,
                                                         coordinator: PassthroughCoordinator())
        _ = try synchronizer.importInitial(projectId: project.record.id)
        let localLedger = project.sourceWorkspace.hostURL.appendingPathComponent(ledger)
        let localLock = project.sourceWorkspace.hostURL.appendingPathComponent(lock)
        XCTAssertFalse(FileManager.default.fileExists(atPath: localLedger.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: localLock.path))
        let localConfig = project.sourceWorkspace.hostURL.appendingPathComponent(config)
        XCTAssertEqual(try String(contentsOf: localConfig, encoding: .utf8), "user configuration")
        try Data("local ledger".utf8).write(to: localLedger)
        try Data("local lock".utf8).write(to: localLock)
        // Even an older baseline containing these paths cannot turn an absent
        // scanned file into a deletion on either side.
        var baseline = try repository.readBaseline(projectId: project.record.id)
        for path in [ledger, lock] {
            baseline.files[path] = ProjectSyncFile(relativePath: path, sha256: "previous", sizeBytes: 1)
        }
        try repository.writeBaseline(projectId: project.record.id, baseline: baseline)
        let backup = ledger + ".__lingxi_backup__" + UUID().uuidString
        try writeExternal(backup, "external backup")
        _ = try synchronizer.reimport(projectId: project.record.id)
        _ = try synchronizer.export(projectId: project.record.id)
        _ = try synchronizer.resolve(projectId: project.record.id, resolution: .keepExternal)
        _ = try synchronizer.resolve(projectId: project.record.id, resolution: .keepInternal)
        XCTAssertEqual(try Data(contentsOf: localLedger), Data("local ledger".utf8))
        XCTAssertEqual(try Data(contentsOf: localLock), Data("local lock".utf8))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(ledger)), Data("external ledger".utf8))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(lock)), Data("external lock".utf8))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(backup)), Data("external backup".utf8))
        try Data("updated configuration".utf8).write(to: localConfig)
        _ = try synchronizer.export(projectId: project.record.id)
        XCTAssertEqual(try String(contentsOf: externalRoot.appendingPathComponent(config), encoding: .utf8),
                       "updated configuration")
    }

    func testSyncExcludesOwnershipFilesInTheRuntimeBrandDirectory() throws {
        let ledger = ".atlas/scheduled_owner_reservations.jsonl"
        let lock = ".atlas/scheduled_tasks.lock"
        let ordinary = ".orion/scheduled_tasks.lock"
        let ownerBackup = ledger + ".__lingxi_backup__" + UUID().uuidString
        let ownerTemp = lock + ".__lingxi_temp__" + UUID().uuidString
        try writeExternal(ledger, "external ledger")
        try writeExternal(lock, "external lock")
        try writeExternal(ordinary, "ordinary file")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = ProjectWorkspaceSynchronizer(repository: repository, configDirName: ".atlas",
            bookmarkResolver: resolver, coordinator: PassthroughCoordinator(), availableCapacity: { _ in Int64.max })

        _ = try synchronizer.importInitial(projectId: project.record.id)
        let localLedger = project.sourceWorkspace.hostURL.appendingPathComponent(ledger)
        let localLock = project.sourceWorkspace.hostURL.appendingPathComponent(lock)
        let localOrdinary = project.sourceWorkspace.hostURL.appendingPathComponent(ordinary)
        XCTAssertFalse(FileManager.default.fileExists(atPath: localLedger.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: localLock.path))
        XCTAssertEqual(try String(contentsOf: localOrdinary, encoding: .utf8), "ordinary file")

        try FileManager.default.createDirectory(at: localLedger.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("local ledger".utf8).write(to: localLedger)
        try Data("local lock".utf8).write(to: localLock)
        try Data("updated file".utf8).write(to: localOrdinary)
        try writeExternal(ownerBackup, "protected backup")
        try writeExternal(ownerTemp, "protected temporary file")
        _ = try synchronizer.export(projectId: project.record.id)
        XCTAssertEqual(try String(contentsOf: externalRoot.appendingPathComponent(ledger), encoding: .utf8), "external ledger")
        XCTAssertEqual(try String(contentsOf: externalRoot.appendingPathComponent(lock), encoding: .utf8), "external lock")
        XCTAssertEqual(try String(contentsOf: externalRoot.appendingPathComponent(ordinary), encoding: .utf8), "updated file")
        XCTAssertEqual(try String(contentsOf: externalRoot.appendingPathComponent(ownerBackup), encoding: .utf8), "protected backup")
        XCTAssertEqual(try String(contentsOf: externalRoot.appendingPathComponent(ownerTemp), encoding: .utf8), "protected temporary file")
    }

    func testInsufficientCapacityLeavesTheExternalSourceUntouched() throws {
        try writeExternal("notes.txt", "original")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(repository: repository, bookmarkResolver: resolver,
                                            coordinator: PassthroughCoordinator(), availableCapacity: { _ in 0 })
        XCTAssertThrowsError(try synchronizer.importInitial(projectId: project.record.id))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("notes.txt")), Data("original".utf8))
        XCTAssertFalse(FileManager.default.fileExists(atPath: project.sourceWorkspace.hostURL.appendingPathComponent("notes.txt").path))
    }

    func testReimportDetectsConflictWithoutOverwritingEitherSide() throws {
        try writeExternal("notes.txt", "external-v1")
        let repository = ProjectRepository(projectsRoot: root)
        let bookmarkResolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try bookmarkResolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: bookmarkResolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try Data("internal-v2".utf8).write(to: project.workspace.hostURL.appendingPathComponent("notes.txt"))
        try writeExternal("notes.txt", "external-v2")

        let result = try synchronizer.reimport(projectId: project.record.id)

        XCTAssertEqual(1, result.conflicts.count)
        XCTAssertEqual("notes.txt", result.conflicts.first?.relativePath)
        XCTAssertEqual(
            "internal-v2",
            try String(contentsOf: project.workspace.hostURL.appendingPathComponent("notes.txt"), encoding: .utf8)
        )
        XCTAssertEqual(
            "external-v2",
            try String(contentsOf: externalRoot.appendingPathComponent("notes.txt"), encoding: .utf8)
        )
        XCTAssertEqual(.conflict, result.project.record.syncState)
    }

    func testImportRacesPreserveNewLocalContentAndBaseline() throws {
        for action in ["create", "replace", "delete"] {
            for late in [false, true] {
                let repository = ProjectRepository(projectsRoot: root)
                let resolver = TestBookmarkResolver()
                let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
                let id = project.record.id
                let local = project.sourceWorkspace.hostURL.appendingPathComponent("notes.txt")
                let external = externalRoot.appendingPathComponent("notes.txt")
                if action != "create" {
                    try writeExternal("notes.txt", "base")
                    _ = try makeSynchronizer(repository: repository, bookmarkResolver: resolver,
                                             coordinator: PassthroughCoordinator()).importInitial(projectId: id)
                }
                let baseline = try repository.readBaseline(projectId: id)
                if action == "delete" { try FileManager.default.removeItem(at: external) }
                else { try writeExternal("notes.txt", "external") }
                let edit: @Sendable () throws -> Void = { try Data("saved".utf8).write(to: local, options: .atomic) }
                let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                    hooks: late ? .init(beforeInternalCommit: edit) : .init(beforeInternalClaim: edit))
                let result = try sync.reimport(projectId: id)
                XCTAssertEqual(result.project.record.syncState, .conflict)
                XCTAssertEqual(result.conflicts.map(\.relativePath), ["notes.txt"])
                XCTAssertNotNil(result.conflicts.first?.internalSha256)
                XCTAssertEqual(result.copiedFiles, 0)
                XCTAssertEqual(try repository.readBaseline(projectId: id), baseline)
                XCTAssertEqual(try Data(contentsOf: local), Data("saved".utf8))
                XCTAssertEqual(try? Data(contentsOf: external), action == "delete" ? nil : Data("external".utf8))
                XCTAssertFalse(try FileManager.default.contentsOfDirectory(atPath: local.deletingLastPathComponent().path)
                    .contains(where: isLingxiSyncArtifact))
            }
        }
    }

    func testImportChecksActualClaimedInodeAndRollsBackInPinnedParent() throws {
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let local = project.sourceWorkspace.hostURL.appendingPathComponent("nested/notes.txt")
        try writeExternal("nested/notes.txt", "base")
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: project.record.id)
        let baseline = try repository.readBaseline(projectId: project.record.id)
        try writeExternal("nested/notes.txt", "incoming")
        let editor = try FileHandle(forWritingTo: local)
        defer { try? editor.close() }
        let editing = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforeInternalCommit: { try editor.write(contentsOf: Data("edit".utf8)) }))
        XCTAssertEqual(try editing.reimport(projectId: project.record.id).project.record.syncState, .conflict)
        XCTAssertEqual(try Data(contentsOf: local), Data("edit".utf8))
        try Data("base".utf8).write(to: local, options: .atomic)
        let parent = local.deletingLastPathComponent()
        let displaced = parent.deletingLastPathComponent().appendingPathComponent("displaced")
        let outside = externalRoot.appendingPathComponent("nested")
        let swapping = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforeInternalCommit: {
                try FileManager.default.moveItem(at: parent, to: displaced)
                try FileManager.default.createSymbolicLink(at: parent, withDestinationURL: outside)
            }))
        XCTAssertThrowsError(try swapping.reimport(projectId: project.record.id))
        XCTAssertEqual(try Data(contentsOf: displaced.appendingPathComponent("notes.txt")), Data("base".utf8))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: displaced.path), ["notes.txt"])
        XCTAssertEqual(try Data(contentsOf: outside.appendingPathComponent("notes.txt")), Data("incoming".utf8))
        XCTAssertEqual(try repository.readBaseline(projectId: project.record.id), baseline)
    }

    func testWriteThroughOpenDescriptorAfterPublishPreservesRecoveryCopy() throws {
        for deleting in [false, true] {
            let repository = ProjectRepository(projectsRoot: root)
            let resolver = TestBookmarkResolver()
            let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
            let id = project.record.id
            let local = project.sourceWorkspace.hostURL.appendingPathComponent("notes.txt")
            let external = externalRoot.appendingPathComponent("notes.txt")
            let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
            try writeExternal("notes.txt", "base")
            _ = try sync.importInitial(projectId: id)
            var expectedBaseline = try repository.readBaseline(projectId: id)
            let editor = try FileHandle(forWritingTo: local)
            defer { try? editor.close() }
            if deleting { try FileManager.default.removeItem(at: external) }
            else { try writeExternal("notes.txt", "incoming") }
            let race = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                hooks: .init(afterInternalPublish: { try editor.write(contentsOf: Data("late edit".utf8)) }))
            if deleting {
                XCTAssertEqual(try race.reimport(projectId: id).project.record.syncState, .conflict)
            } else {
                XCTAssertThrowsError(try race.reimport(projectId: id)) { error in
                    guard case ProjectSynchronizerError.recoveryRequired = error else { return XCTFail("Missing recovery path") }
                }
                // The replacement was published before the late edit was detected.
                expectedBaseline.pendingPaths = ["notes.txt"]
                let files = try FileManager.default.contentsOfDirectory(atPath: project.sourceWorkspace.hostURL.path)
                let backup = project.sourceWorkspace.hostURL.appendingPathComponent(try XCTUnwrap(files.first(where: isLingxiSyncArtifact)))
                XCTAssertEqual(try Data(contentsOf: backup), Data("late edit".utf8))
                XCTAssertThrowsError(try sync.reimport(projectId: id))
                XCTAssertEqual(try Data(contentsOf: local), Data("incoming".utf8))
                XCTAssertEqual(try Data(contentsOf: external), Data("incoming".utf8))
                try FileManager.default.removeItem(at: local)
                XCTAssertEqual(try sync.reimport(projectId: id).project.record.syncState, .conflict)
                XCTAssertFalse(FileManager.default.fileExists(atPath: backup.path))
            }
            XCTAssertEqual(try Data(contentsOf: local), Data("late edit".utf8))
            XCTAssertEqual(try repository.readBaseline(projectId: id), expectedBaseline)
        }
    }

    func testInterruptedInternalClaimRollsBackAndUnownedArchiveIsPreserved() throws {
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let local = project.sourceWorkspace.hostURL.appendingPathComponent("nested/notes.txt")
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        try writeExternal("nested/notes.txt", "base")
        _ = try sync.importInitial(projectId: project.record.id)
        let baseline = try repository.readBaseline(projectId: project.record.id)
        try writeExternal("nested/notes.txt", "incoming")
        let failing = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforeInternalCommit: { throw CocoaError(.fileWriteUnknown) }))
        XCTAssertThrowsError(try failing.reimport(projectId: project.record.id))
        XCTAssertEqual(try Data(contentsOf: local), Data("base".utf8))
        let backup = URL(fileURLWithPath: local.path + ".__lingxi_backup__" + UUID().uuidString)
        try Data("local".utf8).write(to: backup)
        XCTAssertThrowsError(try sync.reimport(projectId: project.record.id))
        XCTAssertEqual(try Data(contentsOf: backup), Data("local".utf8))
        try FileManager.default.removeItem(at: local)
        let result = try sync.reimport(projectId: project.record.id)
        XCTAssertEqual(result.project.record.syncState, .conflict)
        XCTAssertTrue(result.conflicts.contains { $0.relativePath.hasSuffix(backup.lastPathComponent) })
        XCTAssertFalse(FileManager.default.fileExists(atPath: local.path))
        XCTAssertEqual(try Data(contentsOf: backup), Data("local".utf8))
        XCTAssertEqual(try repository.readBaseline(projectId: project.record.id), baseline)
    }

    func testFailedExternalPromotionRestoresOriginalFileAndCleansArtifacts() throws {
        try writeExternal("notes.txt", "original")
        let repository = ProjectRepository(projectsRoot: root)
        let bookmarkResolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try bookmarkResolver.makeBookmark(for: externalRoot))
        let baselineSynchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: bookmarkResolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try baselineSynchronizer.importInitial(projectId: project.record.id)
        try Data("replacement".utf8).write(to: project.workspace.hostURL.appendingPathComponent("notes.txt"))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: bookmarkResolver,
            coordinator: PassthroughCoordinator(),
            hooks: ProjectExternalTransactionHooks(beforePromoteTemp: {
                throw CocoaError(.fileWriteUnknown)
            })
        )

        XCTAssertThrowsError(try synchronizer.export(projectId: project.record.id))
        XCTAssertEqual(
            "original",
            try String(contentsOf: externalRoot.appendingPathComponent("notes.txt"), encoding: .utf8)
        )
        let remaining = try FileManager.default.contentsOfDirectory(atPath: externalRoot.path)
        XCTAssertFalse(remaining.contains(where: isLingxiSyncArtifact))
    }

    func testFailedRestorePreservesBackupAcrossImportAndRetry() throws {
        try writeExternal("notes.txt", "original")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try synchronizer.importInitial(projectId: project.record.id)
        let local = project.workspace.hostURL.appendingPathComponent("notes.txt")
        let target = externalRoot.appendingPathComponent("notes.txt")
        try Data("replacement".utf8).write(to: local)
        let failing = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: ProjectExternalTransactionHooks(
                beforePromoteTemp: { throw CocoaError(.fileWriteUnknown) },
                beforeRestoreBackup: { throw CocoaError(.fileWriteNoPermission) }
            ))
        XCTAssertThrowsError(try failing.export(projectId: project.record.id)) { error in
            guard case ProjectSynchronizerError.recoveryRequired = error else { return XCTFail("Expected preserved backup") }
        }
        let files = try FileManager.default.contentsOfDirectory(atPath: externalRoot.path)
        let backup = externalRoot.appendingPathComponent(try XCTUnwrap(files.first(where: isLingxiSyncArtifact)))
        XCTAssertEqual(try String(contentsOf: backup, encoding: .utf8), "original")
        XCTAssertThrowsError(try synchronizer.reimport(projectId: project.record.id))
        XCTAssertEqual(try String(contentsOf: local, encoding: .utf8), "replacement")
        try writeExternal("notes.txt", "other writer")
        XCTAssertThrowsError(try synchronizer.export(projectId: project.record.id))
        XCTAssertEqual(try String(contentsOf: target, encoding: .utf8), "other writer")
        XCTAssertEqual(try String(contentsOf: backup, encoding: .utf8), "original")
        try FileManager.default.removeItem(at: target)
        _ = try synchronizer.export(projectId: project.record.id)
        XCTAssertEqual(try String(contentsOf: target, encoding: .utf8), "replacement")
        XCTAssertFalse(FileManager.default.fileExists(atPath: backup.path))
    }

    func testExportRescansInsideWriteCoordinationBeforeConflictDecision() throws {
        try writeExternal("notes.txt", "base")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(
            name: "Repo",
            sourceBookmark: try resolver.makeBookmark(for: externalRoot)
        )
        let initial = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try initial.importInitial(projectId: project.record.id)
        try Data("internal-edit".utf8).write(
            to: project.workspace.hostURL.appendingPathComponent("notes.txt")
        )

        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: MutatingWriteCoordinator(
                relativePath: "notes.txt",
                contents: "external-edit-during-coordination"
            )
        )

        let result = try synchronizer.export(projectId: project.record.id)

        XCTAssertEqual(["notes.txt"], result.conflicts.map(\.relativePath))
        XCTAssertEqual(
            "external-edit-during-coordination",
            try String(
                contentsOf: externalRoot.appendingPathComponent("notes.txt"),
                encoding: .utf8
            )
        )
        XCTAssertEqual(.conflict, result.project.record.syncState)
    }

    func testAuthorizationLossPreservesInternalCopyAndMarksProject() throws {
        try writeExternal("notes.txt", "external")
        let repository = ProjectRepository(projectsRoot: root)
        let workingResolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try workingResolver.makeBookmark(for: externalRoot))
        let initial = makeSynchronizer(
            repository: repository,
            bookmarkResolver: workingResolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try initial.importInitial(projectId: project.record.id)
        try Data("device copy".utf8).write(to: project.workspace.hostURL.appendingPathComponent("notes.txt"))

        let brokenResolver = TestBookmarkResolver(shouldFailResolve: true)
        let broken = makeSynchronizer(
            repository: repository,
            bookmarkResolver: brokenResolver,
            coordinator: PassthroughCoordinator()
        )

        let result = try broken.reimport(projectId: project.record.id)

        XCTAssertEqual(.authorizationLost, result.project.record.syncState)
        XCTAssertEqual(
            "device copy",
            try String(contentsOf: project.workspace.hostURL.appendingPathComponent("notes.txt"), encoding: .utf8)
        )
    }

    func testExternalDeletionRemovesInternalFileAndBaseline() throws {
        try writeExternal("nested/notes.txt", "external")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try FileManager.default.removeItem(at: externalRoot.appendingPathComponent("nested/notes.txt"))
        let result = try synchronizer.reimport(projectId: project.record.id)

        XCTAssertFalse(FileManager.default.fileExists(atPath: project.workspace.hostURL.appendingPathComponent("nested/notes.txt").path))
        XCTAssertTrue((try repository.readBaseline(projectId: project.record.id)).files.isEmpty)
        XCTAssertEqual(.synced, result.project.record.syncState)
    }

    func testInternalDeletionRemovesExternalFileAndBaseline() throws {
        try writeExternal("nested/notes.txt", "external")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try FileManager.default.removeItem(at: project.workspace.hostURL.appendingPathComponent("nested/notes.txt"))
        let result = try synchronizer.export(projectId: project.record.id)

        XCTAssertFalse(FileManager.default.fileExists(atPath: externalRoot.appendingPathComponent("nested/notes.txt").path))
        XCTAssertTrue((try repository.readBaseline(projectId: project.record.id)).files.isEmpty)
        XCTAssertEqual(.synced, result.project.record.syncState)
    }

    func testInternalOnlyAdditionWithoutBaselineStillCopiesToExternal() throws {
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        let internalURL = project.workspace.hostURL.appendingPathComponent("fresh.swift")
        try Data("print(1)".utf8).write(to: internalURL)

        let result = try synchronizer.export(projectId: project.record.id)

        XCTAssertEqual("print(1)", try String(contentsOf: externalRoot.appendingPathComponent("fresh.swift"), encoding: .utf8))
        XCTAssertEqual(["fresh.swift"], (try repository.readBaseline(projectId: project.record.id)).files.keys.sorted())
        XCTAssertEqual(.synced, result.project.record.syncState)
    }

    func testExternalDeletionVsInternalEditIsConflict() throws {
        try writeExternal("notes.txt", "base")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try FileManager.default.removeItem(at: externalRoot.appendingPathComponent("notes.txt"))
        try Data("internal-edit".utf8).write(to: project.workspace.hostURL.appendingPathComponent("notes.txt"))

        let result = try synchronizer.reimport(projectId: project.record.id)

        XCTAssertEqual(["notes.txt"], result.conflicts.map(\.relativePath))
        XCTAssertTrue(FileManager.default.fileExists(atPath: project.workspace.hostURL.appendingPathComponent("notes.txt").path))
        XCTAssertEqual(.conflict, result.project.record.syncState)
    }

    func testResolveKeepExternalForDeleteConflictDeletesInternalAndClearsBaseline() throws {
        try writeExternal("notes.txt", "base")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try FileManager.default.removeItem(at: externalRoot.appendingPathComponent("notes.txt"))
        try Data("internal-edit".utf8).write(to: project.workspace.hostURL.appendingPathComponent("notes.txt"))

        let reviewed = try synchronizer.reimport(projectId: project.id).conflicts
        let result = try synchronizer.resolve(projectId: project.id, resolution: .keepExternal, reviewed: reviewed)

        XCTAssertFalse(FileManager.default.fileExists(atPath: project.workspace.hostURL.appendingPathComponent("notes.txt").path))
        XCTAssertTrue((try repository.readBaseline(projectId: project.record.id)).files.isEmpty)
        XCTAssertEqual(.synced, result.project.record.syncState)
    }

    func testInternalDeletionVsExternalEditIsConflict() throws {
        try writeExternal("notes.txt", "base")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try FileManager.default.removeItem(at: project.workspace.hostURL.appendingPathComponent("notes.txt"))
        try writeExternal("notes.txt", "external-edit")

        let result = try synchronizer.export(projectId: project.record.id)

        XCTAssertEqual(["notes.txt"], result.conflicts.map(\.relativePath))
        XCTAssertTrue(FileManager.default.fileExists(atPath: externalRoot.appendingPathComponent("notes.txt").path))
        XCTAssertEqual(.conflict, result.project.record.syncState)
    }

    func testResolveKeepInternalForDeleteConflictDeletesExternalAndClearsBaseline() throws {
        try writeExternal("notes.txt", "base")
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )
        _ = try synchronizer.importInitial(projectId: project.record.id)

        try FileManager.default.removeItem(at: project.workspace.hostURL.appendingPathComponent("notes.txt"))
        try writeExternal("notes.txt", "external-edit")

        let reviewed = try synchronizer.export(projectId: project.id).conflicts
        let result = try synchronizer.resolve(projectId: project.id, resolution: .keepInternal, reviewed: reviewed)

        XCTAssertFalse(FileManager.default.fileExists(atPath: externalRoot.appendingPathComponent("notes.txt").path))
        XCTAssertTrue((try repository.readBaseline(projectId: project.record.id)).files.isEmpty)
        XCTAssertEqual(.synced, result.project.record.syncState)
    }

    func testExternalDeleteRejectsParentSymlinkEscapeAndLeavesOutsideFile() throws {
        let outsideRoot = root.deletingLastPathComponent().appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(at: outsideRoot, withIntermediateDirectories: true)
        let outsideFile = outsideRoot.appendingPathComponent("escaped.txt")
        try Data("outside".utf8).write(to: outsideFile)

        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(name: "Repo", sourceBookmark: try resolver.makeBookmark(for: externalRoot))
        try repository.writeBaseline(
            projectId: project.record.id,
            baseline: ProjectSyncBaseline(files: [
                "linked/escaped.txt": ProjectSyncFile(relativePath: "linked/escaped.txt", sha256: "base", sizeBytes: 7)
            ])
        )
        let linked = externalRoot.appendingPathComponent("linked", isDirectory: true)
        try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: outsideRoot)

        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )

        XCTAssertThrowsError(try synchronizer.export(projectId: project.record.id))
        XCTAssertEqual("outside", try String(contentsOf: outsideFile, encoding: .utf8))
        XCTAssertEqual(
            ["linked/escaped.txt"],
            (try repository.readBaseline(projectId: project.record.id)).files.keys.sorted()
        )
        XCTAssertEqual(.error, try repository.project(projectId: project.record.id).record.syncState)
    }

    func testExportRejectsParentSymlinkEscapeAndDoesNotWriteOutsideExternalRoot() throws {
        let outsideRoot = root.deletingLastPathComponent().appendingPathComponent("outside-export", isDirectory: true)
        try FileManager.default.createDirectory(at: outsideRoot, withIntermediateDirectories: true)

        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repository.createImported(
            name: "Repo",
            sourceBookmark: try resolver.makeBookmark(for: externalRoot)
        )
        let internalFile = project.workspace.hostURL.appendingPathComponent("linked/escaped.txt")
        try FileManager.default.createDirectory(
            at: internalFile.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("device-data".utf8).write(to: internalFile)
        try FileManager.default.createSymbolicLink(
            at: externalRoot.appendingPathComponent("linked", isDirectory: true),
            withDestinationURL: outsideRoot
        )

        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: resolver,
            coordinator: PassthroughCoordinator()
        )

        XCTAssertThrowsError(try synchronizer.export(projectId: project.record.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: outsideRoot.appendingPathComponent("escaped.txt").path))
        XCTAssertTrue((try repository.readBaseline(projectId: project.record.id)).files.isEmpty)
        XCTAssertEqual(.error, try repository.project(projectId: project.record.id).record.syncState)
    }

    func testStaleBookmarkIsRefreshedAndPersisted() throws {
        try writeExternal("notes.txt", "external")
        let repository = ProjectRepository(projectsRoot: root)
        let bookmarkResolver = TestBookmarkResolver(staleOnResolve: true, refreshedBookmarkData: Data("fresh-bookmark".utf8))
        let project = try repository.createImported(name: "Repo", sourceBookmark: try bookmarkResolver.makeBookmark(for: externalRoot))
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: bookmarkResolver,
            coordinator: PassthroughCoordinator()
        )

        let result = try synchronizer.importInitial(projectId: project.record.id)
        let refreshed = try repository.project(projectId: project.record.id)

        XCTAssertEqual(.synced, result.project.record.syncState)
        XCTAssertEqual(Data("fresh-bookmark".utf8), refreshed.record.sourceBookmark?.data)
        XCTAssertEqual(false, refreshed.record.sourceBookmark?.isStale)
    }

    func testStaleBookmarkRemainsRefreshedWhenSyncFailsAfterResolution() throws {
        let repository = ProjectRepository(projectsRoot: root)
        let bookmarkResolver = TestBookmarkResolver(
            staleOnResolve: true,
            refreshedBookmarkData: Data("fresh-after-failure".utf8)
        )
        let project = try repository.createImported(
            name: "Repo",
            sourceBookmark: try bookmarkResolver.makeBookmark(for: externalRoot)
        )
        let synchronizer = makeSynchronizer(
            repository: repository,
            bookmarkResolver: bookmarkResolver,
            coordinator: FailingReadCoordinator()
        )

        XCTAssertThrowsError(try synchronizer.reimport(projectId: project.record.id))

        let persisted = try repository.project(projectId: project.record.id).record
        XCTAssertEqual(.error, persisted.syncState)
        XCTAssertEqual(Data("fresh-after-failure".utf8), persisted.sourceBookmark?.data)
        XCTAssertEqual(false, persisted.sourceBookmark?.isStale)
    }

    func testConflictResolutionOnlyForActualConflictPaths() {
        XCTAssertEqual(
            .copyExternal,
            decideProjectSyncAction(
                direction: .externalToInternal,
                resolution: .keepExternal,
                baselineSha256: "base",
                externalSha256: "external",
                internalSha256: "internal"
            )
        )
        XCTAssertEqual(
            .skip,
            decideProjectSyncAction(
                direction: .externalToInternal,
                resolution: .keepExternal,
                baselineSha256: "base",
                externalSha256: "base",
                internalSha256: "local-change"
            )
        )
        XCTAssertEqual(
            .skip,
            decideProjectSyncAction(
                direction: .internalToExternal,
                resolution: .keepInternal,
                baselineSha256: "base",
                externalSha256: "external-change",
                internalSha256: "base"
            )
        )
        XCTAssertEqual(
            .deleteInternal,
            decideProjectSyncAction(
                direction: .externalToInternal,
                resolution: nil,
                baselineSha256: "base",
                externalSha256: nil,
                internalSha256: "base"
            )
        )
        XCTAssertEqual(
            .deleteExternal,
            decideProjectSyncAction(
                direction: .internalToExternal,
                resolution: nil,
                baselineSha256: "base",
                externalSha256: "base",
                internalSha256: nil
            )
        )
        XCTAssertEqual(
            .deleteInternal,
            decideProjectSyncAction(
                direction: .externalToInternal,
                resolution: .keepExternal,
                baselineSha256: "base",
                externalSha256: nil,
                internalSha256: "internal-edit"
            )
        )
        XCTAssertEqual(
            .deleteExternal,
            decideProjectSyncAction(
                direction: .internalToExternal,
                resolution: .keepInternal,
                baselineSha256: "base",
                externalSha256: "external-edit",
                internalSha256: nil
            )
        )
    }

    func testRenewalRejectsOtherDirectoryBeforeItCanDeleteOrReplaceFiles() throws {
        try writeExternal("a.txt", "original")
        try writeExternal("b.txt", "second")
        let resolver = TestBookmarkResolver()
        let repository = ProjectRepository(projectsRoot: root)
        let project = try repository.createImported(name: "Repo", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.record.id
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        let initial = try sync.importInitial(projectId: id)
        let baseline = try repository.readBaseline(projectId: id)
        XCTAssertNotNil(baseline.directoryIdentity)
        let other = root.deletingLastPathComponent().appendingPathComponent("other")
        try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
        try Data("unrelated".utf8).write(to: other.appendingPathComponent("b.txt"))
        try FileManager.default.createDirectory(at: project.workspace.hostURL.appendingPathComponent("z"), withIntermediateDirectories: true)
        try Data("file".utf8).write(to: other.appendingPathComponent("z"))
        XCTAssertThrowsError(try sync.reauthorize(projectId: id, directoryURL: other))
        XCTAssertEqual(try repository.project(projectId: id).record, initial.project.record)
        XCTAssertEqual(try repository.readBaseline(projectId: id), baseline)
        _ = try sync.export(projectId: id)
        for dir in [externalRoot!, project.workspace.hostURL] {
            XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent("a.txt")), Data("original".utf8))
            XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent("b.txt")), Data("second".utf8))
        }
        // A stale caller that replaces the bookmark directly cannot bypass the binding.
        var swapped = initial.project.record
        swapped.sourceBookmark = try resolver.makeBookmark(for: other)
        _ = try repository.updateProject(swapped)
        XCTAssertThrowsError(try sync.reimport(projectId: id))
        XCTAssertThrowsError(try sync.export(projectId: id))
        XCTAssertEqual(try Data(contentsOf: other.appendingPathComponent("b.txt")), Data("unrelated".utf8))
    }

    func testRenewalRejectsReplacementAtSamePathAndAllowsOriginalOnRetry() throws {
        try writeExternal("notes", "original")
        let resolver = TestBookmarkResolver()
        let repository = ProjectRepository(projectsRoot: root)
        let project = try repository.createImported(name: "Repo", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.record.id
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        let moved = root.deletingLastPathComponent().appendingPathComponent("moved")
        try FileManager.default.moveItem(at: externalRoot, to: moved)
        try FileManager.default.createDirectory(at: externalRoot, withIntermediateDirectories: true)
        XCTAssertThrowsError(try sync.reauthorize(projectId: id, directoryURL: externalRoot))
        XCTAssertThrowsError(try sync.reimport(projectId: id))
        XCTAssertEqual(try Data(contentsOf: project.workspace.hostURL.appendingPathComponent("notes")), Data("original".utf8))
        try Data("edited".utf8).write(to: moved.appendingPathComponent("notes"))
        _ = try sync.reauthorize(projectId: id, directoryURL: moved)
        XCTAssertEqual(try Data(contentsOf: project.workspace.hostURL.appendingPathComponent("notes")), Data("edited".utf8))
    }

    func testFailedRenewalFencesExportUntilRetryEvenInNewSynchronizer() throws {
        try writeExternal("a.txt", "unchanged")
        let resolver = TestBookmarkResolver()
        let repository = ProjectRepository(projectsRoot: root)
        let project = try repository.createImported(name: "Repo", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.record.id
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        try writeExternal("z.txt", "large")
        let full = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                                    availableCapacity: { _ in 0 })
        XCTAssertThrowsError(try full.reauthorize(projectId: id, directoryURL: externalRoot))
        XCTAssertEqual(try repository.project(projectId: id).record.sourceBookmark?.pendingReimport, true)
        try FileManager.default.removeItem(at: project.workspace.hostURL.appendingPathComponent("a.txt"))
        let reopened = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        XCTAssertThrowsError(try reopened.export(projectId: id))
        XCTAssertThrowsError(try reopened.resolve(projectId: id, resolution: .keepInternal))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("a.txt")), Data("unchanged".utf8))
        _ = try reopened.reimport(projectId: id)
        XCTAssertNil(try repository.project(projectId: id).record.sourceBookmark?.pendingReimport)
        _ = try reopened.export(projectId: id)
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("a.txt")), Data("unchanged".utf8))
    }

    func testLegacyRenewalRejectsMissingFilesAndUpgradesVerifiedDirectory() throws {
        try writeExternal("a", "old")
        let resolver = TestBookmarkResolver()
        let repository = ProjectRepository(projectsRoot: root)
        let project = try repository.createImported(name: "Repo", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.record.id
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        var baseline = try repository.readBaseline(projectId: id)
        baseline.directoryIdentity = nil
        try repository.writeBaseline(projectId: id, baseline: baseline)
        let mirror = project.workspace.hostURL.appendingPathComponent("a")
        try FileManager.default.removeItem(at: mirror)
        for _ in 0..<2 {
            XCTAssertEqual(try sync.export(projectId: id).conflicts.map(\.relativePath), ["a"])
            XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("a")), Data("old".utf8))
        }
        try Data("old".utf8).write(to: mirror)
        try FileManager.default.removeItem(at: externalRoot.appendingPathComponent("a"))
        XCTAssertThrowsError(try sync.reauthorize(projectId: id, directoryURL: externalRoot))
        XCTAssertEqual(try Data(contentsOf: project.workspace.hostURL.appendingPathComponent("a")), Data("old".utf8))
        try writeExternal("a", "old")
        _ = try sync.reauthorize(projectId: id, directoryURL: externalRoot)
        XCTAssertNotNil(try repository.readBaseline(projectId: id).directoryIdentity)
    }

    func testOmittedLinksCannotPropagateDeletionEvenWithConflictResolution() throws {
        try writeExternal("a", "external")
        try writeExternal("b", "device")
        try writeExternal("folder/file", "nested")
        let fm = FileManager.default
        let resolver = TestBookmarkResolver()
        let repository = ProjectRepository(projectsRoot: root)
        let project = try repository.createImported(name: "Repo", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.record.id
        let local = project.workspace.hostURL
        let sync = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        let baseline = try repository.readBaseline(projectId: id)
        let other = root.deletingLastPathComponent().appendingPathComponent("outside")
        try Data("unrelated".utf8).write(to: other)
        for url in [externalRoot.appendingPathComponent("a"), local.appendingPathComponent("b"), local.appendingPathComponent("folder")] {
            try fm.removeItem(at: url)
            let target = url.lastPathComponent == "folder" ? other.appendingPathExtension("missing") : other
            try fm.createSymbolicLink(at: url, withDestinationURL: target)
        }
        for result in [try sync.reimport(projectId: id), try sync.export(projectId: id),
                       try sync.resolve(projectId: id, resolution: .keepExternal),
                       try sync.resolve(projectId: id, resolution: .keepInternal)] {
            XCTAssertEqual(result.conflicts.map(\.relativePath), ["a", "b", "folder/file"])
        }
        XCTAssertEqual(try repository.readBaseline(projectId: id), baseline)
        XCTAssertEqual(try Data(contentsOf: local.appendingPathComponent("a")), Data("external".utf8))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("b")), Data("device".utf8))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("folder/file")), Data("nested".utf8))
        XCTAssertEqual(try Data(contentsOf: other), Data("unrelated".utf8))
    }

    func testCaseOnlyRenameRoundTripsInBothDirectionsWithoutDeletingEitherCopy() throws {
        let fm = FileManager.default
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        try writeExternal("readme.txt", "sole copy")
        let project = try repo.createImported(name: "Case", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.id, local = project.sourceWorkspace.hostURL
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        for exporting in [true, false] {
            let source = exporting ? local : externalRoot!
            let old = exporting ? "readme.txt" : "README.txt"
            let new = exporting ? "README.txt" : "readme.txt"
            try fm.moveItem(at: source.appendingPathComponent(old), to: source.appendingPathComponent(new))
            let first = try exporting ? sync.export(projectId: id) : sync.reimport(projectId: id)
            XCTAssertTrue(first.conflicts.isEmpty)
            let second = try exporting ? sync.reimport(projectId: id) : sync.export(projectId: id)
            XCTAssertTrue(second.conflicts.isEmpty)
            for directory in [local, externalRoot!] {
                XCTAssertEqual(try fm.contentsOfDirectory(atPath: directory.path), [new])
                XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent(new)), Data("sole copy".utf8))
            }
            XCTAssertEqual(Array(try repo.readBaseline(projectId: id).files.keys), [new])
        }
    }

    func testAmbiguousCaseChangesProtectBothVersionsAndDirectoryChildren() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let fm = FileManager.default
        try writeExternal("Doc", "base")
        try writeExternal("Src/nested/child", "child")
        try XCTSkipUnless(fm.fileExists(atPath: externalRoot.appendingPathComponent("doc").path))
        let project = try repo.createImported(name: "Case", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.id, local = project.sourceWorkspace.hostURL
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        let baseline = try repo.readBaseline(projectId: id)
        for name in ["Doc", "Src"] {
            try fm.moveItem(at: local.appendingPathComponent(name), to: local.appendingPathComponent(name.lowercased()))
        }
        try writeExternal("Doc", "changed")
        for result in [try sync.export(projectId: id), try sync.reimport(projectId: id),
                       try sync.resolve(projectId: id, resolution: .keepInternal)] {
            XCTAssertFalse(result.conflicts.isEmpty)
        }
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("Doc")), Data("changed".utf8))
        XCTAssertEqual(try Data(contentsOf: local.appendingPathComponent("doc")), Data("base".utf8))
        for directory in [local, externalRoot!] {
            XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent("Src/nested/child")), Data("child".utf8))
        }
        XCTAssertEqual(try repo.readBaseline(projectId: id), baseline)
    }

    func testFileReplacingDirectoryFreezesSubtreeEvenDuringBulkResolution() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        for exporting in [true, false] {
            let folder = exporting ? "out" : "in"
            let names = ["a", "nested/b"].map { folder + "/" + $0 }
            for path in names { try writeExternal(path, "sole copy") }
            let project = try repo.createImported(name: folder, sourceBookmark: resolver.makeBookmark(for: externalRoot))
            let id = project.id, local = project.sourceWorkspace.hostURL
            let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
            _ = try sync.importInitial(projectId: id)
            let baseline = try repo.readBaseline(projectId: id)
            let source = exporting ? local : externalRoot!
            let destination = exporting ? externalRoot! : local
            try FileManager.default.removeItem(at: source.appendingPathComponent(folder))
            try Data("replacement".utf8).write(to: source.appendingPathComponent(folder))
            let edited = destination.appendingPathComponent(names[1])
            try Data("saved".utf8).write(to: edited)
            let sibling = folder + "-sibling"
            try Data("other".utf8).write(to: source.appendingPathComponent(sibling))
            let result = try exporting ? sync.export(projectId: id) : sync.reimport(projectId: id)
            XCTAssertEqual(Set(result.conflicts.map(\.relativePath)), Set([folder] + names))
            _ = try sync.resolve(projectId: id, resolution: exporting ? .keepInternal : .keepExternal)
            XCTAssertEqual(try Data(contentsOf: destination.appendingPathComponent(names[0])), Data("sole copy".utf8))
            XCTAssertEqual(try Data(contentsOf: edited), Data("saved".utf8))
            XCTAssertEqual(try Data(contentsOf: destination.appendingPathComponent(sibling)), Data("other".utf8))
            let after = try repo.readBaseline(projectId: id)
            for name in names { XCTAssertEqual(after.files[name], baseline.files[name]) }
        }
    }

    func testExportClaimsOnlyScannedTargetsAndNeverOverwritesLateSaves() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        for action in ["delete", "replace", "create"] {
            let name = "z-" + action
            try writeExternal("a", "initial")
            if action != "create" { try writeExternal(name, "base") }
            let project = try repo.createImported(name: action, sourceBookmark: resolver.makeBookmark(for: externalRoot))
            let id = project.id, local = project.sourceWorkspace.hostURL
            let external = externalRoot.appendingPathComponent(name)
            let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                hooks: .init(beforePromoteTemp: { try Data("outside save".utf8).write(to: external, options: .atomic) }))
            _ = try sync.importInitial(projectId: id)
            let baseline = try repo.readBaseline(projectId: id)
            try Data("updated".utf8).write(to: local.appendingPathComponent("a"))
            if action == "delete" { try FileManager.default.removeItem(at: local.appendingPathComponent(name)) }
            else { try Data("mine".utf8).write(to: local.appendingPathComponent(name)) }
            let result = try sync.export(projectId: id)
            XCTAssertEqual(result.conflicts.map(\.relativePath), [name])
            XCTAssertEqual(try Data(contentsOf: external), Data("outside save".utf8))
            XCTAssertEqual(try repo.readBaseline(projectId: id).files[name], baseline.files[name])
        }
    }

    func testExternalOpenWriterDuringPromotionPreservesBothCopiesAndStopsRecovery() throws {
        let fm = FileManager.default
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        try writeExternal("doc", "base")
        let project = try repo.createImported(name: "Open", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.id, target = externalRoot.appendingPathComponent("doc")
        let editor = try FileHandle(forWritingTo: target)
        defer { try? editor.close() }
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforePromoteTemp: { try editor.write(contentsOf: Data("latest".utf8)) }))
        _ = try sync.importInitial(projectId: id)
        var expectedBaseline = try repo.readBaseline(projectId: id)
        try Data("exported".utf8).write(to: project.sourceWorkspace.hostURL.appendingPathComponent("doc"))
        XCTAssertThrowsError(try sync.export(projectId: id)) { error in
            guard case ProjectSynchronizerError.recoveryRequired = error else { return XCTFail("Expected preserved backup") }
        }
        let backup = try XCTUnwrap(fm.contentsOfDirectory(atPath: externalRoot.path).first(where: isLingxiSyncArtifact))
        XCTAssertEqual(try Data(contentsOf: target), Data("exported".utf8))
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(backup)), Data("latest".utf8))
        XCTAssertThrowsError(try sync.reimport(projectId: id))
        XCTAssertThrowsError(try sync.export(projectId: id))
        expectedBaseline.pendingPaths = ["doc"]
        XCTAssertEqual(try repo.readBaseline(projectId: id), expectedBaseline)
    }

    func testInterruptedCaseRenameRestoresOriginalSpellingThenRetries() throws {
        let fm = FileManager.default
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        try writeExternal("doc", "base")
        try XCTSkipUnless(fm.fileExists(atPath: externalRoot.appendingPathComponent("DOC").path))
        let project = try repo.createImported(name: "Case", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.id, local = project.sourceWorkspace.hostURL
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: id)
        let baseline = try repo.readBaseline(projectId: id)
        try fm.moveItem(at: local.appendingPathComponent("doc"), to: local.appendingPathComponent("DOC"))
        let failing = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforePromoteTemp: { throw CocoaError(.fileWriteUnknown) }))
        XCTAssertThrowsError(try failing.export(projectId: id))
        XCTAssertEqual(try fm.contentsOfDirectory(atPath: externalRoot.path), ["doc"])
        XCTAssertEqual(try repo.readBaseline(projectId: id), baseline)
        XCTAssertTrue(try sync.export(projectId: id).conflicts.isEmpty)
        XCTAssertEqual(try fm.contentsOfDirectory(atPath: externalRoot.path), ["DOC"])
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("DOC")), Data("base".utf8))
    }

    func testLegacyWorkspaceIdentityCannotBindADeletionByRetryingExport() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repo.createImported(name: "Legacy", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        try writeExternal("a", "external copy")
        _ = try sync.importInitial(projectId: project.id)
        var legacy = try repo.readBaseline(projectId: project.id)
        legacy.workspaceIdentity = nil
        try repo.writeBaseline(projectId: project.id, baseline: legacy)
        let local = project.sourceWorkspace.hostURL.appendingPathComponent("a")
        try FileManager.default.removeItem(at: local)
        XCTAssertEqual(try sync.export(projectId: project.id).conflicts.count, 1)
        XCTAssertEqual(try sync.export(projectId: project.id).conflicts.count, 1)
        XCTAssertEqual(try repo.readBaseline(projectId: project.id), legacy)
        XCTAssertEqual(try sync.reimport(projectId: project.id).copiedFiles, 1)
        XCTAssertEqual(try Data(contentsOf: local), Data("external copy".utf8))
    }

    func testReplacedWorkspaceCannotPropagateMissingFilesUntilExplicitReimport() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repo.createImported(name: "Mirror", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.id, local = project.sourceWorkspace.hostURL
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        let files = ["a", "sub/b", "sub/c"]
        for file in files { try writeExternal(file, "original") }
        _ = try sync.importInitial(projectId: id)
        let baseline = try repo.readBaseline(projectId: id)
        XCTAssertNotNil(baseline.workspaceIdentity)
        try FileManager.default.moveItem(at: local, to: local.deletingLastPathComponent().appendingPathComponent("old"))
        try FileManager.default.createDirectory(at: local, withIntermediateDirectories: false)
        try Data("new".utf8).write(to: local.appendingPathComponent("fresh"))
        XCTAssertThrowsError(try sync.export(projectId: id))
        XCTAssertThrowsError(try sync.resolve(projectId: id, resolution: .keepInternal))
        XCTAssertEqual(try repo.readBaseline(projectId: id), baseline)
        for file in files { XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(file)), Data("original".utf8)) }
        XCTAssertEqual(try sync.reimport(projectId: id).copiedFiles, 3)
        XCTAssertNotEqual(try repo.readBaseline(projectId: id).workspaceIdentity, baseline.workspaceIdentity)
        XCTAssertEqual(try Data(contentsOf: local.appendingPathComponent("fresh")), Data("new".utf8))
    }

    func testRenamePublishesLongDestinationBeforeRemovingOriginal() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repo.createImported(name: "Names", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let id = project.id, local = project.sourceWorkspace.hostURL
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        try writeExternal("a", "single copy")
        _ = try sync.importInitial(projectId: id)
        let baseline = try repo.readBaseline(projectId: id)
        let name = String(repeating: "z", count: 210) + ".txt"
        try FileManager.default.moveItem(at: local.appendingPathComponent("a"), to: local.appendingPathComponent(name))
        let fail = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                                    hooks: .init(beforePromoteTemp: { throw CocoaError(.fileWriteOutOfSpace) }))
        XCTAssertThrowsError(try fail.export(projectId: id))
        XCTAssertEqual(try repo.readBaseline(projectId: id), baseline)
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("a")), Data("single copy".utf8))
        XCTAssertEqual(try sync.export(projectId: id).copiedFiles, 1)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: externalRoot.path), [name])
        try Data("second revision".utf8).write(to: local.appendingPathComponent(name))
        let interrupt = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforePromoteTemp: { throw CocoaError(.fileWriteUnknown) },
                         beforeRestoreBackup: { throw CocoaError(.fileWriteUnknown) }))
        XCTAssertThrowsError(try interrupt.export(projectId: id))
        _ = try sync.export(projectId: id)
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(name)), Data("second revision".utf8))
        try FileManager.default.removeItem(at: local.appendingPathComponent(name))
        _ = try sync.export(projectId: id)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: externalRoot.path).isEmpty)
    }

    func testUnknownTempIsPreservedAndReportedEvenDuringResolution() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repo.createImported(name: "Archive", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try sync.importInitial(projectId: project.id)
        let name = "chapter.txt.__lingxi_temp__" + UUID().uuidString
        try writeExternal(name, "unrelated")
        XCTAssertEqual(try sync.export(projectId: project.id).conflicts.map(\.relativePath), [name])
        _ = try sync.resolve(projectId: project.id, resolution: .keepInternal)
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent(name)), Data("unrelated".utf8))
    }

    func testUnownedBackupAndMultipleCandidatesAreNeverConsumedAsDeletions() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repo.createImported(name: "Backup", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        let fm = FileManager.default
        try writeExternal("chapter", "original")
        _ = try sync.importInitial(projectId: project.id)
        let baseline = try repo.readBaseline(projectId: project.id)
        let target = externalRoot.appendingPathComponent("chapter")
        let backup = externalRoot.appendingPathComponent("chapter.__lingxi_backup__" + UUID().uuidString)
        try fm.moveItem(at: target, to: backup)
        try fm.removeItem(at: project.sourceWorkspace.hostURL.appendingPathComponent("chapter"))
        let result = try sync.export(projectId: project.id)
        XCTAssertTrue(result.conflicts.contains { $0.relativePath == backup.lastPathComponent })
        _ = try sync.resolve(projectId: project.id, resolution: .keepInternal, reviewed: result.conflicts)
        XCTAssertEqual(try Data(contentsOf: backup), Data("original".utf8))
        XCTAssertFalse(fm.fileExists(atPath: target.path))
        let second = externalRoot.appendingPathComponent("chapter.__lingxi_backup__" + UUID().uuidString)
        try Data("archive".utf8).write(to: second)
        XCTAssertThrowsError(try sync.export(projectId: project.id))
        XCTAssertEqual(try Data(contentsOf: backup), Data("original".utf8))
        XCTAssertEqual(try Data(contentsOf: second), Data("archive".utf8))
        XCTAssertEqual(try repo.readBaseline(projectId: project.id), baseline)
    }

    func testInterruptedExportWithMissingSourcePreservesTheLastCopyAcrossReopens() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let project = try repo.createImported(name: "Recover", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let failing = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforePromoteTemp: { throw CocoaError(.fileWriteUnknown) },
                         beforeRestoreBackup: { throw CocoaError(.fileWriteNoPermission) }))
        let fm = FileManager.default
        try writeExternal("chapter", "original")
        _ = try failing.importInitial(projectId: project.id)
        let local = project.sourceWorkspace.hostURL.appendingPathComponent("chapter")
        try Data("replacement".utf8).write(to: local)
        XCTAssertThrowsError(try failing.export(projectId: project.id))
        let leaf = try XCTUnwrap(fm.contentsOfDirectory(atPath: externalRoot.path).first(where: isLingxiSyncArtifact))
        let backup = externalRoot.appendingPathComponent(leaf)
        try fm.removeItem(at: local)
        for _ in 0..<2 {
            let reopened = makeSynchronizer(repository: ProjectRepository(projectsRoot: root),
                bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
            XCTAssertEqual(try reopened.export(projectId: project.id).project.record.syncState, .conflict)
            XCTAssertEqual(try Data(contentsOf: backup), Data("original".utf8))
        }
        try Data("replacement".utf8).write(to: local)
        let healthy = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try healthy.export(projectId: project.id)
        XCTAssertEqual(try Data(contentsOf: externalRoot.appendingPathComponent("chapter")), Data("replacement".utf8))
        XCTAssertFalse(fm.fileExists(atPath: backup.path))
    }

    @MainActor
    func testConflictReviewsSurviveReloadReopenAndAnotherProjectsSync() async throws {
        let resolver = TestBookmarkResolver()
        func openStore() -> ProjectStore {
            let repo = ProjectRepository(projectsRoot: root)
            let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
            return ProjectStore(repository: repo, synchronizer: sync, bookmarkResolver: resolver)
        }
        let store = openStore()
        var ids: [String] = []
        for name in ["first", "second"] {
            let directory = externalRoot.appendingPathComponent(name, isDirectory: true)
            try writeExternal(name + "/doc", "base")
            let project = try await store.importExternal(name: name, directoryURL: directory)
            ids.append(project.id)
            try writeExternal(name + "/doc", name + "-external")
            try Data((name + "-local").utf8).write(to: project.sourceWorkspace.hostURL.appendingPathComponent("doc"))
            await store.reimportAsync(projectId: project.id)
        }
        let saved = store.conflicts
        XCTAssertEqual(Set(saved.map(\.projectId)), Set(ids))
        await store.reloadAsync()
        XCTAssertEqual(store.conflicts, saved)
        let reopened = openStore()
        XCTAssertEqual(reopened.conflicts, saved)
        await reopened.resolveConflictsAsync(projectId: ids[0], resolution: .keepExternal)
        XCTAssertNil(reopened.errorMessage)
        XCTAssertEqual(openStore().conflicts, saved.filter { $0.projectId == ids[1] })
    }

    @MainActor
    func testLegacyConflictReviewDoesNotSynchronizeOrChangeTheManifest() async throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        try writeExternal("doc", "base")
        let project = try repo.createImported(name: "Legacy", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        _ = try sync.importInitial(projectId: project.id)
        let local = project.sourceWorkspace.hostURL
        try writeExternal("doc", "external")
        try writeExternal("new", "unreviewed")
        try Data("local".utf8).write(to: local.appendingPathComponent("doc"))
        var legacy = try repo.project(projectId: project.id).record
        legacy.syncState = .conflict
        legacy.syncConflicts = nil
        let expected = try repo.updateProject(legacy)
        let baseline = try repo.readBaseline(projectId: project.id)
        let store = ProjectStore(repository: repo, synchronizer: sync, bookmarkResolver: resolver)
        XCTAssertNil(store.conflictDetails(for: expected))
        await store.reviewMissingConflicts(for: expected)
        XCTAssertEqual(store.conflicts.map(\.relativePath), ["doc"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: local.appendingPathComponent("new").path))
        XCTAssertEqual(try repo.project(projectId: project.id), expected)
        XCTAssertEqual(try repo.readBaseline(projectId: project.id), baseline)
    }

    @MainActor
    func testResolutionChangesOnlyConfirmedPathsAndVersionsInEitherDirection() async throws {
        for resolution in [ProjectConflictResolution.keepExternal, .keepInternal] {
            let resolver = TestBookmarkResolver()
            let repo = ProjectRepository(projectsRoot: root)
            let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
            let store = ProjectStore(repository: repo, synchronizer: sync, bookmarkResolver: resolver)
            let prefix = resolution == .keepInternal ? "out" : "in"
            let directory = externalRoot.appendingPathComponent(prefix)
            for path in ["reviewed", "changed", "late"] { try writeExternal(prefix + "/" + path, "base") }
            let project = try await store.importExternal(name: prefix, directoryURL: directory)
            let local = project.sourceWorkspace.hostURL
            for path in ["reviewed", "changed", "late"] {
                try Data("local".utf8).write(to: local.appendingPathComponent(path))
                if path != "late" { try writeExternal(prefix + "/" + path, "external") }
            }
            await store.reimportAsync(projectId: project.id)
            let reviewed = store.conflicts.filter { $0.projectId == project.id }
            XCTAssertEqual(reviewed.map(\.relativePath), ["changed", "reviewed"])
            try writeExternal(prefix + "/late", "new conflict")
            try writeExternal(prefix + "/changed", "changed again")
            let source = resolution == .keepInternal ? local : directory
            let destination = resolution == .keepInternal ? directory : local
            try Data("unrelated".utf8).write(to: source.appendingPathComponent("new"))
            await store.resolveConflictsAsync(projectId: project.id, resolution: resolution, reviewed: reviewed)
            XCTAssertNil(store.errorMessage)
            XCTAssertEqual(store.conflicts.filter { $0.projectId == project.id }.map(\.relativePath), ["changed", "late"])
            XCTAssertEqual(try Data(contentsOf: destination.appendingPathComponent("reviewed")),
                           try Data(contentsOf: source.appendingPathComponent("reviewed")))
            XCTAssertFalse(FileManager.default.fileExists(atPath: destination.appendingPathComponent("new").path))
            for path in ["changed", "late"] {
                XCTAssertEqual(try Data(contentsOf: local.appendingPathComponent(path)), Data("local".utf8))
                XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent(path)),
                               Data((path == "changed" ? "changed again" : "new conflict").utf8))
            }
        }
    }

    func testStaleReviewAndSourceEditAfterStagingCannotOverwriteDestination() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let sync = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        try writeExternal("doc", "base")
        let project = try repo.createImported(name: "Concurrent", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        _ = try sync.importInitial(projectId: project.id)
        let baseline = try repo.readBaseline(projectId: project.id)
        let local = project.sourceWorkspace.hostURL.appendingPathComponent("doc")
        let external = externalRoot.appendingPathComponent("doc")
        try writeExternal("doc", "external")
        try Data("local".utf8).write(to: local)
        let stale = try sync.reimport(projectId: project.id).conflicts
        _ = try sync.reimport(projectId: project.id)
        let current = try sync.resolve(projectId: project.id, resolution: .keepInternal, reviewed: stale)
        XCTAssertEqual(current.conflicts.map(\.relativePath), ["doc"])
        XCTAssertEqual(try Data(contentsOf: external), Data("external".utf8))
        let racing = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(beforePromoteTemp: { try Data("edited".utf8).write(to: local, options: .atomic) }))
        let result = try racing.resolve(projectId: project.id, resolution: .keepInternal, reviewed: current.conflicts)
        XCTAssertEqual(result.conflicts.map(\.relativePath), ["doc"])
        XCTAssertNotEqual(result.conflicts.first?.internalSha256, current.conflicts.first?.internalSha256)
        XCTAssertEqual(try Data(contentsOf: external), Data("external".utf8))
        XCTAssertEqual(try Data(contentsOf: local), Data("edited".utf8))
        XCTAssertEqual(try repo.readBaseline(projectId: project.id), baseline)
    }

    func testOrdinarySyncRejectsSourceChangeOrReappearanceBeforeCommit() throws {
        let repository = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let stable = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        for scenario in ["export", "reimport", "reappear"] {
            let folder = externalRoot.appendingPathComponent(scenario)
            try writeExternal(scenario + "/note", "base")
            let project = try repository.createImported(name: scenario, sourceBookmark: resolver.makeBookmark(for: folder))
            let id = project.id
            _ = try stable.importInitial(projectId: id)
            let baseline = try repository.readBaseline(projectId: id)
            let local = project.sourceWorkspace.hostURL.appendingPathComponent("note")
            let external = folder.appendingPathComponent("note")
            let exporting = scenario == "export"
            let source = exporting ? local : external
            let destination = exporting ? external : local
            if scenario == "reappear" { try FileManager.default.removeItem(at: source) }
            else { try Data("incoming".utf8).write(to: source, options: .atomic) }
            let save: @Sendable () throws -> Void = { try Data("newer".utf8).write(to: source, options: .atomic) }
            let race = makeSynchronizer(repository: repository, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                                        hooks: .init(beforeInternalCommit: save, beforePromoteTemp: save))
            let result = try exporting ? race.export(projectId: id) : race.reimport(projectId: id)
            XCTAssertEqual(result.project.record.syncState, .conflict)
            XCTAssertEqual(result.conflicts.map(\.relativePath), ["note"])
            XCTAssertEqual(try Data(contentsOf: destination), Data("base".utf8))
            XCTAssertEqual(try Data(contentsOf: source), Data("newer".utf8))
            XCTAssertEqual(try repository.readBaseline(projectId: id), baseline)
            _ = try exporting ? stable.export(projectId: id) : stable.reimport(projectId: id)
            XCTAssertEqual(try Data(contentsOf: destination), Data("newer".utf8))
        }
    }

    func testEarlierPathChangesWhilePublishingTheNextFileRemainPending() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        let stable = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        for direction in ["export", "import"] {
            for edit in ["control", "source", "destination", "removed", "unchanged", "added"] {
                let name = direction + "-" + edit
                for leaf in ["a", "z"] { try writeExternal(name + "/" + leaf, "base") }
                let folder = externalRoot.appendingPathComponent(name)
                let project = try repo.createImported(name: name, sourceBookmark: resolver.makeBookmark(for: folder))
                let id = project.id
                _ = try stable.importInitial(projectId: id)
                let exporting = direction == "export"
                let source = exporting ? project.sourceWorkspace.hostURL : folder
                let destination = exporting ? folder : project.sourceWorkspace.hostURL
                let a = source.appendingPathComponent("a")
                let target = destination.appendingPathComponent("a")
                let v1 = Data("v1".utf8), v2 = Data("v2".utf8)
                if edit != "unchanged" { try v1.write(to: a, options: .atomic) }
                try v1.write(to: source.appendingPathComponent("z"), options: .atomic)
                let save: @Sendable () throws -> Void = {
                    // a has already been reconciled by the time z is claimed.
                    if edit == "unchanged" { try v2.write(to: a, options: .atomic); return }
                    guard (try? Data(contentsOf: target)) == v1 else { return }
                    if edit == "added" { try v2.write(to: source.appendingPathComponent("new")) }
                    if edit == "source" { try v2.write(to: a, options: .atomic) }
                    if edit == "destination" { try v2.write(to: target, options: .atomic) }
                    if edit == "removed" { try FileManager.default.removeItem(at: a) }
                }
                let racing = makeSynchronizer(repository: repo, bookmarkResolver: resolver,
                    coordinator: PassthroughCoordinator(), hooks: .init(beforeInternalCommit: save, beforePromoteTemp: save))
                let result = try exporting ? racing.export(projectId: id) : racing.reimport(projectId: id)
                XCTAssertEqual(result.project.record.syncState, edit == "control" ? .synced : .changesPending, name)
                XCTAssertEqual(try Data(contentsOf: target), edit == "destination" ? v2 :
                    (edit == "unchanged" ? Data("base".utf8) : v1))
                let retry = try exporting ? stable.export(projectId: id) : stable.reimport(projectId: id)
                if edit == "added" {
                    XCTAssertEqual(try Data(contentsOf: destination.appendingPathComponent("new")), v2)
                } else if edit == "destination" {
                    XCTAssertEqual(retry.project.record.syncState, .changesPending)
                    XCTAssertEqual(try Data(contentsOf: target), v2)
                } else if edit == "removed" {
                    XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
                } else {
                    XCTAssertEqual(try Data(contentsOf: target), edit == "control" ? v1 : v2)
                }
            }
        }
    }

    func testFailureAfterPublicationLeavesUncertainVersionForReview() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        try writeExternal("file", "base")
        let project = try repo.createImported(name: "Interrupted", sourceBookmark: resolver.makeBookmark(for: externalRoot))
        let stable = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
        _ = try stable.importInitial(projectId: project.id)
        try writeExternal("file", "updated")
        let interrupted = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
            hooks: .init(afterInternalPublish: { throw CocoaError(.fileWriteOutOfSpace) }))
        XCTAssertThrowsError(try interrupted.reimport(projectId: project.id))
        XCTAssertEqual(try repo.readBaseline(projectId: project.id).pendingPaths, ["file"])
        XCTAssertEqual(decideProjectSyncAction(direction: .externalToInternal, resolution: nil,
            baselineSha256: "base", externalSha256: "new", internalSha256: "base", uncertain: true), .conflict)
    }

    func testInterruptedBatchPreservesRolledBackDestination() throws {
        let repo = ProjectRepository(projectsRoot: root)
        let resolver = TestBookmarkResolver()
        for exporting in [true, false] {
            let name = exporting ? "export" : "import"
            for leaf in ["a", "z"] { try writeExternal(name + "/" + leaf, "base") }
            let folder = externalRoot.appendingPathComponent(name)
            let project = try repo.createImported(name: name, sourceBookmark: resolver.makeBookmark(for: folder))
            let stable = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator())
            _ = try stable.importInitial(projectId: project.id)
            let source = exporting ? project.sourceWorkspace.hostURL : folder
            let target = (exporting ? folder : project.sourceWorkspace.hostURL).appendingPathComponent("a")
            if exporting { try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: target.path) }
            let first = Data("v1".utf8)
            for leaf in ["a", "z"] { try first.write(to: source.appendingPathComponent(leaf)) }
            let interrupt: @Sendable () throws -> Void = {
                if (try? Data(contentsOf: target)) == first { throw CocoaError(.fileWriteOutOfSpace) }
            }
            let racing = makeSynchronizer(repository: repo, bookmarkResolver: resolver, coordinator: PassthroughCoordinator(),
                hooks: .init(beforeInternalCommit: interrupt, beforePromoteTemp: interrupt))
            XCTAssertThrowsError(try exporting ? racing.export(projectId: project.id) : racing.reimport(projectId: project.id))
            XCTAssertEqual(try Data(contentsOf: target), first)
            if exporting { XCTAssertTrue(FileManager.default.isExecutableFile(atPath: target.path)) }
            try Data("base".utf8).write(to: target)
            try Data("v2".utf8).write(to: source.appendingPathComponent("a"))
            let result = try exporting ? stable.export(projectId: project.id) : stable.reimport(projectId: project.id)
            XCTAssertEqual(result.conflicts.map(\.relativePath), ["a"])
            XCTAssertEqual(try Data(contentsOf: target), Data("base".utf8))
            XCTAssertEqual(try Data(contentsOf: source.appendingPathComponent("a")), Data("v2".utf8))
        }
    }

    private func makeSynchronizer(
        repository: ProjectRepository, bookmarkResolver: any ProjectBookmarkResolving,
        coordinator: any ProjectPathCoordinating, hooks: ProjectExternalTransactionHooks = .init(),
        availableCapacity: @escaping @Sendable (URL) throws -> Int64 = { _ in Int64.max }
    ) -> ProjectWorkspaceSynchronizer {
        ProjectWorkspaceSynchronizer(repository: repository, bookmarkResolver: bookmarkResolver,
                                     coordinator: coordinator, hooks: hooks, availableCapacity: availableCapacity)
    }

    private func writeExternal(_ relativePath: String, _ contents: String) throws {
        let url = externalRoot.appendingPathComponent(relativePath)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(contents.utf8).write(to: url)
    }
}

private struct PassthroughCoordinator: ProjectPathCoordinating {
    func coordinateRead<T>(at url: URL, _ block: (URL) throws -> T) throws -> T { try block(url) }
    func coordinateWrite<T>(at url: URL, _ block: (URL) throws -> T) throws -> T { try block(url) }
}

private struct FailingReadCoordinator: ProjectPathCoordinating {
    func coordinateRead<T>(at url: URL, _ block: (URL) throws -> T) throws -> T {
        throw CocoaError(.fileReadUnknown)
    }

    func coordinateWrite<T>(at url: URL, _ block: (URL) throws -> T) throws -> T {
        try block(url)
    }
}

private struct MutatingWriteCoordinator: ProjectPathCoordinating {
    let relativePath: String
    let contents: String

    func coordinateRead<T>(at url: URL, _ block: (URL) throws -> T) throws -> T {
        try block(url)
    }

    func coordinateWrite<T>(at url: URL, _ block: (URL) throws -> T) throws -> T {
        try Data(contents.utf8).write(to: url.appendingPathComponent(relativePath))
        return try block(url)
    }
}

private struct TestBookmarkResolver: ProjectBookmarkResolving {
    var shouldFailResolve = false
    var staleOnResolve = false
    var refreshedBookmarkData: Data? = nil

    func withInitialAccess<T>(to directoryURL: URL, _ body: (URL) throws -> T) throws -> T {
        try body(directoryURL)
    }

    func makeBookmark(for directoryURL: URL) throws -> ProjectExternalBookmark {
        ProjectExternalBookmark(
            data: Data(directoryURL.path.utf8),
            displayName: directoryURL.lastPathComponent,
            pathHint: directoryURL.path,
            isStale: false
        )
    }

    func refreshBookmark(for resolved: ResolvedProjectBookmark) throws -> ProjectExternalBookmark {
        ProjectExternalBookmark(
            data: refreshedBookmarkData ?? Data(resolved.url.path.utf8),
            displayName: resolved.url.lastPathComponent,
            pathHint: resolved.url.path,
            isStale: false
        )
    }

    func resolve(_ bookmark: ProjectExternalBookmark) throws -> ResolvedProjectBookmark {
        if shouldFailResolve {
            throw ProjectBookmarkError.authorizationDenied
        }
        let path = String(decoding: bookmark.data, as: UTF8.self)
        return ResolvedProjectBookmark(url: URL(fileURLWithPath: path), isStale: staleOnResolve || bookmark.isStale)
    }
}
