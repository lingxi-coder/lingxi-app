import XCTest
@testable import LingxiCode

final class ConnectChannelPresentationTests: XCTestCase {
    func testEveryMobileChannelIsSearchableAndKeepsAllFieldsExactlyOnce() throws {
        let channels = try ConnectChannel.catalog()
        XCTAssertEqual(channels.count, 17)
        XCTAssertEqual(Set(channels.map(\.monogram)).count, channels.count)
        for channel in channels {
            XCTAssertTrue(channel.matches("   "))
            XCTAssertTrue(channel.matches(" \(channel.id.uppercased()) "), channel.id)
            XCTAssertTrue(channel.matches(channel.label), channel.id)
            XCTAssertFalse(channel.matches("no-such-channel"))
            let sections = channel.sections
            let keys = sections.flatMap(\.keys)
            XCTAssertEqual(keys.sorted(), channel.fields.sorted(), channel.id)
            XCTAssertEqual(keys.first, channel.fields.first, channel.id)
            XCTAssertFalse(sections.contains { $0.keys.isEmpty })
            if keys.count < 4 {
                XCTAssertEqual(sections.count, 1)
                XCTAssertNil(sections.first?.id)
            } else {
                XCTAssertEqual(sections.map(\.id), [.access, .identity, .connection], channel.id)
            }
            for key in keys {
                XCTAssertFalse(channel.fieldName(key).hasPrefix("connect_"), "\(channel.id).\(key)")
                if ConnectChannel.secret(key) { XCTAssertTrue(channel.example(key).isEmpty) }
            }
        }
    }

    func testGroupedEditorsKeepAccountAndAccessFieldsDistinct() throws {
        let channels = try ConnectChannel.catalog()
        let matrix = try XCTUnwrap(channels.first { $0.id == "matrix" })
        XCTAssertEqual(matrix.sections.map(\.keys), [["ALLOW", "ROOMS"], ["USER", "ACCESS_TOKEN"], ["SERVER"]])
        XCTAssertTrue(matrix.matches("tri"))
        let wecom = try XCTUnwrap(channels.first { $0.id == "wecom" })
        XCTAssertTrue(wecom.matches("企业微信"))
        XCTAssertFalse(wecom.matches("weixin"))
        let mobile = try XCTUnwrap(channels.first { $0.id == "imessage" })
        XCTAssertNotEqual(mobile.fieldName("ALLOW"), wecom.fieldName("ALLOW"))
    }
}

final class ConnectRepositoryTests: XCTestCase {
    func testDeferredDraftAndApprovalAreBoundToOneLogin() {
        let owner = ConnectOwner(uid: "a", generation: UUID())
        let pending = ConnectPending(owner: owner, value: "draft")
        XCTAssertTrue(owner.owns(pending))
        for uid in ["b", nil, "a"] as [String?] {
            let next = ConnectOwner(uid: uid, generation: UUID())
            XCTAssertFalse(next.owns(pending))
            XCTAssertNotEqual(pending, ConnectPending(owner: next, value: "draft"))
        }
        XCTAssertFalse(ConnectOwner(uid: "b", generation: owner.generation).owns(pending))
    }

    func testOnlyPlainConnectLinkIsIndependentOfTheEngine() {
        XCTAssertTrue(ConnectOwner.isLocalSettings(route: "settings/im-channels", params: [:]))
        XCTAssertFalse(ConnectOwner.isLocalSettings(route: "settings/im-channels", params: ["workspace": "other"]))
        XCTAssertFalse(ConnectOwner.isLocalSettings(route: "settings/other", params: [:]))
    }

    func testValidation() {
        for channel in ["lark", "feishu"] {
            XCTAssertTrue(ConnectChannel.valid("APP_ID", "cli_0123456789abcdef", channel: channel))
            XCTAssertFalse(ConnectChannel.valid("APP_ID", "wrong", channel: channel))
        }
        XCTAssertFalse(ConnectChannel.valid("PORT", "65536"))
        XCTAssertTrue(ConnectChannel.valid("PORT", "1024"))
        XCTAssertFalse(ConnectChannel.valid("ALLOW", "user, *"))
        XCTAssertFalse(ConnectChannel.valid("SERVER", "https://example.org/subpath"))
        XCTAssertTrue(ConnectChannel.valid("SERVER", "https://example.org"))
        XCTAssertTrue(ConnectChannel.valid("SERVER", "https://Example.org:443/"))
        XCTAssertTrue(ConnectChannel.valid("SERVER", "https://127.0.0.1:8443"))
        for url in ["https://example.org:0", "https://example.org:", "https://example.org:012", "https://user@example.org",
                    "https://010.1.2.3:443/", "https://127.1", "https://0x7f000001", "https://2130706433"] {
            XCTAssertFalse(ConnectChannel.valid("SERVER", url), url)
        }
        XCTAssertTrue(ConnectChannel.valid("ALLOW", "123, 456", channel: "telegram"))
        XCTAssertFalse(ConnectChannel.valid("ALLOW", "@nickname", channel: "telegram"))
        XCTAssertFalse(ConnectChannel.valid("ALLOW", String(repeating: "x", count: 2049)))
        XCTAssertTrue(ConnectChannel.valid("GRAPH_VERSION", "v21.0"))
    }

    func testStaleOwnerCannotMutateAStoredChannel() async throws {
        let storage = ConnectTestStorage()
        let owner = ConnectRepository(storage: storage, uid: "alice")
        let stale = ConnectRepository(storage: storage, uid: "alice", isCurrent: { false })
        let channel = ConnectChannel(id: "fakechat", label: "Fakechat", fields: ["PORT"], senderHint: nil)
        try await owner.save(channel, draft: ["PORT": "8787"], creating: true)
        do {
            try await stale.save(channel, draft: ["PORT": "8788"], creating: false)
            XCTFail("Stale edit was accepted")
        } catch is CancellationError {}
        do {
            try await stale.remove(channel.id)
            XCTFail("Stale removal was accepted")
        } catch is CancellationError {}
        let record = try await owner.load(channel)
        XCTAssertEqual(record.fields, ["PORT": "8787"])
    }

    func testUnreadableRecordCanBeRemovedAndAddedAgain() async throws {
        let storage = ConnectTestStorage()
        let repo = ConnectRepository(storage: storage, uid: "alice")
        let channel = ConnectChannel(id: "fakechat", label: "Fakechat", fields: ["PORT"], senderHint: nil)
        try await storage.store(service: "connect.v1.user.alice", account: channel.id, blob: Data([0]))
        let listed = try await repo.list()
        XCTAssertEqual(listed, [channel.id])
        do {
            _ = try await repo.load(channel)
            XCTFail("An unreadable entry must not become an empty editable record")
        } catch is DecodingError {}
        try await repo.remove(channel.id)
        let values = ["PORT": "8787"]
        try await repo.save(channel, draft: values, creating: true)
        let loaded = try await repo.load(channel)
        XCTAssertEqual(loaded.fields, values)
    }

    func testScopedSaveAndEditNeverReturnCredentialsToTheEditor() async throws {
        let storage = ConnectTestStorage()
        let repo = ConnectRepository(storage: storage, uid: "alice")
        let channel = ConnectChannel(id: "matrix", label: "Matrix",
            fields: ["ALLOW", "SERVER", "ROOMS", "USER", "ACCESS_TOKEN"], senderHint: nil)
        let draft = ["ALLOW": "@a:test", "SERVER": "https://example.org", "ROOMS": "one",
                     "USER": "test", "ACCESS_TOKEN": "test-only"]
        try await repo.save(channel, draft: draft, creating: true)
        let ids = try await repo.list()
        XCTAssertEqual(ids, ["matrix"])
        let guest = try await ConnectRepository(storage: storage, uid: nil).list()
        let other = try await ConnectRepository(storage: storage, uid: "bob").list()
        XCTAssertTrue(guest.isEmpty && other.isEmpty)
        let record = try await repo.load(channel)
        XCTAssertTrue(record.saved.contains("ACCESS_TOKEN"))
        XCTAssertNil(record.fields["ACCESS_TOKEN"])
        var changed = record.fields
        changed["ACCESS_TOKEN"] = "new"
        XCTAssertTrue(record.hasChanges(changed))
        changed["ACCESS_TOKEN"] = ""
        XCTAssertFalse(record.hasChanges(changed))
        changed["ROOMS"] = "two"
        XCTAssertTrue(record.hasChanges(changed))
        try await repo.save(channel, draft: changed, creating: false)
        let preserved = try await repo.load(channel)
        XCTAssertTrue(preserved.saved.contains("ACCESS_TOKEN"))
        changed["SERVER"] = "https://new.example.org"
        do {
            try await repo.save(channel, draft: changed, creating: false)
            XCTFail("A new server needs a new token")
        } catch {}
        let current = try await repo.load(channel)
        XCTAssertEqual(current.fields["SERVER"], "https://example.org")
        XCTAssertEqual(current.fields["ROOMS"], "two")
        try await repo.remove(channel.id)
        let remaining = try await repo.list()
        XCTAssertTrue(remaining.isEmpty)
    }
}

private actor ConnectTestStorage: IosSecureStorage {
    private var entries: [String: [String: Data]] = [:]
    func store(service: String, account: String, blob: Data) async throws {
        entries[service, default: [:]][account] = blob
    }
    func retrieve(service: String, account: String) async throws -> Data? { entries[service]?[account] }
    func delete(service: String, account: String) async throws { entries[service]?[account] = nil }
    func list(service: String) async throws -> [String] { Array((entries[service] ?? [:]).keys) }
}
