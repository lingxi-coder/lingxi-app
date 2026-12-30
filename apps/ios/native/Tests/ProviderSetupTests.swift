import Foundation
import XCTest

@testable import LingxiCode

@MainActor
final class ProviderSetupTests: XCTestCase {
    private var directory: URL!
    private var log: [String] = []
    private var rows: [ProviderAccount] = []
    private var credentials: [String?] = []
    private var revision: UInt64 = 1
    private var failNextAdd = false

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("provider-setup-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func snapshot() throws -> String {
        let health = rows.map {
            ProviderAccountHealth(accountId: $0.accountId, identityGeneration: 1, status: "ready",
                                  reason: nil, cooldownUntilMs: nil, healthRevision: 1)
        }
        return String(decoding: try JSONEncoder().encode(ProviderAccountSnapshot(
            storeScope: "fixture", configRevision: revision, accounts: rows, health: health)), as: UTF8.self)
    }

    private func environment() async -> (ProviderRepository, ProviderAccountRepository) {
        let accounts = ProviderAccountRepository()
        accounts.configure(load: { try self.snapshot() }, command: { raw, credential in
            let command = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
            let action = try XCTUnwrap(command["action"] as? String)
            self.log.append(action)
            if action == "add" {
                if self.failNextAdd {
                    self.failNextAdd = false
                    throw NSError(domain: "fixture", code: 1)
                }
                self.revision += 1
                self.credentials.append(credential)
                self.rows.append(ProviderAccount(
                    accountId: command["accountId"] as! String, providerId: command["providerId"] as! String,
                    displayName: command["displayName"] as! String, authKind: command["authKind"] as! String,
                    executionBindingId: command["executionBindingId"] as! String, enabled: true, userPriority: 0,
                    configRevision: self.revision, identityGeneration: 1,
                    credentialRef: .init(storeScope: "fixture")))
            }
            return try self.snapshot()
        })
        await accounts.refresh()
        let repository = providerConfigurationTestRepository(
            persistenceURL: directory.appendingPathComponent("providers.json"), accounts: accounts)
        repository.configure(submitCommand: nil, applyReconnect: { _ in self.log.append("reconnect") }, resetCatalog: false)
        return (repository, accounts)
    }

    func testPresetSavesKeyBeforePublishingTheProvider() async {
        let (repository, accounts) = await environment()
        let setup = ProviderSetup(presetID: "deepseek", repository: repository, accounts: accounts)
        XCTAssertFalse(setup.canSubmit(key: "  "))
        let done = await setup.submit(key: " sk-test\n")
        XCTAssertTrue(done, setup.error ?? "")
        XCTAssertEqual(log, ["add", "reconnect"])
        XCTAssertEqual(credentials, ["sk-test"])
        XCTAssertEqual(rows.first?.executionBindingId, "deepseek")
        XCTAssertEqual(repository.profiles.map(\.profile.presetID), ["deepseek"])
    }

    func testRejectedPresetKeyLeavesNoProviderAndCanBeRetried() async {
        let (repository, accounts) = await environment()
        let setup = ProviderSetup(presetID: "deepseek", repository: repository, accounts: accounts)
        failNextAdd = true
        let first = await setup.submit(key: "bad")
        XCTAssertFalse(first)
        XCTAssertNotNil(setup.error)
        XCTAssertTrue(repository.profiles.isEmpty)
        let second = await setup.submit(key: "good")
        XCTAssertTrue(second)
        XCTAssertEqual(repository.profiles.count, 1)
        XCTAssertEqual(rows.count, 1)
    }

    func testCustomEndpointLoadsItsBindingBeforeSavingTheKeyAndRetriesOnce() async {
        let (repository, accounts) = await environment()
        let setup = ProviderSetup(presetID: "custom", repository: repository, accounts: accounts)
        XCTAssertFalse(setup.canSubmit(key: "sk"))
        setup.draft.profile.baseURL = "https://llm.example.com/v1"
        setup.draft.profile.modelID = "my-model"
        failNextAdd = true
        let first = await setup.submit(key: "sk")
        XCTAssertFalse(first)
        XCTAssertEqual(log, ["reconnect", "add"])
        let second = await setup.submit(key: "sk")
        XCTAssertTrue(second, setup.error ?? "")
        XCTAssertEqual(log, ["reconnect", "add", "add"], "An unchanged endpoint is not reloaded")
        XCTAssertEqual(repository.profiles.map(\.profile.name), ["llm.example.com"])
        XCTAssertEqual(rows.first?.executionBindingId, "custom")
    }

    func testConfiguredPresetOnlyGainsAnotherKey() async {
        let (repository, accounts) = await environment()
        _ = await ProviderSetup(presetID: "deepseek", repository: repository, accounts: accounts).submit(key: "one")
        log = []
        let again = ProviderSetup(presetID: "deepseek", repository: repository, accounts: accounts)
        XCTAssertTrue(again.extendsExisting)
        let done = await again.submit(key: "two")
        XCTAssertTrue(done)
        XCTAssertEqual(log, ["add"])
        XCTAssertEqual(repository.profiles.count, 1)
        XCTAssertEqual(rows.count, 2)
    }

    func testFailedReloadIsRepeatedOnRetry() async {
        let (repository, accounts) = await environment()
        var fail = true
        repository.configure(submitCommand: nil, applyReconnect: { _ in
            self.log.append("reconnect")
            if fail { fail = false; throw NSError(domain: "fixture", code: 2) }
        }, resetCatalog: false)
        let setup = ProviderSetup(presetID: "deepseek", repository: repository, accounts: accounts)
        let first = await setup.submit(key: "sk")
        XCTAssertFalse(first)
        let second = await setup.submit(key: "sk")
        XCTAssertTrue(second, setup.error ?? "")
        XCTAssertEqual(log, ["add", "reconnect", "set_credential", "reconnect"])
        XCTAssertEqual(repository.profiles.count, 1)
    }
}
