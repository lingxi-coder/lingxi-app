import XCTest
@testable import LingxiCode

final class WorkspaceFilesTests: XCTestCase {
    func testSystemPickerCompletionHandlesEitherCallbackOrderAndCancellation() {
        let state = WorkspaceSystemPickerCompletion()
        let url = URL(fileURLWithPath: "/tmp/test-document.txt")
        state.receive(urls: [url])
        XCTAssertFalse(state.consumeIfReady())
        state.dismissed = true
        XCTAssertTrue(state.consumeIfReady())
        XCTAssertEqual(state.urls, [url])
        XCTAssertFalse(state.consumeIfReady())
        state.reset(exporting: true)
        state.dismissed = true
        XCTAssertFalse(state.consumeIfReady())
        state.receive(destination: url)
        XCTAssertTrue(state.consumeIfReady())
        XCTAssertEqual(state.destination, url)
        state.reset(exporting: false)
        state.receive(urls: [])
        state.dismissed = true
        XCTAssertTrue(state.consumeIfReady())
        XCTAssertTrue(state.urls.isEmpty)
    }

    private var root: URL!
    private var paths: WorkspaceDirectoryPaths!
    private var repo: WorkspaceDirectoryRepository!
    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("files-test-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        paths = .init(home: root, guestHome: "/home/brand", workspace: "/home/brand/.config/code",
            chatWorkspace: "/home/brand/.config/chat", codeWorkspace: "/home/brand/.config/code",
            projects: "/home/brand/.config/projects", scheduled: "/home/brand/.config/scheduled", settings: ".config")
        repo = .init(paths: paths)
    }
    override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }
    private func write(_ name: String, _ text: String) throws { try Data(text.utf8).write(to: root.appendingPathComponent(name)) }
    func testMetadataNaturalSortRecursiveSearchAndHiddenFiles() async throws {
        let sub = try await repo.createDirectory(in: paths.guestHome, name: "sub")
        try write("file10.txt", "ten"); try write("file2.txt", "two"); try write(".hidden", "secret"); try write("sub/needle.txt", "match")
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("loop"), withDestinationURL: root)
        let search = try await repo.files(at: paths.guestHome, hidden: false, query: "needle", recursive: true)
        XCTAssertEqual(search.map(\.path), [sub + "/needle.txt"])
        let entries = try await repo.files(at: paths.guestHome, hidden: false, query: "", recursive: false)
        let names = WorkspaceDirectoryEntry.sorted(entries, by: .name).filter { !$0.isDirectory && !$0.isSymbolicLink }.map(\.name)
        XCTAssertEqual(names, ["file2.txt", "file10.txt"])
        XCTAssertFalse(entries.contains { $0.name == ".hidden" })
        XCTAssertEqual(entries.first { $0.name == "file2.txt" }?.byteCount, 3)
    }
    func testUnsortedEnumerationPreservesMetadataAndPresentationSorts() async throws {
        _ = try await repo.createDirectory(in: paths.guestHome, name: "sub")
        _ = try await repo.createDirectory(in: paths.guestHome, name: ".hidden")
        try write("sub/file2.txt", "inside"); try write("file10.txt", "longer"); try write("file2.txt", "two")
        try write(".hidden/file2.txt", "hidden")
        let outside = FileManager.default.temporaryDirectory.appendingPathComponent("files-outside-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: outside) }
        try Data("outside".utf8).write(to: outside.appendingPathComponent("file2.txt"))
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("shortcut"), withDestinationURL: outside)
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("linked-file"), withDestinationURL: root.appendingPathComponent("file2.txt"))
        let expected = try await repo.entries(at: paths.guestHome, includingHidden: false)
        for sort in WorkspaceFileSort.allCases {
            let actual = try await repo.files(at: paths.guestHome, hidden: false, query: "", recursive: false, sort: sort)
            XCTAssertEqual(actual, WorkspaceDirectoryEntry.sorted(expected, by: sort))
        }
        XCTAssertTrue(try XCTUnwrap(expected.first { $0.name == "shortcut" }).isSymbolicLink)
        XCTAssertTrue(try XCTUnwrap(expected.first { $0.name == "linked-file" }).isSymbolicLink)
        let search = try await repo.files(at: paths.guestHome, hidden: false, query: "file2", recursive: true)
        XCTAssertEqual(search.map(\.path), [paths.guestHome + "/file2.txt", paths.guestHome + "/sub/file2.txt"])
    }
    func testEqualPresentationKeysHaveDeterministicNameAndPathTies() {
        let rows = ["/home/brand/z/same.txt", "/home/brand/a/same.txt", "/home/brand/same.txt"].map {
            WorkspaceDirectoryEntry(path: $0, name: "same.txt", isDirectory: false, isSymbolicLink: false, byteCount: 5)
        }
        for sort in WorkspaceFileSort.allCases {
            let expected = rows.map(\.path).sorted()
            XCTAssertEqual(WorkspaceDirectoryEntry.sorted(rows, by: sort).map(\.path), expected)
            XCTAssertEqual(WorkspaceDirectoryEntry.sorted(Array(rows.reversed()), by: sort).map(\.path), expected)
        }
        let sameCollation = ["note.txt", "NOTE.txt"].map {
            WorkspaceDirectoryEntry(path: "/home/brand/" + $0, name: $0, isDirectory: false, isSymbolicLink: false, byteCount: 0)
        }
        XCTAssertEqual(WorkspaceDirectoryEntry.sorted(sameCollation, by: .name),
                       WorkspaceDirectoryEntry.sorted(Array(sameCollation.reversed()), by: .name))
    }
    func testFileRenameMoveAndSavedDirectoryIdentity() async throws {
        let folder = try await repo.createDirectory(in: paths.guestHome, name: "source")
        let target = try await repo.createDirectory(in: paths.guestHome, name: "target")
        try write("source/a.txt", "hello")
        _ = try await repo.saveLocation(path: folder, name: "Custom")
        _ = try await repo.renameDirectory(folder + "/a.txt", name: "b.txt", protectedPaths: [folder])
        let failures = try await repo.transfer([folder], to: target, move: true, conflict: .keepBoth, protectedPaths: [], progress: { _ in })
        XCTAssertTrue(failures.isEmpty)
        let locations = try await repo.locations()
        XCTAssertEqual(locations.first?.path, target + "/source")
        XCTAssertEqual(locations.first?.name, "Custom")
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("target/source/b.txt").path))
    }
    func testCopyConflictSkipSelfDestinationAndPartialFailure() async throws {
        let target = try await repo.createDirectory(in: paths.guestHome, name: "target")
        try write("note.txt", "source"); try write("target/note.txt", "keep")
        let failures = try await repo.transfer([paths.guestHome + "/missing", paths.guestHome + "/note.txt"], to: target, move: false, conflict: .keepBoth, protectedPaths: [], progress: { _ in })
        XCTAssertEqual(failures.count, 1)
        XCTAssertEqual(try String(contentsOf: root.appendingPathComponent("target/note.txt"), encoding: .utf8), "keep")
        XCTAssertEqual(try String(contentsOf: root.appendingPathComponent("target/note (2).txt"), encoding: .utf8), "source")
        _ = try await repo.transfer([paths.guestHome + "/note.txt"], to: target, move: false, conflict: .skip, protectedPaths: [], progress: { _ in })
        let bad = try await repo.transfer([target], to: target, move: true, conflict: .keepBoth, protectedPaths: [], progress: { _ in })
        XCTAssertEqual(bad.count, 1)
    }
    func testSnapshotIsIndependentTextLimitAndCleanup() async throws {
        try write("note.txt", "original")
        let snapshot = try await repo.snapshot(paths.guestHome + "/note.txt")
        try write("note.txt", "changed")
        let text = try await repo.textPreview(snapshot)
        XCTAssertEqual(text, "original")
        snapshot.remove(); XCTAssertFalse(FileManager.default.fileExists(atPath: snapshot.directory.path))
        try Data(repeating: 65, count: 2 * 1024 * 1024 + 1).write(to: root.appendingPathComponent("large.txt"))
        let large = try await repo.snapshot(paths.guestHome + "/large.txt")
        defer { large.remove() }
        do { _ = try await repo.textPreview(large); XCTFail("Expected explicit size limit") } catch { XCTAssertTrue(error.localizedDescription.contains("2 MiB")) }
    }
    func testCancellationAndLinkCopyLeaveNoTemporaryFiles() async throws {
        let target = try await repo.createDirectory(in: paths.guestHome, name: "target")
        let source = try await repo.createDirectory(in: paths.guestHome, name: "source")
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("source/link"), withDestinationURL: root)
        let failures = try await repo.transfer([source], to: target, move: false, conflict: .keepBoth, protectedPaths: [], progress: { _ in })
        XCTAssertEqual(failures.count, 1)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("target").path).isEmpty)
        let task = Task { try Task.checkCancellation(); return try await repo.files(at: paths.guestHome, hidden: true, query: "", recursive: true) }
        task.cancel()
        do { _ = try await task.value; XCTFail("Expected cancellation") } catch is CancellationError {} catch { XCTFail("\(error)") }
    }
    func testImportExportFoldersPreserveConflictsAndCleanStaging() async throws {
        let external = FileManager.default.temporaryDirectory.appendingPathComponent("external-files-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: external.appendingPathComponent("incoming"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: external) }
        try Data("imported".utf8).write(to: external.appendingPathComponent("incoming/note.txt"))
        let incoming = external.appendingPathComponent("incoming")
        let failures = try await repo.importItems([incoming], to: paths.guestHome, conflict: .keepBoth, progress: { _ in })
        XCTAssertTrue(failures.isEmpty)
        XCTAssertEqual(try String(contentsOf: root.appendingPathComponent("incoming/note.txt"), encoding: .utf8), "imported")
        let exported = try await repo.exportItems([paths.guestHome + "/incoming"], to: external, conflict: .keepBoth, progress: { _ in })
        XCTAssertTrue(exported.isEmpty)
        XCTAssertEqual(try String(contentsOf: external.appendingPathComponent("incoming (2)/note.txt"), encoding: .utf8), "imported")
        XCTAssertFalse(try FileManager.default.contentsOfDirectory(atPath: external.path).contains { $0.hasPrefix(".lingxi-copy-") })
    }
    func testBatchCancellationPreservesCompletedFiles() async throws {
        let target = try await repo.createDirectory(in: paths.guestHome, name: "target")
        try write("first.txt", "one"); try write("second.txt", "two")
        let source = repo!; let guest = paths.guestHome
        let operation = Task {
            try await source.transfer([guest + "/first.txt", guest + "/second.txt"], to: target, move: false,
                conflict: .keepBoth, protectedPaths: [], progress: { progress in
                    if progress.completed == 1 { withUnsafeCurrentTask { $0?.cancel() } }
                })
        }
        do { _ = try await operation.value; XCTFail("Expected cancellation") } catch is CancellationError {} catch { XCTFail("\(error)") }
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent("target/first.txt").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("target/second.txt").path))
    }
    func testDeletingFileKeepsActiveParentDirectory() async throws {
        try write("note.txt", "hello")
        let failures = try await repo.deleteFiles([paths.guestHome + "/note.txt"], protectedPaths: [paths.guestHome], progress: { _ in })
        XCTAssertTrue(failures.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("note.txt").path))
    }

    func testBatchDeleteSkipsReplacedFilesAndDirectories() async throws {
        for folder in [false, true] {
            let name = folder ? "replacement" : "file"
            try write("first", "old")
            try write(name, "old")
            let second = root.appendingPathComponent(name)
            let paths = [self.paths.guestHome + "/first", self.paths.guestHome + "/" + name]
            let failures = try await repo.deleteFiles(paths, protectedPaths: []) { event in
                guard event.completed == 1 else { return }
                do {
                    if folder {
                        try FileManager.default.removeItem(at: second)
                        try FileManager.default.createDirectory(at: second, withIntermediateDirectories: false)
                    }
                    try Data("fresh".utf8).write(to: folder ? second.appendingPathComponent("new") : second, options: .atomic)
                } catch { XCTFail("Could not write replacement \(error)") }
            }
            XCTAssertEqual(failures.map(\.path), [paths[1]])
            XCTAssertEqual(try Data(contentsOf: folder ? second.appendingPathComponent("new") : second), Data("fresh".utf8))
        }
    }

    func testConfirmedDeleteRejectsInPlaceEditAndKeepsSavedLocation() async throws {
        let directory = try await repo.createDirectory(in: paths.guestHome, name: "folder")
        let location = try await repo.saveLocation(path: directory, name: "saved")
        let original = try await repo.deletionTarget(for: directory)
        try write("folder/file", "new")
        let failures = try await repo.deleteFiles(confirmed: [original], protectedPaths: []) { _ in }
        XCTAssertEqual(failures.count, 1)
        let retained = try await repo.locations()
        XCTAssertEqual(retained, location)
        let file = try await repo.deletionTarget(for: directory + "/file", directoryOnly: false)
        try write("folder/file", "changed while confirming")
        let changed = try await repo.deleteFiles(confirmed: [file], protectedPaths: []) { _ in }
        XCTAssertEqual(changed.count, 1)
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("folder/file")), Data("changed while confirming".utf8))
        try await repo.deleteDirectory(directory, protectedPaths: [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("folder").path))
    }

    func testTopLevelPathsRespectBoundariesAndOrder() throws {
        let batch = ["/a/x", "/ab", "/b/c", "/a", "/ab", "/a/x/z", "/b/d"]
        XCTAssertEqual(try WorkspaceDirectoryRepository.topLevelPaths(batch), ["/ab", "/b/c", "/a", "/b/d"])
        let peers = (0..<2048).map { "/home/notes-\($0).md" }
        XCTAssertEqual(try WorkspaceDirectoryRepository.topLevelPaths(peers), peers)
    }

    func testBatchDeleteRetainsNewDescendantsAndNormalSiblingCanBeRestored() async throws {
        let folder = try await repo.createDirectory(in: paths.guestHome, name: "report")
        _ = try await repo.createDirectory(in: folder, name: "deep")
        try write("report/deep/note", "old")
        try write("other", "unchanged")
        let first = paths.guestHome + "/other"
        let note = root.appendingPathComponent("report/deep/note")
        let failures = try await repo.deleteFiles([first, folder], protectedPaths: []) { event in
            guard event.completed == 1 else { return }
            do { try Data("latest".utf8).write(to: note, options: .atomic) }
            catch { XCTFail("Unexpected write error \(error)") }
        }
        XCTAssertEqual(failures.map(\.path), [folder])
        XCTAssertEqual(try Data(contentsOf: note), Data("latest".utf8))
        let reopened = WorkspaceDirectoryRepository(paths: paths)
        let trash = try await reopened.deletedItems()
        XCTAssertEqual(trash.map(\.path), [first])
        try await reopened.restore(XCTUnwrap(trash.first), protectedPaths: [])
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("other")), Data("unchanged".utf8))
    }

    func testDeletedTreeSurvivesRestartAndRefusesToOverwriteReplacement() async throws {
        let path = try await repo.createDirectory(in: paths.guestHome, name: "folder")
        _ = try await repo.createDirectory(in: path, name: "locked")
        try write("folder/locked/note", "keep")
        for i in 0..<24 { try write("folder/item-\(i)", "content-\(i)") }
        let fm = FileManager.default
        let locked = root.appendingPathComponent("folder/locked")
        try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: locked.path)
        defer { try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: locked.path) }
        try await repo.deleteDirectory(path, protectedPaths: [])
        let reopened = WorkspaceDirectoryRepository(paths: paths)
        let entries = try await reopened.deletedItems()
        let item = try XCTUnwrap(entries.first)
        XCTAssertEqual(item.path, path)
        try write("folder", "new occupant")
        do {
            try await reopened.restore(item, protectedPaths: [])
            XCTFail("Replaced a new occupant")
        } catch WorkspaceDirectoryError.alreadyExists {}
        let newFile = root.appendingPathComponent("folder")
        XCTAssertEqual(try Data(contentsOf: newFile), Data("new occupant".utf8))
        try fm.removeItem(at: newFile)
        try await reopened.restore(item, protectedPaths: [])
        XCTAssertEqual(try Data(contentsOf: locked.appendingPathComponent("note")), Data("keep".utf8))
        for i in 0..<24 {
            XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("folder/item-\(i)")), Data("content-\(i)".utf8))
        }
        let after = try await reopened.deletedItems()
        XCTAssertTrue(after.isEmpty)
    }

    func testPermanentDeletionRejectsLateWritesThroughAnOpenFile() async throws {
        let folder = try await repo.createDirectory(in: paths.guestHome, name: "folder")
        _ = try await repo.createDirectory(in: folder, name: "deep")
        try write("folder/deep/note", "old")
        let note = root.appendingPathComponent("folder/deep/note")
        let writer = try FileHandle(forWritingTo: note)
        defer { try? writer.close() }
        try await repo.deleteDirectory(folder, protectedPaths: [])
        let entries = try await repo.deletedItems()
        let item = try XCTUnwrap(entries.first)
        let confirmation = try await repo.prepareErase(item)
        try writer.write(contentsOf: Data("latest".utf8))
        try writer.synchronize()
        do { try await repo.erase(confirmation); XCTFail("Erased a newer revision") }
        catch WorkspaceDirectoryError.changed {}
        try await repo.restore(item, protectedPaths: [])
        XCTAssertEqual(try Data(contentsOf: note), Data("latest".utf8))
    }

    func testExplicitEraseRemovesOnlyOneRecoveryEntry() async throws {
        try write("a", "a")
        try write("b", "b")
        let failed = try await repo.deleteFiles(["a", "b"].map { paths.guestHome + "/" + $0 }, protectedPaths: []) { _ in }
        XCTAssertTrue(failed.isEmpty)
        let entries = try await repo.deletedItems()
        XCTAssertEqual(entries.count, 2)
        let item = try XCTUnwrap(entries.first)
        let confirmation = try await repo.prepareErase(item)
        try await repo.erase(confirmation)
        let remaining = try await repo.deletedItems()
        XCTAssertEqual(remaining.map(\.id), entries.dropFirst().map(\.id))
        do { try await repo.restore(item, protectedPaths: []); XCTFail("Restored an erased entry") }
        catch WorkspaceDirectoryError.changed {}
    }

    func testTransferRechecksSelectionsAfterPickerAndDuringBatch() async throws {
        let dest = try await repo.createDirectory(in: paths.guestHome, name: "dest")
        let export = root.appendingPathComponent("dest")
        for mode in ["move", "copy", "export"] {
            let first = paths.guestHome + "/first-\(mode)"
            let name = "note-\(mode)"
            let second = paths.guestHome + "/" + name
            let original = root.appendingPathComponent(name)
            try write("first-\(mode)", "a")
            try write(name, "selected")
            let selected = try await repo.deletionTarget(for: second, directoryOnly: false)
            let progress: @Sendable (WorkspaceFileProgress) async -> Void = { value in
                if value.completed == 1 {
                    do {
                        try FileManager.default.removeItem(at: original)
                        try FileManager.default.createDirectory(at: original, withIntermediateDirectories: false)
                        try Data("not selected".utf8).write(to: original.appendingPathComponent("note"))
                    } catch { XCTFail("Replacement failed \(error)") }
                }
            }
            let failures: [WorkspaceFileFailure]
            if mode == "export" {
                failures = try await repo.exportItems([first, second], to: export, conflict: .skip, progress: progress)
            } else {
                failures = try await repo.transfer([first, second], to: dest, move: mode == "move",
                                                    conflict: .skip, protectedPaths: [], progress: progress)
            }
            XCTAssertEqual(failures.map(\.path), [second])
            XCTAssertFalse(FileManager.default.fileExists(atPath: export.appendingPathComponent(name).path))
            let afterPicker = try await repo.exportItems(confirmed: [selected], to: export, conflict: .skip) { _ in }
            XCTAssertEqual(afterPicker.map(\.path), [second])
            let staleMove = try await repo.transfer(confirmed: [selected], to: dest, move: true, conflict: .skip, protectedPaths: []) { _ in }
            XCTAssertEqual(staleMove.map(\.path), [second])
            XCTAssertEqual(try Data(contentsOf: original.appendingPathComponent("note")), Data("not selected".utf8))
        }
    }
}
