import XCTest
@testable import LingxiCode

final class BotsSnapshotStoreTests: XCTestCase {
    @MainActor func testPersistenceForgetAndAccountIsolation() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let suite = "BotsTests." + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { try? FileManager.default.removeItem(at: directory); defaults.removePersistentDomain(forName: suite) }
        let files = BotsSnapshotFiles(directory: directory)
        let store = BotsSnapshotStore(files: files, defaults: defaults)
        await store.configure(uid: "one")
        store.receive(bots: [BotsItem(id: "b", name: "Bot")], hostID: "h", nowMs: 1)
        store.receive(chats: [BotsChat(id: "new"), BotsChat(id: "old")], hostID: "h", botID: "b", nowMs: 2)
        store.connected("h"); store.toggleHost("h"); store.toggleBot("h/b")
        await store.flush()

        let restored = BotsSnapshotStore(files: files, defaults: defaults)
        await restored.configure(uid: "one")
        XCTAssertEqual(restored.snapshots["h"]?.bots.first?.chats?.map(\.id), ["new", "old"])
        XCTAssertEqual(restored.lastHostID, "h")
        XCTAssertTrue(restored.collapsedHosts.contains("h")); XCTAssertTrue(restored.expandedBots.contains("h/b"))
        await restored.forget("h")
        XCTAssertTrue(restored.snapshots.isEmpty); XCTAssertNil(restored.lastHostID)
        XCTAssertTrue(restored.expandedBots.isEmpty)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)

        restored.receive(bots: [BotsItem(id: "private")], hostID: "h", nowMs: 3)
        await restored.flush()
        await restored.configure(uid: "two")
        XCTAssertTrue(restored.snapshots.isEmpty)
        XCTAssertNil(defaults.object(forKey: "bots.lastHost.one"))
        await restored.configure(uid: nil)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)
    }

    func testStaleAccountConfigurationCannotDeleteNewUsersSnapshots() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = BotsSnapshotFiles(directory: directory)
        _ = try await files.configure(uid: "new", generation: 2)
        let snapshot = BotsSnapshot(uid: "new", hostID: "h", savedAtMs: 2, bots: [BotsItem(id: "new")])
        try await files.save([snapshot], uid: "new", generation: 2)
        _ = try await files.configure(uid: "old", generation: 1)
        let loaded = try await files.configure(uid: "new", generation: 3)
        XCTAssertEqual(loaded["h"], snapshot)
    }

    func testLateSaveCannotRecreateSignedOutUsersFiles() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = BotsSnapshotFiles(directory: directory)
        _ = try await files.configure(uid: "one", generation: 1)
        let snapshot = BotsSnapshot(uid: "one", hostID: "h", savedAtMs: 1, bots: [])
        _ = try await files.configure(uid: nil, generation: 2)
        try await files.save([snapshot], uid: "one", generation: 1)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)
    }
}

extension BotsSnapshotStoreTests {
    func testSingleHostUpdateLeavesOtherFilesIntactAcrossReopenAndEviction() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = BotsSnapshotFiles(directory: directory)
        _ = try await files.configure(uid: "fixture", generation: 1)
        var rows = (0..<BotsLogic.maxHosts).map { BotsSnapshot(uid: "fixture", hostID: String($0), savedAtMs: UInt64($0), bots: []) }
        func ids() throws -> [String: UInt64] {
            var result: [String: UInt64] = [:]
            for url in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
                let host = try JSONDecoder().decode(BotsSnapshot.self, from: Data(contentsOf: url)).hostID
                let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
                result[host] = try XCTUnwrap(attributes[.systemFileNumber] as? NSNumber).uint64Value
                XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
            }
            return result
        }
        try await files.save(rows, uid: "fixture", generation: 1)
        let before = try ids()
        _ = try await files.configure(uid: "fixture", generation: 2)
        try await files.save(rows, uid: "fixture", generation: 2)
        XCTAssertEqual(try ids(), before)
        rows[5].bots = [BotsItem(id: "changed")]
        try await files.save(rows, uid: "fixture", generation: 2)
        let after = try ids()
        XCTAssertEqual(before.keys.filter { before[$0] != after[$0] }, ["5"])
        rows.append(BotsSnapshot(uid: "fixture", hostID: "new", savedAtMs: 100, bots: []))
        try await files.save(rows, uid: "fixture", generation: 2)
        let evicted = try ids()
        XCTAssertNil(evicted["0"])
        XCTAssertNotNil(evicted["new"])
        XCTAssertEqual(evicted.count, BotsLogic.maxHosts)
    }

    func testWriteFailureDoesNotMarkChangedHostAsPersisted() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = BotsSnapshotFiles(directory: directory)
        _ = try await files.configure(uid: "fixture", generation: 1)
        var row = BotsSnapshot(uid: "fixture", hostID: "one", savedAtMs: 10, bots: [])
        try await files.save([row], uid: "fixture", generation: 1)
        let contents = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        let file = try XCTUnwrap(contents.first)
        let original = try Data(contentsOf: file)
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: true)
        row.savedAtMs = 20
        do {
            try await files.save([row], uid: "fixture", generation: 1)
            XCTFail("Writing a snapshot over a directory must fail")
        } catch {}
        try FileManager.default.removeItem(at: file)
        try original.write(to: file)
        try await files.save([row], uid: "fixture", generation: 1)
        XCTAssertEqual(try JSONDecoder().decode(BotsSnapshot.self, from: Data(contentsOf: file)), row)
    }
}
